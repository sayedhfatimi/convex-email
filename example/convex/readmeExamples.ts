/**
 * Every code sample in the README is copied from this file, so the samples
 * are type-checked against the real API by `bun run check`. Nothing here is
 * called by the example app itself.
 */
import {
  type Auth,
  cronJobs,
  type DataModelFromSchemaDefinition,
  type DocumentByName,
  defineTable,
  type GenericDatabaseReader,
  internalMutationGeneric,
  internalQueryGeneric,
  type MutationBuilder,
  mutationGeneric,
  paginationOptsValidator,
  type QueryBuilder,
  queryGeneric,
  type SchemaDefinition,
  type TableNamesInDataModel,
} from "convex/server";
import { type GenericId, v } from "convex/values";
import {
  type CredentialPurpose,
  Email,
  type InboundId,
  type ProviderName,
  type ResendCredentials,
  type SesCredentials,
  type UnsubscribeCredentials,
  vCredentialPurpose,
  vEventForApp,
  vInboundFailedForApp,
  vInboundForApp,
  vProviderName,
  vUnsubscribeForApp,
} from "../../src/client/index.js";
import { components, internal } from "./_generated/api";
import { action, httpAction, internalAction } from "./_generated/server";
import { mail } from "./email";

// Not in the README. This app's schema (the live-test app's) does not have the
// `mailbox`, `mailProblems`, `notificationPreferences` or `staff` tables, so the builders, `Doc`,
// `Id` and `DatabaseReader` are typed with them locally, as an app's own
// `./_generated/server` and `./_generated/dataModel` type them once the tables
// are in its schema.
type DataModel = DataModelFromSchemaDefinition<
  SchemaDefinition<
    {
      mailbox: typeof mailbox;
      mailProblems: typeof mailProblems;
      notificationPreferences: typeof notificationPreferences;
      staff: typeof staff;
    },
    true
  >
>;
type Doc<T extends TableNamesInDataModel<DataModel>> = DocumentByName<
  DataModel,
  T
>;
type Id<T extends TableNamesInDataModel<DataModel>> = GenericId<T>;
type DatabaseReader = GenericDatabaseReader<DataModel>;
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

// --- Build a mailbox ----------------------------------------------------------

/** Your table: add it to `defineSchema` in `convex/schema.ts` as `mailbox`. */
export const mailbox = defineTable({
  tenant: v.optional(v.string()),
  threadId: v.string(),
  messageId: v.string(), // the component's message id
  direction: v.union(v.literal("inbound"), v.literal("outbound")),
  from: v.string(),
  subject: v.string(),
  text: v.optional(v.string()), // absent when the body came by reference
  attachments: v.array(v.object({ id: v.string(), filename: v.string() })),
  at: v.number(),
})
  .index("by_thread", ["tenant", "threadId", "at"])
  .index("by_message", ["messageId"]);

/** Set as `onInbound`: file each message under its thread. */
export const fileInbound = internalMutation({
  args: vInboundForApp,
  handler: async (ctx, m): Promise<{ handled: boolean; note?: string }> => {
    if (m.verdicts.dmarc === "fail") {
      // Not handled: it stays in `listUnhandled` for a person to look at.
      return { handled: false, note: "DMARC failed" };
    }
    // A retry can hand over a message that is filed already.
    const filed = await ctx.db
      .query("mailbox")
      .withIndex("by_message", (q) => q.eq("messageId", m.messageId))
      .first();
    if (filed) return { handled: true };
    await ctx.db.insert("mailbox", {
      tenant: m.tenant,
      threadId: m.threadId,
      messageId: m.messageId,
      direction: "inbound",
      from: m.from.address,
      subject: m.subject,
      // HTML-only mail gets `text` derived from its HTML (`textFromHtml`).
      text: m.text,
      attachments: m.attachments.map(({ id, filename }) => ({ id, filename })),
      at: Date.now(),
    });
    return { handled: true };
  },
});

/** Your table: add it to `defineSchema` in `convex/schema.ts` as `staff`. */
export const staff = defineTable({
  tokenIdentifier: v.string(), // from `ctx.auth.getUserIdentity()`
  tenant: v.optional(v.string()), // the tenant they work for, if you have tenants
  email: v.string(), // the member's own address, verified by your app
}).index("by_token", ["tokenIdentifier"]);

type Caller = { staff: Doc<"staff">; tenant: string | undefined };

