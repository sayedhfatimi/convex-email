/**
 * Every code sample in `docs/guides/team-inbox.md` is copied from this file,
 * so the guide is type-checked against the real API by `bun run check`.
 * Nothing here is called by the example app itself.
 */
import {
  type Auth,
  type DataModelFromSchemaDefinition,
  type DocumentByName,
  defineTable,
  type GenericDatabaseReader,
  httpRouter,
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
  vInboundForApp,
} from "../../../src/client/index.js";
import { mail } from "../email";

// Not in the guide. This app's generated data model does not have the tables
// below, so the builders and `Doc` are typed here with them, as an app's own
// `./_generated/server` and `./_generated/dataModel` type them once the
// tables are in its schema.
type DataModel = DataModelFromSchemaDefinition<
  SchemaDefinition<
    {
      tenantInboxes: typeof tenantInboxes;
      inboxMessages: typeof inboxMessages;
      unroutedMail: typeof unroutedMail;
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

/** Which tenant owns each inbox address. One row per address, ever. */
export const tenantInboxes = defineTable({
  address: v.string(), // lower-cased, e.g. "acme@inbox.example.com"
  tenant: v.string(),
})
  .index("by_address", ["address"])
  .index("by_tenant", ["tenant"]);

/** A tenant's copy of a message, in or out. Every read goes through it. */
export const inboxMessages = defineTable({
  tenant: v.string(),
  inbox: v.string(), // the tenant's address it came to; replies go out from it
  messageId: v.string(), // the component's message id
  threadId: v.string(),
  direction: v.union(v.literal("inbound"), v.literal("outbound")),
  from: v.string(),
  subject: v.string(),
  text: v.optional(v.string()), // absent when the body came by reference
  bodyByReference: v.boolean(),
  verified: v.boolean(), // DMARC passed, headers well formed; or sent by us
  attachments: v.array(v.object({ id: v.string(), filename: v.string() })),
  at: v.number(),
})
  .index("by_tenant", ["tenant", "at"])
  .index("by_thread", ["tenant", "threadId", "at"])
  .index("by_message", ["tenant", "messageId"]);

/** Mail delivered to none of your inboxes: for your operators, not tenants. */
export const unroutedMail = defineTable({
  messageId: v.string(),
  from: v.string(),
  // The delivery recipients, or To and Cc for a raw hand-in.
  recipients: v.array(v.string()),
  subject: v.string(),
  at: v.number(),
});

// --- Inbox addresses --------------------------------------------------------------

/** Give a tenant an inbox address. Internal: call it from your admin code. */
export const addInbox = internalMutation({
  args: { tenant: v.string(), address: v.string() },
  handler: async (ctx, { tenant, address }): Promise<void> => {
    const normalized = address.trim().toLowerCase();
    const taken = await ctx.db
      .query("tenantInboxes")
      .withIndex("by_address", (q) => q.eq("address", normalized))
      .first();
    // Never hand an address to another tenant: people keep writing to it.
    if (taken) throw new Error("that address already belongs to a tenant");
    await ctx.db.insert("tenantInboxes", { address: normalized, tenant });
  },
});

// --- Inbound: route by recipient -------------------------------------------------

/** Set as `onInbound` in the `Email` options. */
export const fileTeamMail = internalMutation({
  args: vInboundForApp,
  handler: async (ctx, m): Promise<{ handled: boolean; note?: string }> => {
    // Set-up (b): a tenant route names the tenant, and the component
    // verified the webhook with that tenant's credentials. An adopted tenant
    // is not a route: it says whose mail this answers, not whom it is to.
    // Nor is the default `tenant` of your `Email` options, which the
    // account-level route gives every message.
    const routeTenant =
      m.tenantAdopted || m.tenant === mail.options.tenant
        ? undefined
        : m.tenant;

    // The addresses the provider delivered the mail to. A raw hand-in has
    // none, so it falls back to the To and Cc headers. An empty list means
    // it was delivered to none of your domains: no header fallback, so it
    // is unrouted on the account-level route.
    const recipients =
      m.deliveredTo ??
      [...m.to, ...m.cc].map((a) => a.address.trim().toLowerCase());

    // One row per tenant, from the first of its inboxes the mail reached.
    const inboxFor = new Map<string, string>();
    for (const inbox of await inboxesOf(ctx.db, recipients)) {
      if (routeTenant !== undefined && inbox.tenant !== routeTenant) continue;
      if (!inboxFor.has(inbox.tenant)) {
        inboxFor.set(inbox.tenant, inbox.address);
      }
    }
    if (routeTenant !== undefined && inboxFor.size === 0) {
      // Mail that came through a tenant's own account is that tenant's,
      // even when it reached none of its inboxes (an address not in
      // `tenantInboxes`, delivered to none of your domains, or a raw hand-in
      // whose headers name none).
      const first = await ctx.db
        .query("tenantInboxes")
        .withIndex("by_tenant", (q) => q.eq("tenant", routeTenant))
        .first();
      if (first) inboxFor.set(routeTenant, first.address);
    }

    if (inboxFor.size === 0) {
      // Handled, so the retention purge deletes the component's copy.
      await ctx.db.insert("unroutedMail", {
        messageId: m.messageId,
        from: m.from.address,
        recipients,
        subject: m.subject,
        at: Date.now(),
      });
      return { handled: true, note: "delivered to no inbox" };
    }

    for (const [tenant, inbox] of inboxFor) {
      // A retry can hand over a message that is filed already.
      const filed = await ctx.db
        .query("inboxMessages")
        .withIndex("by_message", (q) =>
          q.eq("tenant", tenant).eq("messageId", m.messageId),
        )
        .first();
      if (filed) continue;
      await ctx.db.insert("inboxMessages", {
        tenant,
        inbox,
        messageId: m.messageId,
        threadId: await threadFor(ctx.db, tenant, m),
        direction: "inbound",
        from: m.from.address,
        subject: m.subject,
        // Absent when the body is over 256 KiB: read it with `messageBody`.
        text: m.text,
        bodyByReference: m.bodyByReference,
        verified: m.verdicts.dmarc === "pass" && !m.malformedHeaders,
        attachments: m.attachments.map(({ id, filename }) => ({
          id,
          filename,
        })),
        at: Date.now(),
      });
    }
    return { handled: true, note: `filed for ${inboxFor.size} tenant(s)` };
  },
});

/**
 * The inboxes among `recipients`. Each tenant's row stores only its own inbox
 * from them, never the list: it can name another tenant's Bcc'd address.
 */
async function inboxesOf(
  db: GenericDatabaseReader<DataModel>,
  recipients: string[],
): Promise<Doc<"tenantInboxes">[]> {
  const found: Doc<"tenantInboxes">[] = [];
  for (const address of new Set(recipients)) {
    // Throws if two tenants hold the address: the message is then left
    // unhandled, filed for neither, until the table is fixed.
    const inbox = await db
      .query("tenantInboxes")
      .withIndex("by_address", (q) => q.eq("address", address))
      .unique();
    if (inbox) found.push(inbox);
  }
  return found;
}

/**
 * The tenant's thread for a message: the thread of the tenant's own reply it
 * answers, if any, else the component's. Only this tenant's rows are read.
 */
async function threadFor(
  db: GenericDatabaseReader<DataModel>,
  tenant: string,
  m: InboundForApp,
): Promise<string> {
  const parent = m.parent;
  if (parent) {
    const ours = await db
      .query("inboxMessages")
      .withIndex("by_message", (q) =>
        q.eq("tenant", tenant).eq("messageId", parent.messageId),
      )
      .first();
    if (ours) return ours.threadId;
  }
  return m.threadId;
}

// --- Auth: the app's own rules ----------------------------------------------------

/** Who may work a tenant's inbox. Add it to `defineSchema` as `staff`. */
export const staff = defineTable({
  tokenIdentifier: v.string(), // from `ctx.auth.getUserIdentity()`
  tenant: v.string(), // the tenant whose inbox they work
}).index("by_token", ["tokenIdentifier"]);

/** Your app's rule for members: a row in your `staff` table. */
async function requireStaff(ctx: {
  auth: Auth;
  db: GenericDatabaseReader<DataModel>;
}): Promise<{ staff: Doc<"staff">; tenant: string }> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new Error("not signed in");
  // Signed in is not enough: your tenants' customers can sign in too.
  const staff = await ctx.db
    .query("staff")
    .withIndex("by_token", (q) =>
      q.eq("tokenIdentifier", identity.tokenIdentifier),
    )
    .unique();
  if (!staff) throw new Error("not a member of a tenant");
  // The tenant comes from your row, never from an argument or a claim.
  return { staff, tenant: staff.tenant };
}

