/**
 * Every code sample in `docs/guides/support-desk.md` is copied from this file,
 * so the guide is type-checked against the real API by `bun run check`.
 * Nothing here is called by the example app itself.
 */
import {
  type Auth,
  type DataModelFromSchemaDefinition,
  type DocumentByName,
  defineTable,
  type GenericDatabaseReader,
  type GenericMutationCtx,
  type GenericQueryCtx,
  internalMutationGeneric,
  internalQueryGeneric,
  type MutationBuilder,
  mutationGeneric,
  type QueryBuilder,
  queryGeneric,
  type SchemaDefinition,
  type TableNamesInDataModel,
} from "convex/server";
import { type GenericId, v } from "convex/values";
import {
  type InboundForApp,
  type InboundId,
  vInboundForApp,
} from "../../../src/client/index.js";
import { internal } from "../_generated/api";
import { action } from "../_generated/server";
import { mail } from "../email";

// Not in the guide. This app's generated data model does not have the tables
// below, so the builders and `Doc` are typed here with them, as an app's own
// `./_generated/server` and `./_generated/dataModel` type them once the
// tables are in its schema.
type DataModel = DataModelFromSchemaDefinition<
  SchemaDefinition<
    {
      supportTickets: typeof supportTickets;
      supportMessages: typeof supportMessages;
      supportSpam: typeof supportSpam;
      supportReviews: typeof supportReviews;
      supportHeld: typeof supportHeld;
      staff: typeof staff;
    },
    true
  >
>;
type Doc<T extends TableNamesInDataModel<DataModel>> = DocumentByName<
  DataModel,
  T
>;
const query = queryGeneric as QueryBuilder<DataModel, "public">;
const mutation = mutationGeneric as MutationBuilder<DataModel, "public">;
const internalQuery = internalQueryGeneric as QueryBuilder<
  DataModel,
  "internal"
>;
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
  assignee: v.optional(v.id("staff")), // the agent working it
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
  agent: v.optional(v.id("staff")), // who sent an outbound reply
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

/**
 * Mail held for a person, filed by your `onInbound` with its tenant. The
 * review screen reaches held mail only through these rows.
 */