/** Your app's rule for who may read, answer and send mail: a `staff` row. */
async function requireStaff(ctx: {
  auth: Auth;
  db: DatabaseReader;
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
  return { staff, tenant: staff.tenant };
}

/** A mailbox row of the caller's tenant: the only way to a message. */
async function rowOfCaller(
  ctx: { auth: Auth; db: DatabaseReader },
  rowId: Id<"mailbox">,
): Promise<Doc<"mailbox">> {
  const { tenant } = await requireStaff(ctx);
  const row = await ctx.db.get(rowId);
  // The same error for another tenant's row as for none at all.
  if (!row || row.tenant !== tenant) throw new Error("no such message");
  return row;
}

/** Actions have no `ctx.db`, so they run the same checks as internal queries. */
export const staffOfCaller = internalQuery({
  args: {},
  handler: async (ctx): Promise<Caller> => await requireStaff(ctx),
});

export const rowForAction = internalQuery({
  args: { rowId: v.id("mailbox") },
  handler: async (ctx, { rowId }): Promise<Doc<"mailbox">> =>
    await rowOfCaller(ctx, rowId),
});

/** One conversation of the caller's tenant, oldest first. */
export const thread = query({
  args: { threadId: v.string() },
  handler: async (ctx, { threadId }) => {
    const { tenant } = await requireStaff(ctx);
    return await ctx.db
      .query("mailbox")
      .withIndex("by_thread", (q) =>
        q.eq("tenant", tenant).eq("threadId", threadId),
      )
      .take(200);
  },
});

/** The full body: text and cleaned HTML, read from storage. */
export const messageBody = action({
  args: { rowId: v.id("mailbox") },
  handler: async (
    ctx,
    { rowId },
  ): Promise<{ text?: string; html?: string }> => {
    const row: Doc<"mailbox"> = await ctx.runQuery(
      internal.readmeExamples.rowForAction,
      { rowId },
    );
    return await mail.inboundBody(ctx, row.messageId);
  },
});

/** A download URL for one attachment, which serves it while it is stored. */
export const attachmentLink = query({
  args: { rowId: v.id("mailbox"), attachmentId: v.string() },
  handler: async (ctx, { rowId, attachmentId }): Promise<string | null> => {
    const row = await rowOfCaller(ctx, rowId);
    if (!row.attachments.some((a) => a.id === attachmentId)) {
      throw new Error("not an attachment of this message");
    }
    return await mail.attachmentUrl(ctx, attachmentId);
  },
});

/** Answer a message in its thread. */
export const replyInThread = mutation({
  args: { rowId: v.id("mailbox"), text: v.string() },
  handler: async (ctx, { rowId, text }): Promise<string> => {
    const row = await rowOfCaller(ctx, rowId);
    if (row.direction !== "inbound") throw new Error("not a received message");
    const original = await mail.get(ctx, row.messageId);
    if (!original) throw new Error("no such message");
    const subject = /^re:/i.test(original.subject)
      ? original.subject
      : `Re: ${original.subject}`;
    const id = await mail.send(ctx, {
      from: "Support <support@example.com>",
      // From the stored message, never from an argument. Its Reply-To only
      // when the sender is proved: otherwise anyone could set it.
      to:
        original.verdicts?.dmarc === "pass" && !original.malformedHeaders
          ? [...new Set([...original.replyTo, original.from])]
          : original.from,
      subject,
      text,
      // Sets In-Reply-To and References, and joins the original's thread.
      inReplyTo: row.messageId,
      tenant: row.tenant,
    });
    await ctx.db.insert("mailbox", {
      tenant: row.tenant,
      threadId: row.threadId,
      messageId: id,
      direction: "outbound",
      from: "support@example.com",
      subject,
      text,
      attachments: [],
      at: Date.now(),
    });
    return id;
  },
});

// --- Credentials for one tenant per call ---------------------------------

type TenantSecrets = {
  resendApiKey: string;
  resendWebhookSecret: string;
  unsubscribeSecret: string;
};

/** Replace the body with a lookup in your own (encrypted) table. */
export const tenantSecrets = internalQuery({
  args: { tenant: v.string() },
  handler: async (_ctx, { tenant }): Promise<TenantSecrets | null> => {
    const all: Record<string, TenantSecrets> = JSON.parse(
      process.env.TENANT_SECRETS ?? "{}",
    );
    return all[tenant] ?? null;
  },
});

export const tenantCredentials = internalAction({
  args: {
    provider: v.union(vProviderName, v.null()),
    tenant: v.union(v.string(), v.null()),
    purpose: vCredentialPurpose,
  },
  handler: async (
    ctx,
    args: {
      provider: ProviderName | null;
      tenant: string | null;
      purpose: CredentialPurpose;
    },
  ): Promise<ResendCredentials | SesCredentials | UnsubscribeCredentials> => {
    if (args.tenant === null) throw new Error("a tenant is required");
    const secrets: TenantSecrets | null = await ctx.runQuery(
      internal.readmeExamples.tenantSecrets,
      { tenant: args.tenant },
    );
    if (!secrets) throw new Error("unknown tenant");
    if (args.purpose === "unsubscribe") {
      return { unsubscribeSecret: secrets.unsubscribeSecret };
    }
    if (args.provider === "resend") {
      return {
        provider: "resend",
        apiKey: secrets.resendApiKey,
        webhookSecret: secrets.resendWebhookSecret,
      };
    }
    throw new Error("unsupported provider");
  },
});

// --- Cutover from Resend to SES ------------------------------------------

/** The same options as the main example, with SES as the sending provider. */
export const mailOnSes = new Email(components.email, {
  providers: ["resend", "ses"],
  sendVia: "ses",
  credentials: internal.email.credentials,
  onInbound: internal.email.route,
  testMode: process.env.EMAIL_LIVE !== "true",
  testAllowlist: ["me@example.com"],
  resend: { ownDomains: ["example.com"] },
});

// --- Sending ---------------------------------------------------------------

/** A reply to a stored message, with a tag the app can read back. */
export const sendTicketReply = mutation({
  args: { rowId: v.id("mailbox"), replyId: v.string() },
  handler: async (ctx, { rowId, replyId }): Promise<string> => {
    const row = await rowOfCaller(ctx, rowId);
    if (row.direction !== "inbound") throw new Error("not a received message");
    return await mail.send(ctx, {
      from: "Support <support@example.com>",
      to: row.from, // the stored message's sender, never an argument
      subject: "Re: your request",
      text: "Thanks, we are on it.",
      inReplyTo: row.messageId,
      tenant: row.tenant,
      tags: { ticket: row._id },
      // One key per reply: a key per ticket would swallow every later reply.
      idempotencyKey: `ticket-reply-${replyId}`,
    });
  },
});

/** `send` works from an action too: here, to the caller's own address. */
export const sendFromAction = action({
  args: {},
  handler: async (ctx): Promise<string> => {
    const { staff: me, tenant }: Caller = await ctx.runQuery(
      internal.readmeExamples.staffOfCaller,
      {},
    );
    return await mail.send(ctx, {
      from: "Example <hello@example.com>",
      to: me.email,
      subject: "Sent from an action",
      text: "Hello.",
      tenant,
    });
  },
});

/**
 * Queue a failed message again; `force` only after checking it never arrived.
 * Internal: call it from your own authorised admin function.
 */
export const retryFailedSend = internalMutation({
  args: { id: v.string(), force: v.optional(v.boolean()) },
  handler: async (ctx, { id, force }): Promise<void> => {
    await mail.retrySend(ctx, id, { force });
  },
});

/**
 * A newsletter: its own lane, with an unsubscribe link for the category.
 * Internal: your own code calls it for each subscriber it has chosen.
 */
export const sendNewsletter = internalMutation({
  args: { to: v.string() },
  handler: async (ctx, { to }): Promise<string> =>
    await mail.send(ctx, {
      from: "News <news@example.com>",
      to,
      subject: "This month",
      html: "<p>News.</p>",
      stream: "bulk",
      category: "newsletter",
    }),
});

/**
 * Store a file, then attach it. An attachment links to one message only.
 * Internal: your billing code calls it, and knows whose invoice it is.
 */
export const sendWithAttachment = internalMutation({
  args: { to: v.string(), bytes: v.bytes() },
  handler: async (ctx, { to, bytes }): Promise<string> => {
    const invoice = await mail.storeAttachment(ctx, {
      bytes,
      filename: "invoice.pdf",
      contentType: "application/pdf",
    });
    return await mail.send(ctx, {
      from: "Billing <billing@example.com>",
      to,
      subject: "Your invoice",
      text: "Attached.",
      attachments: [invoice],
    });
  },
});

/** For a large file: the browser uploads to this URL, then registers it. */
export const startUpload = mutation({
  args: {},
  handler: async (ctx): Promise<string> => {
    await requireStaff(ctx);
    return await mail.attachmentUploadUrl(ctx);
  },
});

export const finishUpload = mutation({
  args: {
    storageId: v.string(),
    filename: v.string(),
    contentType: v.string(),
  },
  handler: async (ctx, args): Promise<string> => {
    const { tenant } = await requireStaff(ctx);
    // Under the caller's tenant, so only that tenant's mail can attach it.
    return await mail.registerUpload(ctx, { ...args, tenant });
  },
});

// --- Reading: the app authorises, the component serves by bare id ---------

/** A message's status, reached through the caller's own row for it. */
export const myMessageStatus = query({
  args: { rowId: v.id("mailbox") },
  handler: async (ctx, { rowId }): Promise<string | null> => {
    // Never a bare message id from the client: your row names the message.
    const row = await rowOfCaller(ctx, rowId);
    return await mail.status(ctx, row.messageId);
  },
});

// --- Inbound ----------------------------------------------------------------

export const routeInbound = internalMutation({
  args: vInboundForApp,
  handler: async (
    _ctx,
    message,
  ): Promise<{ handled: boolean; note?: string }> => {
    if (message.verdicts.dmarc !== "pass" || message.malformedHeaders) {
      return { handled: false, note: "the sender isn't proved" };
    }
    // `parent.tags` are the tags this app set when it sent the original. A
    // reply from someone who was not a recipient only quotes our Message-ID,
    // so check `senderWasRecipient` before trusting them.
    const ticket = message.parent?.senderWasRecipient
      ? message.parent.tags.ticket
      : undefined;
    if (ticket === undefined) {
      return { handled: false, note: "not a reply to a ticket" };
    }
    return { handled: true };
  },
});

/** Your table: add it to `defineSchema` in `convex/schema.ts` as `mailProblems`. */
export const mailProblems = defineTable({
  inboundId: v.string(), // for `retryInbound`, once you know what was wrong
  tenant: v.optional(v.string()),
  from: v.optional(v.string()),
  deliveredTo: v.optional(v.array(v.string())),
  mailId: v.optional(v.string()),
  failure: v.string(),
  tries: v.number(),
  arrivedAs: v.optional(v.string()), // the message, once the mail is there
})
  .index("by_inbound", ["inboundId"])
  .index("by_mail", ["mailId"]);

/** Set as `onInboundFailed`: one open row for each mail that didn't arrive. */
export const onInboundFailed = internalMutation({
  args: vInboundFailedForApp,
  handler: async (ctx, m): Promise<null> => {
    const problem = {
      inboundId: m.id,
      tenant: m.tenant,
      from: m.from,
      deliveredTo: m.deliveredTo,
      mailId: m.mailId,
      failure: m.failure,
      tries: m.tries,
    };
    // A retry that fails again calls this again, with the same id.
    const row = await ctx.db
      .query("mailProblems")
      .withIndex("by_inbound", (q) => q.eq("inboundId", m.id))
      .unique();
    if (row) await ctx.db.replace(row._id, problem);
    else await ctx.db.insert("mailProblems", problem);
    return null;
  },
});

/** Set as `onInbound`: a mail that failed and is there now closes its row. */
export const fileAndClose = internalMutation({
  args: vInboundForApp,
  handler: async (ctx, m): Promise<{ handled: boolean }> => {
    if (m.mailId !== undefined) {
      const problems = await ctx.db
        .query("mailProblems")
        .withIndex("by_mail", (q) => q.eq("mailId", m.mailId))
        .take(100);
      for (const p of problems) {
        // The same mail to another tenant or address is another row.
        const isHere =
          (p.tenant === undefined || p.tenant === m.tenant) &&
          (!p.deliveredTo ||
            p.deliveredTo.some((a) => m.deliveredTo?.includes(a)));
        if (isHere) await ctx.db.patch(p._id, { arrivedAs: m.messageId });
      }
    }
    // File the mail here, as in the example of `onInbound`.
    return { handled: true };
  },
});

/** Bodies over 256 KiB arrive `bodyByReference`: read them in an action. */
export const readBody = internalAction({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<{ text?: string; html?: string }> =>
    await mail.inboundBody(ctx, id),
});

/**
 * A support screen: unhandled and failed inbound mail, and a retry. Internal:
 * call them from your own functions, after checking who is asking.
 */
export const unhandled = internalQuery({
  args: {},
  handler: async (ctx) => await mail.listUnhandled(ctx, { limit: 50 }),
});

export const retry = internalAction({
  args: { id: v.string() },
  handler: async (ctx, { id }) => await mail.retryInbound(ctx, id),
});

/**
 * Every unhandled and failed row, 100 at a time, counted for a report. Pass
 * the last row's `receivedAt` and `id` back unchanged; each sweep starts
 * again with no `after`.
 */
export const unhandledReport = internalAction({
  args: {},
  handler: async (ctx) => {
    const counts = { unhandled: 0, failed: 0 };
    let after: { receivedAt: number; id: InboundId } | undefined;
    for (;;) {
      const page = await mail.listUnhandled(ctx, { limit: 100, after });
      for (const row of page) {
        if (row.state === "failed") counts.failed++;
        else counts.unhandled++;
      }
      if (page.length < 100) break;
      const last = page[page.length - 1];
      after = { receivedAt: last.receivedAt, id: last.id };
    }
    return counts;
  },
});

/** Hand in a raw RFC 822 message the app already holds. */
export const receiveFromRouter = internalAction({
  args: { mime: v.bytes() },
  handler: async (ctx, { mime }): Promise<string> =>
    // Call this from your own authenticated route or function, the one that
    // actually receives the raw message. `verdicts` is omitted on purpose: the
    // component then reads a trusted Authentication-Results header, or records
    // no verdict. Pass `verdicts` only if your own router computed them.
    await mail.receiveRaw(ctx, { mime, source: "console-router" }),
});

/**
 * Remove one inbound message now (abuse, a privacy request). Internal: call
 * it from your own functions, after checking who is asking.
 */
export const purgeReceived = internalMutation({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<boolean> =>
    (await mail.purgeInbound(ctx, { id })).purged,
});

/**
 * Remove one stored message now, sent or received. Internal: call it from your
 * own functions, after checking who is asking.
 */
export const purgeMessage = internalMutation({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<"purged" | "in_flight" | "nothing"> => {
    const { purged, reason } = await mail.purgeMessage(ctx, { id });
    // `in_flight`: still being sent, so call this again later.
    return reason ?? (purged ? "purged" : "nothing");
  },
});

// --- Forward a message ----------------------------------------------------------

/** The signed-in staff member forwards a received message to themselves. */
export const forwardToMe = mutation({
  args: { rowId: v.id("mailbox") },
  handler: async (ctx, { rowId }): Promise<string> => {
    // Who gets it comes from your own table, never from an argument.
    const { staff: me } = await requireStaff(ctx);
    const row = await rowOfCaller(ctx, rowId);
    if (row.direction !== "inbound") throw new Error("not a received message");
    return await mail.forward(ctx, {
      inbound: row.messageId,
      from: "Support <support@example.com>",
      to: me.email,
      note: { text: "Forwarded from the support inbox." },
      tenant: row.tenant,
    });
  },
});

// --- Suppressions and unsubscribes -----------------------------------------

/** Internal: call it from your own authorised admin function. */
export const suppressed = internalQuery({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, { paginationOpts }) =>
    await mail.suppressions.list(ctx, { paginationOpts }),
});

