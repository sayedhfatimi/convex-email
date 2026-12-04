<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sayedhfatimi/convex-email/main/docs/brand/convex-email.on-dark.svg">
    <img alt="convex-email, a Valeon project" src="https://raw.githubusercontent.com/sayedhfatimi/convex-email/main/docs/brand/convex-email.svg" width="440">
  </picture>
</p>

<p align="center"><strong>Email for Convex, both ways.</strong></p>

<p align="center"><a href="https://www.convex.dev/components/sayedhfatimi/convex-email"><img alt="Convex Component" src="https://www.convex.dev/components/badge/sayedhfatimi/convex-email"></a></p>

# @sayedhfatimi/convex-email

<!-- START: Include on https://convex.dev/components -->

Send **and receive** email in [Convex](https://convex.dev), on Resend or Amazon SES, so you can build inboxes, support desks and reply-by-email into your app. One client class, `Email`, stores every message and delivery event and keeps suppressions, unsubscribes and threads in one place, so you can move from one provider to the other without losing any of it.

Live demo: [convex-email.dev](https://convex-email.dev) is a public inbox: email it and watch your message arrive, parsed and verified, grouped into tickets by thread. It also sends to Resend's test addresses. Its source is [convex-email-demo](https://github.com/sayedhfatimi/convex-email-demo).

Guides: [build a support desk, reply-by-email and a team inbox per tenant](https://github.com/sayedhfatimi/convex-email/blob/main/docs/guides/README.md).

## Why convex-email

Receiving, from Resend receiving, an SES receipt rule, or raw MIME you already hold:

- **Parsed and cleaned.** The message is parsed (MIME for SES and raw mail, the Receiving API's JSON for Resend), the HTML cleaned with an allow-list (remote images kept but flagged), and bodies and attachments stored in file storage.
- **Verdicts.** SPF, DKIM and DMARC from the provider, from verdicts you pass with raw MIME, or from an `Authentication-Results` header you trust.
- **Threading.** A reply joins the thread of the message it answers. When it answers one of yours, `parent` names that message, its tags, and whether the sender was one of its recipients; `parent` is always a message of the reply's own thread.
- **De-duplication.** A provider that delivers the same notification twice gets one stored message.
- **An `onInbound` hook.** Your mutation gets each message, normalized, and returns `{ handled }`. Unhandled and failed mail stays listable and can be retried.
- **Text for HTML-only mail.** When the sender sent only HTML, `text` is derived from it and flagged `textFromHtml`.

Sending:

- **An outbox.** `mail.send` returns a message id at once; delivery runs in the background, with retries, on separate transactional and bulk queues.
- **Suppression.** Hard bounces and complaints suppress the address for later sends.
- **One-click unsubscribe.** RFC 8058 `List-Unsubscribe` headers with signed links, per category.
- **Events.** Sent, delivered, bounced, complained and the rest update the message, with an optional `onEvent` hook. An optional `onUnsubscribe` hook tells your app when a recipient unsubscribes.
- **Tenants.** One deployment can serve several customers, each with their own provider account.
- **Test mode**, on by default: only addresses you allowlist are really sent to.
- **Resend to SES cutover** (and back) by flipping `sendVia`, keeping suppressions, unsubscribes and threads.

Credentials never enter the component: your app supplies them from a callback, per use.

Status: released (0.1.x) and tested live against Resend and Amazon SES. What was confirmed, and what is still open, is under [Verified live, and what is not yet](#verified-live-and-what-is-not-yet).

The component runs entirely in Convex's default runtime. Components cannot contain `"use node"` files, so HTML cleaning, SNS signature checks and SigV4 signing all use runtime-neutral libraries.

## Install

```sh
bun add @sayedhfatimi/convex-email
# or: npm install @sayedhfatimi/convex-email
```

Requires `convex` `^1.51.1`. Mount the component in `convex/convex.config.ts`:

<!-- sample: condensed -->
```ts
import { defineApp } from "convex/server";
import email from "@sayedhfatimi/convex-email/convex.config.js";

const app = defineApp();
app.use(email);

export default app;
```

## What your app writes

The example app in [`example/convex`](example/convex) is the working version of the next two files (shown here slightly condensed), and every other sample in this README is copied from [`example/convex/readmeExamples.ts`](example/convex/readmeExamples.ts). Both are type-checked against the real API by `bun run check`.

<!-- sample: condensed -->
```ts
// convex/email.ts
import { v } from "convex/values";
import {
  type CredentialPurpose,
  Email,
  type ProviderName,
  type ResendCredentials,
  type SesCredentials,
  type UnsubscribeCredentials,
  vCredentialPurpose,
  vEventForApp,
  vInboundForApp,
  vProviderName,
} from "@sayedhfatimi/convex-email";
import { components, internal } from "./_generated/api";
import { internalAction, internalMutation } from "./_generated/server";

export const mail = new Email(components.email, {
  providers: ["resend", "ses"], // every provider this deployment talks to
  sendVia: "resend", // where new mail goes; flipping it is the cutover
  credentials: internal.email.credentials,
  onInbound: internal.email.route, // optional
  onEvent: internal.email.onEvent, // optional
  onUnsubscribe: internal.email.onUnsubscribe, // optional
  // Mail only really leaves for the allowlist until EMAIL_LIVE=true.
  testMode: process.env.EMAIL_LIVE !== "true",
  testAllowlist: ["me@example.com"],
  resend: { ownDomains: ["example.com"] }, // Resend inbound only, see below
  unsubscribe: { url: `${process.env.CONVEX_SITE_URL}/email/unsubscribe` },
});

/**
 * The only place a secret is read. The component calls this for every send,
 * inbound fetch, webhook verification and unsubscribe, and keeps nothing.
 */
export const credentials = internalAction({
  args: {
    provider: v.union(vProviderName, v.null()),
    tenant: v.union(v.string(), v.null()),
    purpose: vCredentialPurpose,
  },
  handler: async (
    _ctx,
    args: {
      provider: ProviderName | null;
      tenant: string | null;
      purpose: CredentialPurpose;
    },
  ): Promise<ResendCredentials | SesCredentials | UnsubscribeCredentials> => {
    // Asked with `provider: null`: the secret belongs to no provider, so
    // unsubscribe links keep working across a provider cutover.
    if (args.purpose === "unsubscribe") {
      return { unsubscribeSecret: process.env.EMAIL_UNSUBSCRIBE_SECRET! };
    }
    if (args.provider === "resend") {
      return {
        provider: "resend",
        apiKey: process.env.RESEND_API_KEY!,
        webhookSecret: process.env.RESEND_WEBHOOK_SECRET!,
      };
    }
    if (args.provider === "ses") {
      return {
        provider: "ses",
        region: process.env.AWS_REGION!,
        accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
        configurationSets: {
          transactional: process.env.SES_CONFIGURATION_SET!,
        },
        trustedTopicArns: process.env.SES_TOPIC_ARNS!.split(","),
        inboundBuckets: process.env.SES_INBOUND_BUCKETS!.split(","),
      };
    }
    throw new Error("unknown provider");
  },
});

export const route = internalMutation({
  args: vInboundForApp,
  handler: async (_ctx, message) => ({
    handled: message.verdicts.dmarc === "pass",
  }),
});

export const onEvent = internalMutation({
  args: vEventForApp,
  handler: async () => null,
});
```

The `!` assertions keep the snippet short; the example app checks each variable and fails with its name when one is missing.

Create **one `Email` instance per component mount** and use it everywhere. Each call stores the options it was made with (provider list, handles, test mode, adapter options) in a single config row that background work reads; two instances with different options would overwrite each other, last writer wins. A message's unsubscribe settings are the exception: they are captured when it is sent.

Routes are mounted by your app, not by the component:

<!-- sample: condensed -->
```ts
// convex/http.ts
import { httpRouter } from "convex/server";
import { mail } from "./email";

const http = httpRouter();

// Each configured provider keeps its own route; both stay mounted in a cutover.
// On Resend mount ONE account-level route: Resend sends every event to every
// endpoint, so per-tenant Resend routes would store each inbound mail once per
// route.
http.route({
  path: "/email/webhook/resend",
  method: "POST",
  handler: mail.webhookHandler("resend"),
});
http.route({
  path: "/email/webhook/ses",
  method: "POST",
  handler: mail.webhookHandler("ses"),
});
// Tenants with their own provider accounts mount a tenant path segment.
http.route({
  pathPrefix: "/email/webhook/ses/",
  method: "POST",
  handler: mail.webhookHandler("ses", {
    tenantPathPrefix: "/email/webhook/ses/",
  }),
});

// The page your app serves at this URL receives `t` and POSTs it back (see
// Unsubscribe). Without `redirectTo` the built-in confirm page is shown.
http.route({
  path: "/email/unsubscribe",
  method: "GET",
  handler: mail.unsubscribeHandler({
    redirectTo: "https://app.example.com/unsubscribed",
  }),
});
http.route({
  path: "/email/unsubscribe",
  method: "POST",
  handler: mail.unsubscribeHandler(),
});

export default http;
```

The webhook URLs are on your deployment's HTTP actions domain (`https://<deployment>.convex.site/email/webhook/resend`).

To filter or route requests yourself (for example when the provider account is shared with other apps), call `mail.handleWebhook(ctx, request, provider)` from your own `httpAction`; pass `{ tenant }` as the fourth argument to scope the event to a tenant. `tenant` also selects which webhook secret verifies the request, so it must come from your app (for example from the route), never from the request body or headers. Read the body for your own check with `request.clone()`, because a body can be read only once.

```ts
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
```

## Build a mailbox

The [guides](https://github.com/sayedhfatimi/convex-email/blob/main/docs/guides/README.md) go further, starting with the [support desk walkthrough](https://github.com/sayedhfatimi/convex-email/blob/main/docs/guides/support-desk.md).

With the set-up above, an inbox, a support desk or reply-by-email is a table of your own plus a few functions. Your `onInbound` mutation files each message under its `threadId`; your queries list a thread; replies go out with `inReplyTo`, which puts them in the same thread.

The table, and the `onInbound` mutation that fills it (set it as `onInbound` in the `Email` options):

```ts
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
}).index("by_thread", ["tenant", "threadId", "at"]);

/** Set as `onInbound`: file each message under its thread. */
export const fileInbound = internalMutation({
  args: vInboundForApp,
  handler: async (ctx, m): Promise<{ handled: boolean; note?: string }> => {
    if (m.verdicts.dmarc === "fail") {
      // Not handled: it stays in `listUnhandled` for a person to look at.
      return { handled: false, note: "DMARC failed" };
    }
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
```

Returning `{ handled: true }` marks the message handled. Returning `handled: false`, or throwing, keeps it `unhandled`: `mail.listUnhandled` lists it, with the `note` you returned, and `mail.retryInbound` calls `onInbound` again (see [Inbound mail](#inbound-mail)). Only the `onInbound` result sets this flag; keep your own open or answered state in your table.

Who may read and answer this mail is your app's rule, not the component's. Here it is a `staff` table of your own, and two helpers that every public function in this section calls: `requireStaff` finds the caller's `staff` row (being signed in is not enough), and `rowOfCaller` loads a `mailbox` row only when it is in the caller's tenant. `staffOfCaller` and `rowForAction` are the same checks as internal queries, for actions. `Doc`, `Id` and `DatabaseReader` are the types from your `./_generated/dataModel` and `./_generated/server`.

```ts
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
```

List a thread, and read what a row does not hold:

```ts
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
```

The row keeps `text` for the thread view. `messageBody` reads the text and cleaned HTML from storage (as `get`'s `htmlUrl` and `textUrl` do), which you need when together they are over 256 KiB: `onInbound` then gets `bodyByReference: true` and no `text` or `html`. Show the HTML with remote images blocked by default (`hasRemoteImages` tells you there are some), and open stored bodies and attachment URLs away from your app's own origin (see [Inbound mail](#inbound-mail)).

Reply in the thread:

```ts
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
      // when DMARC vouched for the sender: otherwise anyone could set it.
      to:
        original.verdicts?.dmarc === "pass"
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
```

The reply goes to the stored message's `From`, and also to its `Reply-To` only when DMARC passed (`verdicts.dmarc === "pass"`): without a pass, anyone could have written the `Reply-To`, and your answer would go to them. When the customer answers your reply, the answer arrives with the same `threadId` and a `parent` naming your message, so it lands in the same conversation.

What your app owns:

- **Auth.** `get`, `inboundBody`, `attachmentUrl` and `status` take bare ids, and the component has no notion of users. `requireStaff` and `rowOfCaller` stand in for your own rules. `thread` reads only the caller's tenant. The others take the id of a `mailbox` row, never a component message id, and reach the message only through a row of the caller's tenant, so a guessed id gets nothing. An action has no `ctx.db`, so `messageBody` runs the same check as the internal query `rowForAction`. The public samples after this section call the same helpers, apart from `setNewsletter`, which acts only on the caller's own verified address; the admin ones, and `receiveFromRouter`, are `internal*` functions for you to call from your own authorised code.
- **Tenants.** The component threads within a tenant, but a thread id is a Message-ID, so two tenants can hold the same one: the table's index starts with the tenant, and the caller's tenant comes from their `staff` row, never from an argument. A single-tenant app has no tenant: its staff and mailbox rows have none, and they match. If you set a default `tenant` in the `Email` options, inbound mail carries it, so give your staff rows that tenant too.
- **Retention.** `cleanup` deletes stored bodies and attachment files past its cut-off, and with `purge: true` the messages too (see [Housekeeping](#housekeeping)); keep in your table what you need for longer.
- **Trust.** Threading follows the `In-Reply-To` and `References` headers the sender wrote, so anyone who quotes a Message-ID joins its thread. Check `verdicts`, and `parent.senderWasRecipient` for a reply to your own mail, before you act on who a message claims to be from.

## Sending

Being signed in is not enough to send. Every public sample from here on checks its caller with `requireStaff` or `rowOfCaller` from [Build a mailbox](#build-a-mailbox), with two exceptions: `setNewsletter` acts only on the caller's own address, from a verified identity email, and the webhook route `filteredResendWebhook` is checked by the provider's signature. None takes a recipient from its arguments: `sendTicketReply` answers the stored message's `From`, `replyInThread` its `From` (and its `Reply-To` too only on a DMARC pass), and a message to oneself goes to the caller's own address from your table. A function that sends to any other address, such as a newsletter to each subscriber, is `internal*`, for your own code to call once it has decided who gets what.

`mail.send(ctx, input)` works from a mutation or an action and returns the message id. It validates, writes the message row and the bodies, and queues delivery; it does not wait for the provider.

```ts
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
```

Fields: `from`, `to`, `cc`, `bcc`, `replyTo` (a string or an array), `subject`, `html` and/or `text` (at least one), `attachments`, `inReplyTo`, `category`, `tenant`, `stream`, `tags`, `headers`, `idempotencyKey`.

- `inReplyTo` is a component message id or an RFC `Message-ID`. The component sets `In-Reply-To` and `References` and puts the message in the parent's thread.
- `stream` is `"transactional"` (default) or `"bulk"`. Each has its own queue, so a newsletter cannot delay a sign-in email. A bulk send can use a second SES configuration set (`configurationSets.bulk`).
- `idempotencyKey` is per tenant: a second `send` with the same key returns the first message's id instead of sending again, until `cleanup` with `purge: true` deletes the first message. The replay returns the first message whatever the second call's content: the content is not compared, so use a new key for a different message.
- `tags` come back on `onEvent` and, for replies, on `parent.tags` in `onInbound`. Keys match `^[A-Za-z][A-Za-z0-9_-]{0,63}$`, values match `^[A-Za-z0-9_-]{1,256}$`, at most 50 tags, and the `cx_` prefix is reserved.
- `headers` are extra headers. You cannot set structural or threading headers (`From`, `To`, `Cc`, `Bcc`, `Sender`, `Reply-To`, `Subject`, `Date`, `Return-Path`, `MIME-Version`, `Message-ID`, `In-Reply-To`, `References`, `List-Unsubscribe`, `List-Unsubscribe-Post`, anything `Content-*`), and each name may appear once (case-insensitive). At most 50 headers, each value up to 998 characters with no control characters. SESv2 accepts at most 15 custom headers: more than that is a permanent error from SES.
- At most 100 recipients across `to`, `cc` and `bcc`. Addresses are lower-cased and de-duplicated. An address may not contain `"` or `;` (a send that names one throws `is not a valid address`). Recipients are sent as bare addresses (display names are not kept) in 0.1.0; the `from` display name is kept (on SES a non-ASCII one is RFC 2047 encoded).
- When `unsubscribe` is configured, a message with a `category` must have exactly one recipient across `to`, `cc` and `bcc`: the unsubscribe link in it names that address.
- The raw size limit is 10 MiB on both adapters (bodies plus attachments). The providers allow about 30 MiB raw (40 MB after base64), but a send holds the whole message in memory in Convex's default runtime, so the component stays well below that; the live probes measure the real ceiling.

Sending from an action works the same way. An action has no `ctx.db`, so it checks its caller with the internal query `staffOfCaller`:

```ts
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
```

### Attachments

Store the file first, then pass its id. An attachment can be linked to one message only. The sample is internal because it takes the recipient as an argument: call it from your own code that knows whose invoice it is.

```ts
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
```

For a large file, have the browser upload to a one-time URL instead of passing bytes through a mutation:

```ts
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
```

`registerUpload` registers a file by its storage id, and the component cannot tell who uploaded it: register only ids your own upload flow handed back. `finishUpload` registers the file under the caller's tenant, so only that tenant's mail can attach it. `storeAttachment` and `registerUpload` also take `contentId` and `disposition: "inline"` for images referenced from the HTML (`cid:`). Files that are stored but never attached are removed by `cleanup`.

### Statuses

A message's `status` is one of `queued`, `test`, `suppressed`, `sending`, `sent`, `delivery_delayed`, `delivered`, `bounced`, `complained`, `failed`, `rejected` (and `received` for inbound mail). It only moves forward, so events that arrive out of order cannot undo a later state. `mail.status(ctx, id)` returns it; `mail.get(ctx, id)` returns the message with its attachments, events and URLs that serve the stored bodies while they are stored (`null` once `cleanup` has removed them).

Delivery to the provider is retried when the failure is transient (8 attempts, backing off from 5 s and doubling: about ten minutes in all), and recorded as `failed` with an error text when it is not or when the attempts run out. A provider 5xx counts as a possible acceptance: the message is marked `deliveryAmbiguous` (and is still retried). Resend's daily or monthly quota error fails at once, without retries. The error text never contains a credential and is cut to 1000 characters. The transactional queue runs 4 sends at a time, the bulk queue 2.

`mail.retrySend(ctx, messageId)` queues a `failed` message again (status back to `queued`, error cleared, on its own stream's queue). It re-runs the suppression and unsubscribe checks first, so a recipient who bounced, complained or unsubscribed since is dropped into `suppressedRecipients`; if no `To` recipient is left the message becomes `suppressed` and is not queued. Test mode is applied again from the config stored by the last send or webhook, not the app's current options, so a deploy that turns test mode on reaches retries only once a send or webhook has stored it. It returns the resulting status (`queued`, `suppressed`, or `test` when test mode is on and a recipient is not in `testAllowlist`, in which case nothing is sent). A retry that queues clears `deliveryAmbiguous`. It throws for any other status, and for a failure the provider reported after accepting the message (send that one anew). When an attempt ended without an answer from the provider (a network error, a timeout or a provider 5xx), the message is marked `deliveryAmbiguous` (readable from `get`): the provider may already have delivered it. `retrySend` then refuses unless you pass `{ force: true }`. Resend drops a resend of the same message within its idempotency window (the key is the component message id); SES has no idempotency key, so a forced retry on SES can deliver twice.

```ts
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
```

Delivery is at-least-once in one narrow window: if the process dies between the provider accepting a message and the component recording it, the retry sends again. Resend drops the duplicate through the `Idempotency-Key` header (the component message id); SES has no idempotency key, so on SES that window can produce a duplicate. If the job cannot record the provider's acceptance, Workpool's completion step records it. A result with no recordable provider id ends the message `failed` and `deliveryAmbiguous` (error text: "the provider may have accepted this message, but its result could not be recorded"). Only a deterministic bug in the completion step itself, failing both inline and on Workpool's retry, could leave a message in `sending`.

## Credentials and the security model

The `credentials` callback is an `internalAction` of yours. The component calls it with `{ provider, tenant, purpose }` every time it needs a secret (`send`, `fetchInbound`, `verifyWebhook`, `unsubscribe`), uses the result in memory, and discards it. No API key, AWS secret, webhook secret or unsubscribe secret is written to a table, a log line or an error message. What the component stores is a function handle for your callback (a reference, not a secret).

For one set of credentials from environment variables, see `email.ts` above. For per-tenant secrets, look them up by tenant:

```ts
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
```

Throw for a tenant you do not know: a message whose credentials cannot be fetched is recorded as `failed`, and a webhook for it gets a 500 and is not stored (the provider retries it).

**Your app authorises reads.** The component has no notion of users. `status`, `get`, `inboundBody` and `attachmentUrl` take bare ids, so anything you expose to a client must first check that the id belongs to the caller (and tenant) in your own tables. Take the id of your own row, as `rowOfCaller` does, not a message id:

```ts
/** A message's status, reached through the caller's own row for it. */
export const myMessageStatus = query({
  args: { rowId: v.id("mailbox") },
  handler: async (ctx, { rowId }): Promise<string | null> => {
    // Never a bare message id from the client: your row names the message.
    const row = await rowOfCaller(ctx, rowId);
    return await mail.status(ctx, row.messageId);
  },
});
```

Other rules the component keeps for you: it never reads `process.env`, never reads `ctx.auth`, and defines no HTTP routes of its own.

## Test mode

`testMode` defaults to `true`. In test mode, a message is only sent when every remaining recipient (to, cc and bcc) is in `testAllowlist`; otherwise it is stored with status `test` and nothing leaves. Set `testMode: false` (the example uses `EMAIL_LIVE=true`) when you are ready for real recipients. Suppressed and unsubscribed recipients are dropped before the test-mode check. `retrySend` applies test mode too, using the stored config.

## Tenants

`tenant` is optional everywhere. The component keeps suppressions, unsubscribes, Message-ID lookups and threads inside a tenant, and passes the tenant to your `credentials` callback.

- A single-tenant app never passes one.
- An app with one tenant per deployment sets `tenant` in the `Email` options: it is the default for every call that does not pass its own.
- A multi-tenant app passes `tenant` on each call (`send`, `storeAttachment`, `suppressions.*`, `unsubscribes.*`, `listUnhandled`, `receiveRaw`).
- On SES the tenant is also sent as the SES `TenantName`. On Resend it is kept by the component only and never sent to the provider.

Webhooks are verified with the tenant's own credentials, so the tenant has to come from the URL, not the payload. Mount the route with a `tenantPathPrefix` (the route's own `pathPrefix`); exactly one path segment after it is the tenant, matching `[A-Za-z0-9._~-]{1,128}`, and anything else is a 400. Events and inbound mail are scoped to the tenant whose credentials verified the webhook.

On a shared provider account mounted with one account-level route (no route tenant and no default `tenant`; the right set-up for Resend), inbound mail arrives with no tenant. When it answers one of your messages and its `From` is one of that message's recipients, it takes that message's tenant and the `onInbound` message carries `tenantAdopted: true`. A stranger quoting the same Message-ID gets neither the tenant nor a `parent`. Known limit: a redelivered, tenant-adopted inbound message that has no Message-ID can be stored twice (rare: Resend inbound always carries one).

Two consequences to plan for:

- An app that sets a default tenant but also sends for other tenants through one shared provider account needs per-tenant routes on SES (one SNS subscription per tenant route): the plain route belongs to the default tenant, so events for other tenants' messages arriving there are stored as unmatched (orphan) events. On a shared Resend account per-tenant routes do not work (Resend sends every event to every endpoint): leave the default tenant unset and mount one account-level route.
- Messages stored without a tenant become unmatched once a default tenant is configured: events no longer find them. Pick the default before you send.

## Delivery events

Each webhook is verified, parsed into normalized events and appended to the message's event log: `sent`, `delivered`, `delivery_delayed`, `bounced` (with `bounceType`: `hard`, `soft` or `undetermined`), `complained`, `failed`, `rejected`. Duplicates (providers redeliver) are ignored. An event for a message this component did not send, for example from another product on a shared Resend account, is stored as an orphan and otherwise ignored. An event that arrives before the send is recorded (a fast provider can report one before the component stores its provider id) is held the same way and applied once the send is recorded, from the tenant's own route or an account-level one. Orphan events stay until `cleanup` runs with `purge: true`, which removes those older than its cut-off. Use a cut-off of hours or more, not minutes: an early event waits as an orphan until its send is recorded, and a short cut-off could purge it first.

`onEvent` is called through a queue for each event that matched a message (not for orphans; for an early event, once it is applied), so a slow handler never blocks the webhook:

```ts
export const onEvent = internalMutation({
  args: vEventForApp, // { messageId, type, bounceType?, at, tags }
  handler: async (): Promise<null> => null,
});
```

### Suppression

A hard bounce or a complaint adds a suppression for the addresses the message went to. Soft and undetermined bounces do not. A suppressed address is dropped from later sends (listed in the message's `suppressedRecipients`); if every recipient is dropped, or every `to` recipient is (no message goes out without a `To`), the message is `suppressed`. Addresses are lower-cased and trimmed, never plus-stripped.

```ts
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
```

`mail.suppressions.add` adds one by hand.

### Unsubscribe

Send with a `category` and, if you configured `unsubscribe: { url, mailto? }`, the message carries `List-Unsubscribe` (your URL with a signed token `t`, plus a `mailto:` when set) and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`. The token is signed with the `unsubscribeSecret` from your credentials callback, which is asked with `{ provider: null, tenant, purpose: "unsubscribe" }` both when signing and when checking a link, so links survive a provider cutover. The token names the tenant, address and category. The URL and `mailto` are those configured when the message was sent. A bulk send with a category and no `unsubscribe` option is rejected; on the transactional stream the header is simply left off.

```ts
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
```

How `unsubscribeHandler` behaves:

- **POST** is the RFC 8058 one-click path used by mail clients. It records the unsubscribe and answers `200 ok`, or `400` for a bad link. The token is read from the query string or from a form field `t`.
- **GET** never records anything (link scanners fetch GETs). With `redirectTo` it redirects to your page with `t`, `category` and `ok` (`ok=1`, or `ok=0` for a bad link) appended; your page should send `Referrer-Policy: no-referrer`, show a confirm button and POST `t` back to the unsubscribe route. Without `redirectTo` it serves a built-in page with one confirm button that posts the token back.

Read and change a person's choices from your own preferences screen:

```ts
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
```

When a recipient's one-click unsubscribe stores a new opt-out, the component can tell your app, so a preference you keep yourself stays in step. Set `onUnsubscribe` in the `Email` options to an `internalMutation` that takes `vUnsubscribeForApp` (`{ tenant?, address, category, at }`: `address` is normalised as stored, `at` is when the opt-out was stored in epoch milliseconds, and `tenant` is the verified token's tenant, present only when there is one):

```ts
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
```

- **When it is called:** after a POST to `unsubscribeHandler` stores a new opt-out, once per stored opt-out: after a re-subscribe, a later one-click unsubscribe calls it again. It runs later, from a queue, so a slow or failing handler never delays the unsubscribe response and never undoes the stored opt-out.
- **When it is not called:** a repeat POST for an address already opted out of that category, a GET (which records nothing), a bad or forged link, and anything you do through `mail.unsubscribes.set`, in either direction, so there is no echo loop.
- **Tenants:** with tenants, key your own table by (tenant, address) and pass `tenant` to `unsubscribes.set`.
- **Not replayed:** opt-outs stored before you configured `onUnsubscribe` do not call it. To backfill, walk your addresses with `mail.unsubscribes.list` once.
- Inbound `mailto:` unsubscribes arrive as ordinary inbound mail for `onInbound`, and suppressions (bounces and complaints) are reported by `onEvent`; neither calls `onUnsubscribe`.

## Inbound mail

Mail arrives from a provider webhook (Resend receiving, an SES receipt rule) or from `mail.receiveRaw`. Each one gets a stored row. A queued job gets the full message: for Resend it fetches the message from Resend's API as JSON, and for SES (and `receiveRaw`) it parses the raw MIME. It then cleans the HTML, stores bodies and attachments in file storage, resolves the thread, and calls your `onInbound` function with a normalized message. You return `{ handled: boolean, note?: string }`. If the function throws or returns `handled: false`, the message is kept as `unhandled`.

```ts
export const routeInbound = internalMutation({
  args: vInboundForApp,
  handler: async (
    _ctx,
    message,
  ): Promise<{ handled: boolean; note?: string }> => {
    if (message.verdicts.dmarc !== "pass") {
      return { handled: false, note: "DMARC did not pass" };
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
```

What the handler receives (`InboundForApp`): `messageId`, `tenant`, `provider` (`"resend"`, `"ses"` or `"raw"`), `from`, `to`, `cc`, `deliveredTo`, `subject`, `text`, `textFromHtml`, cleaned `html`, `bodyByReference`, `hasRemoteImages`, `attachments` (`id`, `filename`, `contentType`, `size`), `verdicts` (`spf`, `dkim`, `dmarc`), `threadId`, `parent`, `truncated`, `tenantAdopted`, and the stored `headers`. The `note` you return is kept on the inbound row (`appNote` in `listUnhandled`), handled or not.

- **Bodies.** Text plus HTML over 256 KiB are not passed inline (`bodyByReference: true`); read them in an action with `mail.inboundBody(ctx, messageId)`. Attachment bytes: `mail.attachmentUrl(ctx, attachmentId)` returns a URL that serves the file while it is stored. Treat these URLs, and `get`'s body URLs, as secrets: anyone with one can fetch the file until `cleanup` deletes it, so hand them only to authorised users.
- **Text.** `text` is present whenever the message had any body. When the sender sent no text part (absent, empty or only whitespace) but did send HTML (common for automated senders), the component derives `text` from the HTML (read before cleaning, so `<title>`, `<noscript>`, `<template>`, `<svg>`, `hidden` and `display:none` content such as preheaders is left out) and sets `textFromHtml: true` on the `onInbound` message and on the `get` view. Blocks and `<br>` become line breaks, list items get `- `, a link reads `text [url]` (just the text when it equals the URL), entities are decoded, and images, styles, scripts, zero-width padding and tracking pixels are dropped. A real text part is kept verbatim and `textFromHtml` is absent. A message with no readable content in either part has no `text`. Derived text is cut at 1 MiB (and the message marked `truncated`), and the HTML it is read from at 2 MiB.
- **HTML** is cleaned with an allow-list. Remote images are kept but flagged (`hasRemoteImages`, and each one carries `data-remote-image`) so you can block or allow them; block them by default. Inline raster `data:` images (png, jpeg, gif, webp; base64 only) are kept and not flagged, since Resend's Receiving API may inline `cid:` images as data URIs; every other `data:` source is dropped. Bodies and attachments served by these URLs come from the deployment's storage origin with the sender's content type: never open them on a sensitive origin (one that holds your session).
- **Delivered to.** `deliveredTo` lists the addresses the provider delivered the message to (at most 500), lower-cased and de-duplicated, unlike `to` and `cc`, which are the headers the sender wrote. On SES it is the envelope recipients. On Resend it is `received_for` (Resend takes it from the `for` clause of the message's `Received` headers), or `to`, `cc` and `bcc` when Resend sends no `received_for`, keeping only addresses at your `ownDomains`, so it is empty when the mail was delivered to none of them. Route by it to reach Bcc'd and mailing-list mail. It can name Bcc'd addresses: show a tenant only its own addresses from it, never the whole list. It is absent for `receiveRaw`.
- **Parent.** When the message answers one of ours, `parent` has the outbound message id, its `threadId` and its `tags`. `parent` is the nearest of our messages it cites that is in the thread the message is filed under, so `parent.threadId` is always the message's own `threadId`. A message of ours from another thread is never the `parent`, even when the mail cites it. `senderWasRecipient` is `true` only when the inbound `From` was one of that message's recipients; check it before trusting `parent.tags` (ticket ids, say), because anyone can quote our Message-ID.
- **Adopted tenant.** `tenantAdopted: true` (also readable from `get`) means the message arrived with no tenant (an account-level route) and took `tenant` from the outbound message it answers, because its `From` was one of that message's recipients. `From` is not authenticated by itself: check `verdicts` (DMARC) before acting on an adopted tenant. An adopted reply filed in another of that tenant's threads has no `parent`; don't assume one.
- **Message-IDs** are stored in `<…>` form whatever the provider hands over, so replies thread to your outbound mail on every adapter.
- **Verdicts.** SPF, DKIM and DMARC come from the provider where it gives them and those always win: SES always does, and Resend does too, from the `authentication` block of its Receiving API (read when the message is fetched). So `trustedAuthServIds` is not needed for Resend. Its receiving host signs `Authentication-Results` as `receive.forge.rmta.net` (observed 2026-12-03), should you ever want the header instead. Otherwise they are read from an `Authentication-Results` header, but only when `trustedAuthServIds` lists the id of the host that added it. Set that list only for a receiving service that adds its own header and strips forged ones carrying its id; only the topmost header is considered. With no match, no verdicts are recorded.
- **Duplicates.** A second notification for the same provider id does nothing. Inbound mail with the same Message-ID, sender and content as a stored message is a duplicate; a Message-ID reused by a different message is stored separately and flagged.
- **Limits.** Sender-controlled fields are bounded so a row always fits Convex's 1 MiB document limit: subject 2000 bytes, 200 headers (8 KiB per value, 64 KiB in total), 500 addresses per list, 100 attachments, filenames 255 bytes. Anything cut marks the stored message `truncated`, except `deliveredTo`: it is capped at 500 addresses, and addresses over 320 characters are dropped, without setting `truncated`. The flag is `truncated` on the `onInbound` message (present only when `true`) and on the `get` view. A message over 10 MiB fails permanently on SES. On Resend, an attachment over the limit is skipped and the message is marked `truncated`.
- **Failures.** A provider fetch that fails is retried after 30 s, 2 min and 10 min, then the row becomes `failed`. Nothing is dropped silently: failed and unhandled rows stay listable.
- **Fetch rate.** Resend inbound is fetched about once a second by default, so a burst of 60 messages takes about a minute to reach `onInbound`. A Resend fetch costs 1 + one API call per attachment, against a team request limit your sends share. Messages past the budget wait for their slot: deferred, never dropped, and the wait is not a failed attempt. SES (one S3 read per message) and `receiveRaw` are not limited. Set `inboundFetchRate: { resend: { perSecond: 1, burst: 3 } }` in the `Email` options to change it (`burst`, default 1, is how many may start at once), or `{ resend: false }` to turn it off; `ses` takes the same shape. Raising `perSecond` does not free a backlog already reserved at the old rate: mail arriving after the change still waits behind it. The budget is per provider, shared by all tenants.

```ts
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
```

`retryInbound` re-runs a `failed` message from the start, and calls `onInbound` again for an `unhandled` one. For any other state it does nothing and returns `{ acted: false, state }`. The id to pass is the inbound row's `id` from `listUnhandled`.

If you already hold the raw message (for example your own mail router), hand it in; it runs the same pipeline:

```ts
export const receiveFromRouter = internalAction({
  args: { mime: v.bytes() },
  handler: async (ctx, { mime }): Promise<string> =>
    // Call this from your own authenticated route or function, the one that
    // actually receives the raw message. `verdicts` is omitted on purpose: the
    // component then reads a trusted Authentication-Results header, or records
    // no verdict. Pass `verdicts` only if your own router computed them.
    await mail.receiveRaw(ctx, { mime, source: "console-router" }),
});
```

Without `verdicts`, the component reads a trusted Authentication-Results header (see `trustedAuthServIds`) and otherwise records none. Verdicts you pass are recorded with `source` as their origin, never as the provider's, and are authoritative: no header is read, even when you pass `{}`. The `keepRawMime` option applies to `receiveRaw` only: the raw bytes are stored for it and deleted after parsing unless `keepRawMime` is `true`. Provider-delivered mail is never kept raw by the component.

### Purge one inbound message

`mail.purgeInbound` removes one inbound message now, without waiting for `cleanup`. Pass the message id or the inbound row's `id` from `listUnhandled`.

```ts
/**
 * Remove one inbound message now (abuse, a privacy request). Internal: call
 * it from your own functions, after checking who is asking.
 */
export const purgeMessage = internalMutation({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<boolean> =>
    (await mail.purgeInbound(ctx, { id })).purged,
});
```

- **What goes.** The message, its attachments and its stored bodies. Each inbound row for it becomes a tombstone: `handled`, `appNote: "purged"`, keeping only the provider, provider id and the tenant the notification came with, so the same notification delivered again is still a no-op. `cleanup({ purge: true })` deletes tombstones after its cut-off. `mail.get` then returns `null`, and a later reply citing it starts a new thread.
- **What stays.** The provider's own copy is untouched: the SES object in your S3 bucket, or the email Resend stores. A forward of the message, sent or not, keeps its own copy (its subject, its default Reply-To, which is the original's Reply-To, else its From, and its attachment files; once composed, also its body: your note, then the original's From/Date/Subject/To/Cc block and its full body) until `cleanup` removes it.
- **Forwards.** A file a forward shares stays with the forward. A queued forward that has not been composed yet fails permanently.
- **A queued `onInbound` call still runs** with the message's content when you purge from elsewhere, but a `bodyByReference` body and the attachments can no longer be read; `mail.get(messageId)` returns `null` after the purge.
- **Rows without a message** (`failed`, still being fetched, or a duplicate) become tombstones. A duplicate's id never removes the stored message.
- **`{ purged: false }`** means nothing was left to purge in this tenant: an unknown, malformed or already purged id, an outbound message, or another tenant's.
- **You authorize the caller.** The component cannot tell who is asking.

### Forward a message

`mail.forward` sends a received message on to a person. It returns at once with the new message's id; delivery happens in the background, as for `send`. The sample uses the `staff` table and `requireStaff` from [Build a mailbox](#build-a-mailbox).

```ts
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
```

- **The body is inline.** It is your optional `note`, then a `---------- Forwarded message ---------` block (From, Date, Subject, To, Cc), then the original's body. It is composed when the message is delivered and stored, so a retry sends the same body.
- **Attachments are shared, not copied.** The original's attachments go with the forward by default, and use the files already in storage. `attachments: false` leaves them off. A file that would push the message past the provider's size limit (10 MiB on both Resend and SES) is left off and listed in the body under "Not attached (too large):".
- **Defaults.** The subject is "Fwd: " plus the original's, never doubled. Reply-To is the original's Reply-To, else its From; invalid addresses are dropped, and it is unset when none is valid. Every forward carries `Auto-Submitted: auto-forwarded`.
- **Every send rule applies**: test mode, suppression, unsubscribes (`category`), `tenant`, `idempotencyKey` and `stream`.
- **It throws** when the message is not an inbound message of this tenant (a missing message and another tenant's both get "forward: no such message"), has had its body purged by `cleanup`, or is too large for the provider even without its attachments. The size check is a worst-case estimate (it counts HTML escaping at its largest), so a forward within a few percent of the provider's limit can be refused although it would have fit. If `cleanup` purges the original after the forward is queued, the forward fails permanently.
- **`get` returns `forwardOf`** on a forward: the id of the original.
- **You authorize the caller.** The component cannot tell who is asking. The sample takes the id of the caller's own `mailbox` row and nothing else: `rowOfCaller` loads it only when it is in the caller's tenant, the row must be a received message, and the message to forward is the one the row names, never a message id from the client. The recipient is the signed-in member's own address from their `staff` row, and `forward` is given the row's tenant. Never take the recipient from an argument. For forwarding without a person pressing a button, see the [Forward to a person](docs/guides/forward-to-a-person.md) guide.

## Resend set-up

1. Add and verify your sending domain in Resend (the DNS records it shows), and create an API key.
2. Add a webhook pointing at `https://<deployment>.convex.site/email/webhook/resend` (or the per-tenant route). Subscribe to the email events (`email.sent`, `email.delivered`, `email.delivery_delayed`, `email.bounced`, `email.complained`, `email.failed`) and, for inbound, `email.received`. Resend signs with Svix: its signing secret (`whsec_...`) is the `webhookSecret` you return from `credentials`.
3. Mount one account-level Resend route (no `tenantPathPrefix`) per Resend account and leave the default `tenant` unset if the account is shared by tenants: Resend sends every event to every endpoint, so per-tenant routes would store each inbound mail once per route. Inbound replies take their tenant from the message they answer (see Tenants).
4. For inbound, enable receiving on a domain (its MX record) and set `resend: { ownDomains: ["example.com"] }` (entries are trimmed, lower-cased and lose a leading `@`). Resend delivers every domain on the account to every webhook, so the adapter keeps only mail with a recipient whose domain exactly matches one of `ownDomains` (subdomains are not matched; list them). The `Email` constructor throws if `"resend"` is a provider, `onInbound` is set and `ownDomains` is missing or empty, because every Resend inbound message would otherwise be ignored.
5. Return `{ provider: "resend", apiKey, webhookSecret }` from your callback.

Resend dedupes sends through the `Idempotency-Key` header, which the component sets to the message id. Tags starting `cx_` are never sent to Resend.

## Amazon SES set-up

1. **Identity.** Verify the domain (or address) you send from in SES, in the region you will use, and move the account out of the sandbox. While the account is still in the sandbox, SES only delivers to verified identities, and it checks the sender's IAM permission against the **recipient's** identity as well. So add each verified recipient's identity ARN (for example `arn:aws:ses:<region>:<account>:identity/you@example.org`) to the `ses:SendEmail` resources in step 5, or every send to it fails with `AccessDeniedException`. SES's mailbox simulator addresses are exempt.
2. **Configuration sets, one per stream.** Create a configuration set for the transactional stream (and a second one for bulk if you want separate reputation and metrics). Add an event destination to each that publishes to an SNS topic, with the event types `Send`, `Delivery`, `DeliveryDelay`, `Bounce`, `Complaint`, `Reject` and `Rendering Failure`. Return them as `configurationSets: { transactional, bulk? }`; a bulk send uses the transactional set when no bulk one is given.
3. **SNS to the webhook.** Subscribe each topic over HTTPS to `https://<deployment>.convex.site/email/webhook/ses` (or the per-tenant route). The component confirms the subscription itself. It verifies every SNS message signature (the signing certificate is fetched only from an `sns.<region>.amazonaws.com` host) and refuses topics that are not listed: put every topic ARN, including the inbound one, in `trustedTopicArns`. A failed verification is a 401; a certificate that cannot be fetched (network error, timeout, non-2xx) is a 500, so SNS delivers the message again.
4. **Inbound (optional).** Verify the receiving domain's MX record, create an S3 bucket, and add a receipt rule with an S3 action that writes to the bucket and notifies an SNS topic (the notification must carry the bucket and object key, so set the topic on the S3 action). Subscribe the topic to the same webhook. List the bucket in `inboundBuckets`: the adapter will only read buckets named there, and with none listed it refuses all inbound fetches. SES receiving is only available in some regions.
5. **IAM.** The credentials you return need to send and, for inbound, to read the bucket. A starting policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "ses:SendEmail",
      "Resource": [
        "arn:aws:ses:eu-west-1:111122223333:identity/example.com",
        "arn:aws:ses:eu-west-1:111122223333:configuration-set/transactional",
        "arn:aws:ses:eu-west-1:111122223333:configuration-set/bulk"
      ],
      "Condition": {
        "StringLike": { "ses:FromAddress": "*@example.com" }
      }
    },
    {
      "Effect": "Allow",
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::example-inbound-mail/*"
    }
  ]
}
```

The `ses:FromAddress` condition stops the key from being used to send as any other address. Adjust regions, account id, names and the sender pattern; if you use SES tenants, also grant what AWS requires for them. Use a dedicated IAM user with just this policy.

Return `{ provider: "ses", region, accessKeyId, secretAccessKey, sessionToken?, configurationSets, trustedTopicArns, inboundBuckets }` from your callback.

SES chooses the `Message-ID` itself, so the component sends none. It records the id SES puts in the delivered header, `<MessageId@<region>.amazonses.com>` (`<MessageId@email.amazonses.com>` in us-east-1). SES's events carry only the bare `MessageId`, without `@`, which is never allowed to replace it. Replies quote the full form in `In-Reply-To`, so they thread. The tenant, when there is one, is sent as the SES `TenantName`.

## Capabilities

|                                | Resend                                                         | Amazon SES                                                                                       |
| ------------------------------ | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Inbound                        | yes (Receiving API)                                            | yes (receipt rule to S3 + SNS)                                                                   |
| Forward a received message     | yes (inline, attachments shared)                               | yes (inline, attachments shared)                                                                 |
| Provider-side tenants          | no (tenant kept by the component only)                         | yes (`TenantName`)                                                                               |
| Provider-side list management  | no                                                             | available in SES; unused, because the component sends its own `List-Unsubscribe` headers on both |
| Max message / attachment (raw) | 10 MiB / 10 MiB                                                | 10 MiB / 10 MiB                                                                                  |
| Idempotency on send            | yes (`Idempotency-Key`)                                        | no                                                                                               |
| Custom headers per message     | 50 (the component's limit)                                     | 15 (SESv2); more is a permanent error                                                            |
| Events                         | sent, delivered, delivery_delayed, bounced, complained, failed | sent, delivered, delivery_delayed, bounced, complained, rejected, failed                         |
| Webhook verification           | Svix signature, 5 min tolerance                                | SNS signature + trusted topics                                                                   |

A `send` that is over the size limit of the provider in `sendVia` throws at the call. A tenant on Resend is not an error: it is honoured by the component (records, suppression, unsubscribes, credentials) and never sent to Resend, so provider-side isolation of tenants needs SES.

## Moving from Resend to SES

One component instance can hold both providers, so moving keeps every suppression, unsubscribe, thread and live unsubscribe link, and can be rolled back.

1. Keep `providers: ["resend", "ses"]`, set up SES as above, and keep both webhook routes mounted (Resend still reports events for mail it already sent, and inbound keeps arriving there until the MX record moves).
2. Make your `credentials` callback return SES credentials for `provider: "ses"`.
3. Flip `sendVia`:

```ts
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
```

Every message records the provider that sent or received it, and an old message's events are still matched to it. Flip `sendVia` back to roll back. A configuration where `sendVia` is not in `providers` throws on construction.

## Housekeeping

`cleanup({ olderThanMs })` deletes stored bodies, attachment rows and files (a file another message still uses, such as a forward's, stays until the last one goes), and the kept raw MIME of handled inbound mail, for messages older than the cut-off. It keeps message rows and events, so history and threading survive. It never touches `queued` or `sending` messages, or inbound mail that is unhandled or failed. It is global (not per tenant) and bounded per call: when it returns `more: true`, call it again. A duplicate inbound row never purges the message it points at; only the row that stored that message does.

`cleanup({ olderThanMs, purge: true })` does the same and then deletes the rows as well: outbound messages in a final status (`test`, `suppressed`, `sent`, `delivery_delayed`, `delivered`, `bounced`, `complained`, `failed`, `rejected`) not updated since the cut-off, with their events and attachments; handled inbound rows older than the cut-off, with the message each one stored and its raw MIME (a duplicate row deletes only itself); and orphan events older than the cut-off. A message is kept when its status (or its Message-ID) changed after the cut-off; an event that changes neither, such as a second recipient's `delivered`, does not extend its life, and the purge deletes that event with the message. A delivery still delayed after the cut-off counts as final. It never touches `queued` or `sending` messages, inbound mail that is received, fetched, unhandled or failed, suppressions or unsubscribes. It is global and bounded the same way: call it again while it returns `more: true`. Deleting the rows has costs. A reply to a purged message no longer joins its thread: `inReplyTo` with the purged message's Message-ID starts a new thread from that id, and with its component id it throws. An inbound reply to a purged message gets no `parent` and does not adopt its tenant. A `send` with a purged message's `idempotencyKey` sends again. A late event for a purged message is stored as an orphan, which a later purge removes. A provider that redelivers a purged inbound notification has it processed again, because the row that de-duplicated it is gone. A suppression keeps the id of a message that may be gone.

```ts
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
  crons.interval("clean email", { hours: 24 }, internal.email.cleanup);
  return crons;
};
```

where `internal.email.cleanup` is the `internalMutation` in the example app that calls `mail.cleanup(ctx, { olderThanMs: 90 * 24 * 60 * 60 * 1000 })`.

## Verified live, and what is not yet

Checked against the real services on 2026-12-03, on Resend and on SES in eu-north-1 (in the sandbox):

- **Resend** replaces the component's `Message-ID` with its own. The component records the real one from the events, and replies thread.
- **SES** delivers the header `<MessageId@eu-north-1.amazonses.com>`, which the component records, and replies thread.
- **Resend's Receiving API and its `email.received` webhook** match the adapter. The test fixtures are captured real payloads, with personal data replaced.
- **Bounces and complaints** (both providers' simulators) suppress the address, and a late `delivered` event does not undo a complaint.
- **Inbound on SES** works end to end (MX, receipt rule, S3, SNS, the component), with SES's own SPF/DKIM/DMARC verdicts.
- **Switching providers** (`sendVia` from SES back to Resend) keeps suppressions.

Not yet verified live:

- The us-east-1 SES header host (`email.amazonses.com`), which is covered by tests only.
- A send for a tenant on SES (SES `TenantName`).
- A late Resend event arriving after switching to SES.
- How large a message the default runtime can send and receive. The 10 MiB cap is deliberately conservative until then.

<!-- END: Include on https://convex.dev/components -->

## Development

- `bun install`
- `bun run check` runs Biome, `tsc --noEmit` for `src` and `example/convex`, and the vitest suite (`vitest run --typecheck`).
- `bun run build` emits `dist`.
- `bun run build:codegen` regenerates `src/component/_generated` and `example/convex/_generated`, then builds. It needs a Convex deployment (`convex codegen` has none to talk to otherwise), so run it locally against a local deployment after you change a component function. The generated files are committed, and CI relies on them instead of running codegen.
- Tests use `vi.useFakeTimers()`, register the component with `register(t)` from `@sayedhfatimi/convex-email/test`, and drain queued jobs with `await t.finishAllScheduledFunctions(vi.runAllTimers)`.
- TypeScript 7.0.2, Biome for lint and format, bun for everything. npm is used only by the release workflow to publish.
- Releases are cut from `v*` tags. The workflow checks the tag against `package.json`, requires the tagged commit to be on `main`, and runs the checks. It then packs the tested build. A separate job, which installs and runs nothing from the project, stages that tarball on npm through trusted publishing (OIDC, no npm token, bound to the `npm` environment that only `v*` tags may use), with provenance. A staged version goes public only when the maintainer approves it with 2FA (`npm stage approve`). A version with a `-` (for example `0.2.0-rc.1`) is staged under the `next` dist-tag, and a version already on npm is skipped.
- Release checklist: run `bun run build:codegen` before tagging, and commit any change it makes to the `_generated` files (a test fails when a public function is missing from `src/component/_generated/component.ts`).

## License

Apache-2.0