/** A row of the caller's tenant: the only way to a message's contents. */
async function rowOfCaller(
  ctx: { auth: Auth; db: GenericDatabaseReader<DataModel> },
  rowId: GenericId<"inboxMessages">,
): Promise<Doc<"inboxMessages">> {
  const { tenant } = await requireStaff(ctx);
  const row = await ctx.db.get(rowId);
  // The same error for another tenant's row as for none at all.
  if (!row || row.tenant !== tenant) throw new Error("no such message");
  return row;
}

// --- The team's screens --------------------------------------------------------------

/** The caller's tenant's newest messages. */
export const inbox = query({
  args: {},
  handler: async (ctx) => {
    const { tenant } = await requireStaff(ctx);
    return await ctx.db
      .query("inboxMessages")
      .withIndex("by_tenant", (q) => q.eq("tenant", tenant))
      .order("desc")
      .take(50);
  },
});

/** One of the caller's tenant's threads, oldest first. */
export const thread = query({
  args: { threadId: v.string() },
  handler: async (ctx, { threadId }) => {
    const { tenant } = await requireStaff(ctx);
    return await ctx.db
      .query("inboxMessages")
      .withIndex("by_thread", (q) =>
        q.eq("tenant", tenant).eq("threadId", threadId),
      )
      .take(200);
  },
});