export const unsuppress = internalMutation({
  args: { address: v.string() },
  handler: async (ctx, { address }): Promise<void> => {
    await mail.suppressions.remove(ctx, { address });
  },
});

/** Internal: your function checks that `address` is the signed-in user's own. */
export const preferences = internalQuery({
  args: { address: v.string() },
  handler: async (ctx, { address }) =>
    await mail.unsubscribes.list(ctx, { address }),
});

export const resubscribe = internalMutation({
  args: { address: v.string() },
  handler: async (ctx, { address }): Promise<void> => {
    await mail.unsubscribes.set(ctx, {
      address,
      category: "newsletter",
      unsubscribed: false,
    });
  },
});

/** Your table: add it to `defineSchema` in `convex/schema.ts` as `notificationPreferences`. */
export const notificationPreferences = defineTable({
  address: v.string(), // lower-case, as the component stores it
  newsletter: v.boolean(),
}).index("by_address", ["address"]);

/** Set as `onUnsubscribe`: a one-click opt-out switches the preference off. */
export const onUnsubscribe = internalMutation({
  args: vUnsubscribeForApp, // { tenant?, address, category, at }
  handler: async (ctx, { address, category }): Promise<null> => {
    if (category !== "newsletter") return null;
    const row = await ctx.db
      .query("notificationPreferences")
      .withIndex("by_address", (q) => q.eq("address", address))
      .unique();
    if (row) await ctx.db.patch(row._id, { newsletter: false });
    else
      await ctx.db.insert("notificationPreferences", {
        address,
        newsletter: false,
      });
    return null;
  },
});