export const supportHeld = defineTable({
  tenant: v.optional(v.string()),
  messageId: v.string(), // the component's message id
  from: v.string(),
  subject: v.string(),
  at: v.number(),
})
  .index("by_message", ["messageId"])
  .index("by_tenant", ["tenant", "at"]);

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
    // Filed again below if it is still held; otherwise it is handled now.
    const held = await ctx.db
      .query("supportHeld")
      .withIndex("by_message", (q) => q.eq("messageId", m.messageId))
      .unique();
    if (held) await ctx.db.delete(held._id);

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
    // With malformed headers, the pass may be for another From than this one.
    const authenticated = m.verdicts.dmarc === "pass" && !m.malformedHeaders;

    if (ticket === null) {
      // A new ticket needs a DMARC pass, or a person who looked at it.
      if (!authenticated && review?.outcome !== "ticket") {
        // Not handled: it waits for a person, and the component keeps it
        // until someone acts. Your row is how the review screen finds it.
        await ctx.db.insert("supportHeld", {
          tenant: m.tenant,
          messageId: m.messageId,
          from: m.from.address,
          subject: m.subject,
          at: Date.now(),
        });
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
      await fileMessage(ctx, ticketId, m, authenticated);
      return { handled: true };
    }

    // A follow-up. Anyone who quotes the thread's Message-ID joins it, so it
    // changes the ticket only when DMARC passed and it comes from the
    // customer: a recipient of our reply on this ticket, or the address that
    // opened the ticket when it answers no mail of ours. The component only
    // sets `parent` from this thread; the `threadId` check is belt and braces.
    const fromCustomer = m.parent
      ? m.parent.senderWasRecipient && m.parent.threadId === ticket.threadId
      : sender === ticket.customer;
    const verified = authenticated && fromCustomer;
    if (await alreadyFiled(ctx, ticket._id, m, verified)) {
      return { handled: true, note: "already on the ticket" };
    }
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
 * Whether this message, handed over again by a retry, or the same mail,
 * delivered to another of your addresses by itself, is on this ticket. One on another ticket doesn't count: with tenants of your
 * own, that may be another customer's. A verified copy is still filed after an
 * unverified one: only a verified message may change the ticket.
 */
async function alreadyFiled(
  ctx: GenericMutationCtx<DataModel>,
  ticketId: GenericId<"supportTickets">,
  m: InboundForApp,
  verified: boolean,
): Promise<boolean> {
  for (const copy of [m.messageId, ...(m.copies ?? [])]) {
    const filed = await ctx.db
      .query("supportMessages")
      .withIndex("by_message", (q) => q.eq("messageId", copy))
      .filter((q) => q.eq(q.field("ticketId"), ticketId))
      .first();
    if (filed && (filed.verified || !verified)) return true;
  }
  return false;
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

/** Who may work tickets, and for which tenant. Add it as `staff`. */
export const staff = defineTable({
  tokenIdentifier: v.string(), // from `ctx.auth.getUserIdentity()`
  tenant: v.optional(v.string()), // none: the `tenant` in your `Email` options
}).index("by_token", ["tokenIdentifier"]);

type Caller = { staff: Doc<"staff">; tenant: string | undefined };

/**
 * Your app's rule for who may work tickets: a row in your `staff` table.
 * Returns the row and its tenant. No tenant on the row means the `tenant` in
 * your `Email` options, as it does in the component.
 */
async function requireStaff(ctx: {
  auth: Auth;
  db: GenericDatabaseReader<DataModel>;
}): Promise<Caller> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new Error("not signed in");
  // Signed in is not enough: your customers can sign in too.
  const staff = await ctx.db
    .query("staff")
    .withIndex("by_token", (q) =>
      q.eq("tokenIdentifier", identity.tokenIdentifier),
    )
    .unique();
  if (!staff) throw new Error("not a staff member");
  // The tenant comes from your row, never from an argument.
  return { staff, tenant: staff.tenant ?? mail.options.tenant };
}

/** Throws unless `of` (a ticket's or a message's tenant) is the caller's. */
function requireTenant(
  tenant: string | undefined,
  of: string | undefined,
): void {
  if ((of ?? mail.options.tenant) !== tenant) {
    throw new Error("not your tenant");
  }
}

/**
 * A message the caller may read: filed on a ticket of their tenant, or held
 * for their tenant's review. Returns its attachment ids.
 */
async function messageOfCaller(
  ctx: GenericQueryCtx<DataModel>,
  messageId: string,
): Promise<string[]> {
  const { tenant } = await requireStaff(ctx);
  const row = await ctx.db
    .query("supportMessages")
    .withIndex("by_message", (q) => q.eq("messageId", messageId))
    .first();
  if (row) {
    const ticket = await ctx.db.get(row.ticketId);
    if (!ticket) throw new Error("no such message");
    requireTenant(tenant, ticket.tenant);
    return row.attachments.map((a) => a.id);
  }
  // Not on a ticket: only a message held for the tenant's review, through
  // your own row, as `review` checks. Spam keeps no body the app can read.
  const held = await ctx.db
    .query("supportHeld")
    .withIndex("by_message", (q) => q.eq("messageId", messageId))
    .unique();
  if (!held) throw new Error("no such message");
  requireTenant(tenant, held.tenant);
  const message = await mail.get(ctx, messageId);
  if (!message) throw new Error("no such message");
  return message.attachments.map((a) => a.id);
}

// --- The agent's screens ------------------------------------------------------------

/** The newest tickets in one status. */
export const tickets = query({
  args: { status: vTicketStatus },
  handler: async (ctx, { status }) => {
    const { tenant } = await requireStaff(ctx);
    return await ctx.db
      .query("supportTickets")
      .withIndex("by_status", (q) =>
        q.eq("tenant", tenant).eq("status", status),
      )
      .order("desc")
      .take(50);
  },
});

/** One ticket and its messages, oldest first. */
export const ticket = query({
  args: { ticketId: v.id("supportTickets") },
  handler: async (ctx, { ticketId }) => {
    const { tenant } = await requireStaff(ctx);
    const ticket = await ctx.db.get(ticketId);
    if (!ticket) throw new Error("no such ticket");
    requireTenant(tenant, ticket.tenant);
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
    const { staff, tenant } = await requireStaff(ctx);
    const ticket = await ctx.db.get(ticketId);
    if (!ticket) throw new Error("no such ticket");
    requireTenant(tenant, ticket.tenant);
    await ctx.db.patch(ticketId, {
      assignee: take ? staff._id : undefined,
    });
  },
});

/** Close a ticket, or reopen it by hand. */
export const setStatus = mutation({
  args: { ticketId: v.id("supportTickets"), status: vTicketStatus },
  handler: async (ctx, { ticketId, status }): Promise<void> => {
    const { tenant } = await requireStaff(ctx);
    const ticket = await ctx.db.get(ticketId);
    if (!ticket) throw new Error("no such ticket");
    requireTenant(tenant, ticket.tenant);
    await ctx.db.patch(ticketId, { status });
  },
});

// --- Replying ------------------------------------------------------------------------

/** Answer the customer in the ticket's thread. */
export const reply = mutation({
  args: { ticketId: v.id("supportTickets"), text: v.string() },
  handler: async (ctx, { ticketId, text }): Promise<string> => {
    const { staff, tenant } = await requireStaff(ctx);
    const ticket = await ctx.db.get(ticketId);
    if (!ticket) throw new Error("no such ticket");
    requireTenant(tenant, ticket.tenant);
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
      original.verdicts?.dmarc === "pass" && !original.malformedHeaders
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
      agent: staff._id,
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
    await messageOfCaller(ctx, messageId);
    const message = await mail.get(ctx, messageId);
    if (!message) throw new Error("the message is gone");
    return { textUrl: message.textUrl, htmlUrl: message.htmlUrl };
  },
});

/** A download URL for one attachment, which serves it while it is stored. */
export const attachmentLink = query({
  args: { messageId: v.string(), attachmentId: v.string() },
  handler: async (ctx, { messageId, attachmentId }): Promise<string | null> => {
    const attachments = await messageOfCaller(ctx, messageId);
    if (!attachments.includes(attachmentId)) {
      throw new Error("not an attachment of this message");
    }
    return await mail.attachmentUrl(ctx, attachmentId);
  },
});

// --- Held mail and spam ----------------------------------------------------------

/** How much held mail the review screen shows. */
const QUEUE = 50;

/** A held message of the caller's tenant: the only way to one. */
async function heldOfCaller(
  ctx: { auth: Auth; db: GenericDatabaseReader<DataModel> },
  heldId: GenericId<"supportHeld">,
): Promise<Doc<"supportHeld">> {
  const { tenant } = await requireStaff(ctx);
  const held = await ctx.db.get(heldId);
  if (!held) throw new Error("not a held message");
  requireTenant(tenant, held.tenant);
  return held;
}

/** `heldOfCaller` for `processAgain`, an action. */
export const heldForAction = internalQuery({
  args: { heldId: v.id("supportHeld") },
  handler: async (ctx, { heldId }): Promise<Doc<"supportHeld">> =>
    await heldOfCaller(ctx, heldId),
});

/** Mail held for a person (a new sender without a DMARC pass), oldest first. */
export const heldMail = query({
  args: {},
  handler: async (ctx) => {
    const { tenant } = await requireStaff(ctx);
    return await ctx.db
      .query("supportHeld")
      .withIndex("by_tenant", (q) => q.eq("tenant", tenant))
      .take(QUEUE);
  },
});

/** A person's decision on a held message: open a ticket, or spam. */
export const review = mutation({
  args: { heldId: v.id("supportHeld"), outcome: vOutcome },
  handler: async (ctx, { heldId, outcome }): Promise<void> => {
    const { messageId } = await heldOfCaller(ctx, heldId);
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
  args: { heldId: v.id("supportHeld") },
  handler: async (ctx, { heldId }) => {
    const held: Doc<"supportHeld"> = await ctx.runQuery(
      internal.guides.supportDesk.heldForAction,
      { heldId },
    );
    // `retryInbound` takes the component's inbound id, which `onInbound`
    // does not get: look it up from the message the row names, paging
    // through the unhandled mail of the row's tenant, oldest first.
    let after: { receivedAt: number; id: InboundId } | undefined;
    for (;;) {
      const page = await mail.listUnhandled(ctx, {
        tenant: held.tenant,
        limit: 100,
        after,
      });
      const row = page.find((r) => r.messageId === held.messageId);
      if (row) return await mail.retryInbound(ctx, row.id);
      if (page.length < 100) throw new Error("no longer held");
      const last = page[page.length - 1];
      after = { receivedAt: last.receivedAt, id: last.id };
    }
  },
});

/** The spam folder, newest first. */
export const spam = query({
  args: {},
  handler: async (ctx) => {
    const { tenant } = await requireStaff(ctx);
    return await ctx.db
      .query("supportSpam")
      .withIndex("by_tenant", (q) => q.eq("tenant", tenant))
      .order("desc")
      .take(50);
  },
});
