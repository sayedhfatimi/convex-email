/**
 * Every code sample in `docs/guides/support-desk.md` is copied from this file,
 * so the guide is type-checked against the real API by `bun run check`.
 * Nothing here is called by the example app itself.
 */
import {
  type Auth,
  type DataModelFromSchemaDefinition,
  defineTable,
  type GenericMutationCtx,
  type GenericQueryCtx,
  internalMutationGeneric,
  type MutationBuilder,
  mutationGeneric,
  type QueryBuilder,
  queryGeneric,
  type SchemaDefinition,
  type UserIdentity,
} from "convex/server";
import { type GenericId, v } from "convex/values";
import {
  type InboundForApp,
  vInboundForApp,
} from "../../../src/client/index.js";
import { action } from "../_generated/server";
import { mail } from "../email";

// Not in the guide. This app's generated data model does not have the tables
// below, so the builders are typed here with them, as an app's own
// `./_generated/server` types them once the tables are in its schema.
type DataModel = DataModelFromSchemaDefinition<
  SchemaDefinition<
    {
      supportTickets: typeof supportTickets;
      supportMessages: typeof supportMessages;
      supportSpam: typeof supportSpam;
      supportReviews: typeof supportReviews;
    },
    true
  >
>;
const query = queryGeneric as QueryBuilder<DataModel, "public">;
const mutation = mutationGeneric as MutationBuilder<DataModel, "public">;
const internalMutation = internalMutationGeneric as MutationBuilder<
  DataModel,
  "internal"
>;

// --- Tables -------------------------------------------------------------------

const vTicketStatus = v.union(
  v.literal("open"), // waiting for an agent
  v.literal("pending"), // waiting for the customer
  v.literal("closed"),
);

/** One ticket per thread. Add it to `defineSchema` as `supportTickets`. */
export const supportTickets = defineTable({
  tenant: v.optional(v.string()),
  threadId: v.string(),
  customer: v.string(), // the address that opened the ticket, lower-cased
  subject: v.string(),
  status: vTicketStatus,
  assignee: v.optional(v.string()), // the agent's identity `subject`
  latestFromCustomer: v.string(), // the message an agent's reply answers
  lastMessageAt: v.number(),
})
  .index("by_thread", ["tenant", "threadId"])
  .index("by_status", ["tenant", "status", "lastMessageAt"]);

/** Every message on a ticket, both ways. */
export const supportMessages = defineTable({
  ticketId: v.id("supportTickets"),
  messageId: v.string(), // the component's message id
  direction: v.union(v.literal("inbound"), v.literal("outbound")),
  from: v.string(),
  agent: v.optional(v.string()), // who sent an outbound reply
  verified: v.boolean(), // passed the trust rule (inbound) or sent by us
  text: v.optional(v.string()), // absent when the body came by reference
  bodyByReference: v.boolean(),
  attachments: v.array(v.object({ id: v.string(), filename: v.string() })),
  at: v.number(),
})
  .index("by_ticket", ["ticketId", "at"])
  .index("by_message", ["messageId"]);

/** Mail set aside as spam: enough to find a false positive. */
export const supportSpam = defineTable({
  tenant: v.optional(v.string()),
  messageId: v.string(),
  from: v.string(),
  subject: v.string(),
  reason: v.string(),
  at: v.number(),
}).index("by_tenant", ["tenant", "at"]);

const vOutcome = v.union(v.literal("ticket"), v.literal("spam"));

/** A person's decision on a held message, read when it is processed again. */
export const supportReviews = defineTable({
  messageId: v.string(),
  outcome: vOutcome,
}).index("by_message", ["messageId"]);

// --- Inbound: a ticket per thread -----------------------------------------------