/** Your settings page turns the preference on or off, and the component with it. */
export const setNewsletter = mutation({
  args: { on: v.boolean() },
  handler: async (ctx, { on }): Promise<void> => {
    // The address comes from the caller's identity, never from an argument,
    // and only once your auth provider has verified it.
    const user = await ctx.auth.getUserIdentity();
    if (!user?.email) throw new Error("not signed in");
    if (user.emailVerified !== true) throw new Error("email not verified");
    const address = user.email.trim().toLowerCase();
    const row = await ctx.db
      .query("notificationPreferences")
      .withIndex("by_address", (q) => q.eq("address", address))
      .unique();
    if (row) await ctx.db.patch(row._id, { newsletter: on });
    else
      await ctx.db.insert("notificationPreferences", {
        address,
        newsletter: on,
      });
    // Not an echo: `set` never calls `onUnsubscribe`.
    await mail.unsubscribes.set(ctx, {
      address,
      category: "newsletter",
      unsubscribed: !on,
    });
  },
});

// --- Delivery events ---------------------------------------------------------

export const onEvent = internalMutation({
  args: vEventForApp, // { messageId, type, bounceType?, at, tags, recipients? }
  handler: async (): Promise<null> => null,
});

// --- Filtering webhooks in your own route -------------------------------------