/** URLs for the stored text and cleaned HTML, for any size of body. */
export const messageBody = query({
  args: { rowId: v.id("inboxMessages") },
  handler: async (
    ctx,
    { rowId },
  ): Promise<{ textUrl: string | null; htmlUrl: string | null }> => {
    const row = await rowOfCaller(ctx, rowId);
    // Authorised by the row, never by `message.tenant`: on a shared account
    // the component's message has no tenant, or the one it adopted.
    const message = await mail.get(ctx, row.messageId);
    if (!message) throw new Error("the message is gone");
    return { textUrl: message.textUrl, htmlUrl: message.htmlUrl };
  },
});

/** A download URL for one attachment, which serves it while it is stored. */
export const attachmentLink = query({
  args: { rowId: v.id("inboxMessages"), attachmentId: v.string() },
  handler: async (ctx, { rowId, attachmentId }): Promise<string | null> => {
    const row = await rowOfCaller(ctx, rowId);
    if (!row.attachments.some((a) => a.id === attachmentId)) {
      throw new Error("not an attachment of this message");
    }
    return await mail.attachmentUrl(ctx, attachmentId);
  },
});

/** Answer a message from the inbox it came to, in its thread. */
export const reply = mutation({
  args: { rowId: v.id("inboxMessages"), text: v.string() },
  handler: async (ctx, { rowId, text }): Promise<string> => {
    const row = await rowOfCaller(ctx, rowId);
    if (row.direction !== "inbound") throw new Error("not a received message");
    const original = await mail.get(ctx, row.messageId);
    if (!original) throw new Error("the message is gone");
    const subject = /^re:/i.test(original.subject)
      ? original.subject
      : `Re: ${original.subject}`;
    // Reply-To is honoured only when DMARC vouched for the sender.
    const to = row.verified
      ? [...new Set([...original.replyTo, original.from])]
      : original.from;
    const id = await mail.send(ctx, {
      from: row.inbox,
      to,
      subject,
      text,
      // Sets In-Reply-To and References. `send` refuses a component id from
      // another tenant, and on a shared account the original usually has
      // none: cite its Message-ID instead.
      inReplyTo:
        original.tenant === row.tenant
          ? original.id
          : citable(original.rfcMessageId),
      tenant: row.tenant,
    });
    await ctx.db.insert("inboxMessages", {
      tenant: row.tenant,
      inbox: row.inbox,
      messageId: id,
      threadId: row.threadId,
      direction: "outbound",
      from: row.inbox,
      subject,
      text,
      bodyByReference: false,
      verified: true,
      attachments: [],
      at: Date.now(),
    });
    return id;
  },
});

/** A Message-ID `send` accepts, `<left@right>`; a malformed one is not cited. */
function citable(rfcMessageId: string): string | undefined {
  return /^<[^<>\s@]+@[^<>\s]+>$/.test(rfcMessageId) ? rfcMessageId : undefined;
}

// --- Your operators --------------------------------------------------------------

/** Unrouted mail, newest first. Internal: check the caller is an operator. */
export const unrouted = internalQuery({
  args: {},
  handler: async (ctx) =>
    await ctx.db.query("unroutedMail").order("desc").take(50),
});

// --- Set-up (b): tenant routes, in `convex/http.ts` ------------------------------

const http = httpRouter();

// Each tenant's own Resend account posts to /email/webhook/resend/<tenant>.
http.route({
  pathPrefix: "/email/webhook/resend/",
  method: "POST",
  handler: mail.webhookHandler("resend", {
    tenantPathPrefix: "/email/webhook/resend/",
  }),
});
// Each tenant's SES SNS subscription posts to /email/webhook/ses/<tenant>.
http.route({
  pathPrefix: "/email/webhook/ses/",
  method: "POST",
  handler: mail.webhookHandler("ses", {
    tenantPathPrefix: "/email/webhook/ses/",
  }),
});