/** Set as `onInbound` in the `Email` options. */
export const fileSupportMail = internalMutation({
  args: vInboundForApp,
  handler: async (ctx, m): Promise<{ handled: boolean; note?: string }> => {
    const review = await ctx.db
      .query("supportReviews")
      .withIndex("by_message", (q) => q.eq("messageId", m.messageId))
      .unique();
    if (review) await ctx.db.delete(review._id);

    // Forged, or a person called it spam: keep a note and let it go. Handled,
    // so the retention purge deletes the component's copy.
    if (m.verdicts.dmarc === "fail" || review?.outcome === "spam") {
      await ctx.db.insert("supportSpam", {
        tenant: m.tenant,
        messageId: m.messageId,
        from: m.from.address,
        subject: m.subject,
        reason: review ? "marked as spam" : "DMARC failed",
        at: Date.now(),
      });
      return { handled: true, note: "spam" };
    }

    const ticket = await ctx.db
      .query("supportTickets")
      .withIndex("by_thread", (q) =>
        q.eq("tenant", m.tenant).eq("threadId", m.threadId),
      )
      .unique();
    const sender = m.from.address.toLowerCase();

    if (ticket === null) {
      // A new ticket needs a DMARC pass, or a person who looked at it.
      if (m.verdicts.dmarc !== "pass" && review?.outcome !== "ticket") {
        // Not handled: it waits in `listUnhandled` for a person, and the
        // component keeps it until someone acts.
        return { handled: false, note: "new sender without a DMARC pass" };
      }
      const ticketId = await ctx.db.insert("supportTickets", {
        tenant: m.tenant,
        threadId: m.threadId,
        customer: sender,
        subject: m.subject,
        status: "open",
        latestFromCustomer: m.messageId,
        lastMessageAt: Date.now(),
      });
      // Admitted by a person is not authenticated: still unverified.
      await fileMessage(ctx, ticketId, m, m.verdicts.dmarc === "pass");
      return { handled: true };
    }

    // A follow-up. Anyone who quotes the thread's Message-ID joins it, so it
    // changes the ticket only when DMARC passed and it comes from the
    // customer: a recipient of our reply on this ticket, or the address that
    // opened the ticket when it answers no mail of ours.
    const fromCustomer = m.parent
      ? m.parent.senderWasRecipient &&
        (await isReplyOnTicket(ctx, ticket._id, m.parent.messageId))
      : sender === ticket.customer;
    const verified = m.verdicts.dmarc === "pass" && fromCustomer;
    await fileMessage(ctx, ticket._id, m, verified);
    if (!verified) {
      return { handled: true, note: "filed unverified; ticket unchanged" };
    }
    await ctx.db.patch(ticket._id, {
      status: "open", // reopens a pending or closed ticket
      latestFromCustomer: m.messageId,
      lastMessageAt: Date.now(),
    });
    return { handled: true };
  },
});

/**
 * Whether `messageId` is a reply of ours filed on this ticket. The component
 * takes the thread and the `parent` from different headers, so a message can
 * join this ticket's thread while its `parent` is a reply on another ticket.
 */
async function isReplyOnTicket(
  ctx: GenericMutationCtx<DataModel>,
  ticketId: GenericId<"supportTickets">,
  messageId: string,
): Promise<boolean> {
  const row = await ctx.db
    .query("supportMessages")
    .withIndex("by_message", (q) => q.eq("messageId", messageId))
    .first();
  return row?.ticketId === ticketId && row.direction === "outbound";
}

async function fileMessage(
  ctx: GenericMutationCtx<DataModel>,
  ticketId: GenericId<"supportTickets">,
  m: InboundForApp,
  verified: boolean,
): Promise<void> {
  await ctx.db.insert("supportMessages", {
    ticketId,
    messageId: m.messageId,
    direction: "inbound",
    from: m.from.address,
    verified,
    // Absent when the body is over 256 KiB: read it with `messageBody`.
    text: m.text,
    bodyByReference: m.bodyByReference,
    attachments: m.attachments.map(({ id, filename }) => ({ id, filename })),
    at: Date.now(),
  });
}

// --- Auth: the app's own rules ----------------------------------------------------

/** Your app's rule for who may work tickets: here, anyone signed in. */
async function requireAgent(ctx: { auth: Auth }): Promise<UserIdentity> {
  const agent = await ctx.auth.getUserIdentity();
  if (!agent) throw new Error("not signed in");
  return agent;
}

/**
 * Your app's rule for tenants: here, a `tenant` claim on the identity. No
 * tenant, on either side, means the `tenant` in your `Email` options, as it
 * does in the component. Returns the tenant to read.
 */
function requireTenant(
  agent: UserIdentity,
  tenant: string | undefined,
): string | undefined {
  const scope = tenant ?? mail.options.tenant;
  if ((agent.tenant ?? mail.options.tenant) !== scope) {
    throw new Error("not your tenant");
  }
  return scope;
}