/**
 * Mount it with `http.route({ path: "/email/webhook/resend", method: "POST", handler: filteredResendWebhook })`.
 * The body is not verified yet, so use it only to drop requests, never to trust one.
 */
export const filteredResendWebhook = httpAction(async (ctx, request) => {
  // Read the body for your own check from a clone: a body can be read once.
  // A body that is not JSON, or is `null`, is dropped rather than a 500.
  const event: unknown = await request
    .clone()
    .json()
    .catch(() => null);
  const data = (event as { data?: Record<string, unknown> } | null)?.data;
  // Your sending domains and your `ownDomains` (receiving domains).
  const myDomains = ["example.com"];
  const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : [x]);
  // `Name <a@b>` or `a@b`; the domain must match exactly (not `evil-example.com`).
  const atMyDomain = (a: unknown) => {
    if (typeof a !== "string") return false;
    const addr = (/<([^<>]*)>\s*$/.exec(a)?.[1] ?? a).trim().toLowerCase();
    return myDomains.some((d) => addr.endsWith(`@${d}`));
  };
  // Sent, delivered, bounced and complained events name you in `from`; inbound
  // mail names you in `to`, `cc`, `bcc` or `received_for` (the adapter
  // accepts all four).
  const fields = [
    data?.from,
    data?.to,
    data?.cc,
    data?.bcc,
    data?.received_for,
  ];
  const mine = fields.flatMap(list).some(atMyDomain);
  if (!mine) return new Response("ignored", { status: 200 });
  return await mail.handleWebhook(ctx, request, "resend");
});

// --- Cleanup ------------------------------------------------------------------

/** Runs `cleanup` again while it reports `more`. */
export const cleanupAll = internalAction({
  args: {},
  handler: async (ctx): Promise<number> => {
    let removed = 0;
    for (;;) {
      const batch: { removed: number; more: boolean } = await ctx.runMutation(
        internal.email.cleanup,
        {},
      );
      removed += batch.removed;
      if (!batch.more) return removed;
    }
  },
});

/** Export this as the default from `convex/crons.ts`. */
export const exampleCrons = () => {
  const crons = cronJobs();
  crons.interval(
    "clean email",
    { hours: 24 },
    internal.readmeExamples.cleanupAll,
  );
  return crons;
};

/** Bodies go after five years, events that match no message after a week. */
export const cleanupOrphanedEvents = internalMutation({
  args: {},
  handler: async (ctx): Promise<{ removed: number; more: boolean }> =>
    await mail.cleanup(ctx, {
      olderThanMs: 5 * 365 * 24 * 60 * 60 * 1000,
      orphanedEventsOlderThanMs: 7 * 24 * 60 * 60 * 1000,
    }),
});