/**
 * A message the agent may read: filed on a ticket of their tenant, or held
 * in their tenant's queue for review. Returns its attachment ids.
 */
async function messageOfAgent(
  ctx: GenericQueryCtx<DataModel>,
  messageId: string,
): Promise<string[]> {
  const agent = await requireAgent(ctx);
  const row = await ctx.db
    .query("supportMessages")
    .withIndex("by_message", (q) => q.eq("messageId", messageId))
    .first();
  if (row) {
    const ticket = await ctx.db.get(row.ticketId);
    if (!ticket) throw new Error("no such message");
    requireTenant(agent, ticket.tenant);
    return row.attachments.map((a) => a.id);
  }
  // Not filed: only a message in the tenant's held queue, the same check
  // `review` makes. Spam keeps no body the app can read.
  const message = await mail.get(ctx, messageId);
  if (!message) throw new Error("no such message");
  const scope = requireTenant(agent, message.tenant);
  const held = await mail.listUnhandled(ctx, { tenant: scope, limit: QUEUE });
  if (!held.some((r) => r.messageId === messageId)) {
    throw new Error("no such message");
  }
  return message.attachments.map((a) => a.id);
}

// --- The agent's screens ------------------------------------------------------------

/** The newest tickets in one status. */
export const tickets = query({
  args: { tenant: v.optional(v.string()), status: vTicketStatus },
  handler: async (ctx, { tenant, status }) => {
    const scope = requireTenant(await requireAgent(ctx), tenant);
    return await ctx.db
      .query("supportTickets")
      .withIndex("by_status", (q) => q.eq("tenant", scope).eq("status", status))
      .order("desc")
      .take(50);
  },
});

/** One ticket and its messages, oldest first. */
export const ticket = query({
  args: { ticketId: v.id("supportTickets") },
  handler: async (ctx, { ticketId }) => {
    const agent = await requireAgent(ctx);
    const ticket = await ctx.db.get(ticketId);
    if (!ticket) throw new Error("no such ticket");
    requireTenant(agent, ticket.tenant);
    const messages = await ctx.db
      .query("supportMessages")
      .withIndex("by_ticket", (q) => q.eq("ticketId", ticketId))
      .take(200);
    return { ticket, messages };
  },
});

/** Take a ticket, or give it back with `take: false`. */
export const assign = mutation({
  args: { ticketId: v.id("supportTickets"), take: v.boolean() },
  handler: async (ctx, { ticketId, take }): Promise<void> => {
    const agent = await requireAgent(ctx);
    const ticket = await ctx.db.get(ticketId);
    if (!ticket) throw new Error("no such ticket");
    requireTenant(agent, ticket.tenant);
    await ctx.db.patch(ticketId, {
      assignee: take ? agent.subject : undefined,
    });
  },
});

/** Close a ticket, or reopen it by hand. */
export const setStatus = mutation({
  args: { ticketId: v.id("supportTickets"), status: vTicketStatus },
  handler: async (ctx, { ticketId, status }): Promise<void> => {
    const agent = await requireAgent(ctx);
    const ticket = await ctx.db.get(ticketId);
    if (!ticket) throw new Error("no such ticket");
    requireTenant(agent, ticket.tenant);
    await ctx.db.patch(ticketId, { status });
  },
});

// --- Replying ------------------------------------------------------------------------

/** Answer the customer in the ticket's thread. */
export const reply = mutation({
  args: { ticketId: v.id("supportTickets"), text: v.string() },
  handler: async (ctx, { ticketId, text }): Promise<string> => {
    const agent = await requireAgent(ctx);
    const ticket = await ctx.db.get(ticketId);
    if (!ticket) throw new Error("no such ticket");
    requireTenant(agent, ticket.tenant);
    // Answer the customer's latest verified message, never an unverified
    // one: its sender could be anyone who quoted the thread's Message-ID.
    const original = await mail.get(ctx, ticket.latestFromCustomer);
    if (!original) throw new Error("the customer's message is gone");
    const subject = /^re:/i.test(original.subject)
      ? original.subject
      : `Re: ${original.subject}`;
    // A verified sender gets the reply at its Reply-To and its From, so an
    // answer from either is from a recipient. An unverified one (a held
    // message a person admitted) gets it at its From only: its Reply-To is
    // whatever the unauthenticated sender wrote.
    const to =
      original.verdicts?.dmarc === "pass"
        ? [...new Set([...original.replyTo, original.from])]
        : original.from;
    const id = await mail.send(ctx, {
      from: "Support <support@example.com>",
      to,
      subject,
      text,
      // Sets In-Reply-To and References, and joins the ticket's thread.
      inReplyTo: original.id,
      tenant: ticket.tenant,
    });
    await ctx.db.insert("supportMessages", {
      ticketId,
      messageId: id,
      direction: "outbound",
      from: "support@example.com",
      agent: agent.subject,
      verified: true,
      text,
      bodyByReference: false,
      attachments: [],
      at: Date.now(),
    });
    await ctx.db.patch(ticketId, {
      status: "pending",
      lastMessageAt: Date.now(),
    });
    return id;
  },
});

// --- Bodies and attachments -----------------------------------------------------

/** URLs for the stored text and cleaned HTML, for any size of body. */
export const messageBody = query({
  args: { messageId: v.string() },
  handler: async (
    ctx,
    { messageId },
  ): Promise<{ textUrl: string | null; htmlUrl: string | null }> => {
    await messageOfAgent(ctx, messageId);
    const message = await mail.get(ctx, messageId);
    if (!message) throw new Error("the message is gone");
    return { textUrl: message.textUrl, htmlUrl: message.htmlUrl };
  },
});

/** A download URL for one attachment, which serves it while it is stored. */
export const attachmentLink = query({
  args: { messageId: v.string(), attachmentId: v.string() },
  handler: async (ctx, { messageId, attachmentId }): Promise<string | null> => {
    const attachments = await messageOfAgent(ctx, messageId);
    if (!attachments.includes(attachmentId)) {
      throw new Error("not an attachment of this message");
    }
    return await mail.attachmentUrl(ctx, attachmentId);
  },
});

// --- Held mail and spam ----------------------------------------------------------

/** How much of the held queue the review screen shows and acts on. */
const QUEUE = 50;

/** Mail held for a person: unhandled (no DMARC pass) or failed. */
export const heldMail = query({
  args: { tenant: v.optional(v.string()) },
  handler: async (ctx, { tenant }) => {
    const scope = requireTenant(await requireAgent(ctx), tenant);
    return await mail.listUnhandled(ctx, { tenant: scope, limit: QUEUE });
  },
});

/** A person's decision on a held message: open a ticket, or spam. */
export const review = mutation({
  args: {
    tenant: v.optional(v.string()),
    inboundId: v.string(),
    outcome: vOutcome,
  },
  handler: async (ctx, { tenant, inboundId, outcome }): Promise<void> => {
    const scope = requireTenant(await requireAgent(ctx), tenant);
    const held = await mail.listUnhandled(ctx, { tenant: scope, limit: QUEUE });
    const row = held.find((r) => r.id === inboundId);
    if (!row?.messageId) throw new Error("not a held message of this tenant");
    const messageId = row.messageId;
    const existing = await ctx.db
      .query("supportReviews")
      .withIndex("by_message", (q) => q.eq("messageId", messageId))
      .unique();
    if (existing) await ctx.db.patch(existing._id, { outcome });
    else await ctx.db.insert("supportReviews", { messageId, outcome });
  },
});

/** Run a held message through `onInbound` again, after `review`. */
export const processAgain = action({
  args: { tenant: v.optional(v.string()), inboundId: v.string() },
  handler: async (ctx, { tenant, inboundId }) => {
    const scope = requireTenant(await requireAgent(ctx), tenant);
    const held = await mail.listUnhandled(ctx, { tenant: scope, limit: QUEUE });
    if (!held.some((r) => r.id === inboundId)) {
      throw new Error("not a held message of this tenant");
    }
    return await mail.retryInbound(ctx, inboundId);
  },
});

/** The spam folder, newest first. */
export const spam = query({
  args: { tenant: v.optional(v.string()) },
  handler: async (ctx, { tenant }) => {
    const scope = requireTenant(await requireAgent(ctx), tenant);
    return await ctx.db
      .query("supportSpam")
      .withIndex("by_tenant", (q) => q.eq("tenant", scope))
      .order("desc")
      .take(50);
  },
});
