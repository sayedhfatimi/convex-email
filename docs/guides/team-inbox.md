# Build a team inbox per tenant

Each tenant of your app (a customer organisation) gets its own inbound address, such as `acme@inbox.example.com`. Mail to it lands in that tenant's inbox, the tenant's team reads and answers it in your app, and no tenant ever sees another tenant's mail.

This guide is about where a message's tenant comes from. That depends on how your provider account is set up, and the two set-ups below behave differently: on one shared Resend account, the component does not know the tenant of most inbound mail, and your app has to work it out from the recipient address.

Tickets, statuses and assignees, the trust rules for acting on a message (DMARC, `senderWasRecipient`), and spam are covered in the [support-desk guide](support-desk.md); this guide links to it rather than repeating them. Reply by email is in its [own guide](reply-by-email.md).

The live demo at [demo.convex-email.dev](https://demo.convex-email.dev) shows the receiving side of the component: incoming mail, grouped by thread.

Every code block here is copied from [`example/convex/guides/teamInbox.ts`](../../example/convex/guides/teamInbox.ts), which `bun run check` type-checks against the component's real API.

## Before you start

You need the set-up from these docs: the component installed, `convex/email.ts` with your `mail` client and [`credentials`](../reference/hooks.md#credentials) callback, and a provider receiving mail for your inbox domain (see [What your app writes](../what-your-app-writes.md), [Tenants](../tenants.md), [Inbound mail](../inbound.md), and [Resend set-up](../get-started/resend.md) or [Amazon SES set-up](../get-started/ses.md)).

In the samples, `mail` is the `Email` client from your `convex/email.ts`; `vInboundForApp` and the [`InboundForApp`](../reference/types.md#inboundforapp) type come from `@sayedhfatimi/convex-email`, `v` and `GenericId` from `convex/values`, and `defineTable`, `httpRouter`, `Auth` and `GenericDatabaseReader` from `convex/server`. In your app, put the code in `convex/teamInbox.ts`, add the four tables (the three below and `staff`, under [Auth and tenants](#auth-and-tenants)) to `defineSchema` under their names, and use the builders from `./_generated/server` and `Doc` and `DataModel` from `./_generated/dataModel` (where `GenericId<"inboxMessages">` is `Id<"inboxMessages">`).

## Two set-ups

**(a) One shared Resend account (the common case).** Every tenant's inbox is on the one account. Resend sends every event to every webhook endpoint, so you mount one account-level route ([`mail.webhookHandler("resend")`](../reference/http-handlers.md#webhookhandler), no `tenantPathPrefix`) and leave the default `tenant` unset in the `Email` options (see [Tenants](../tenants.md) and step 3 of [Resend set-up](../get-started/resend.md)). If you set one anyway, the component gives every message on that route the default tenant, and `fileTeamMail` treats the default like no tenant and routes by recipient, so the default tenant never collects the other tenants' mail; replies then adopt no tenant and get no `parent`, so threads can split. Then:

- Inbound mail arrives with no tenant. The one exception is a reply to a message you sent with a `tenant`, from one of that message's recipients: it takes that message's tenant, and [`onInbound`](../reference/hooks.md#oninbound) gets `tenantAdopted: true`.
- Your `onInbound` mutation maps the recipient address to a tenant in your own `tenantInboxes` table, and stores the tenant on your own rows. The component's message keeps its own tenant (none, or the adopted one), which is not necessarily the tenant your app filed it for.
- So every read of the component's message (`get`, [`inboundBody`](../reference/inbound.md#inboundbody), [`attachmentUrl`](../reference/sending.md#attachmenturl)) is authorised through your own row, never through the `tenant` that `get` returns.
- Your `credentials` callback returns the shared account's credentials whatever the tenant, including `tenant: null` (the account-level route's webhook verification and inbound fetch), as the `credentials` in [What your app writes](../what-your-app-writes.md) does.

**(b) Per-tenant provider accounts, or per-tenant SES SNS subscriptions.** Each tenant's webhooks arrive on their own route, mounted with `tenantPathPrefix`, and your `credentials` callback returns each tenant's own secrets (the callback receives `tenant`). The component verifies each request with the tenant's credentials and stores its inbound mail and events in that tenant, so the component's tenant is authoritative.

The `onInbound` mutation below serves both, and both can run in one deployment: an account-level route for the tenants on the shared account, and tenant routes for the tenants with their own. Mixing them has one catch: a message that names a shared-account inbox and a set-up (b) tenant's address reaches both accounts, and that tenant can get it twice, once from each route. On the shared account that needs Resend's header fallback (no `received_for`) and the set-up (b) tenant's domain in `ownDomains`. If that matters, mark the set-up (b) tenants in your own table and skip them in `fileTeamMail` when `routeTenant` is undefined.

## Choosing the addresses

On Resend, the adapter keeps only inbound mail with a recipient whose domain exactly matches one of `resend.ownDomains`, and subdomains are not matched. `ownDomains` is an `Email` option, so it changes with a deploy.

- **`<tenant>@inbox.example.com`**: one receiving domain for every tenant, so one `ownDomains` entry, one MX record, and one sending domain to verify. The samples use this.
- **`support@<tenant>.example.com`**: a domain per tenant. Each one must be a receiving domain in Resend and listed in `ownDomains`, so every new tenant needs a config change.

Replies go out from the inbox address, so its domain must also be verified for sending.

Never give an address to another tenant, even after the first one leaves: people keep writing to an address, and answering old threads, for years. When a tenant leaves, keep its `tenantInboxes` rows, so `addInbox` goes on refusing the addresses, and decide in your own code what happens to mail for a tenant that has left.

## The tables

Three tables of your own: which tenant owns each address, each tenant's copy of each message, and mail delivered to no inbox.

```ts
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
```

`inboxMessages` is the only way to a message in this app. A row's `tenant` is the tenant it was filed for, and every public function checks it before it reads or sends anything about the message. The indexes start with the tenant, so a list reads one tenant's rows and nothing else.

`threadId` is kept per tenant: a thread id is a Message-ID, and two tenants can hold the same one.

## Inbox addresses

```ts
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
```

Add inbox rows from your own admin code. `addInbox` refuses an address that any tenant already holds, so the table keeps one row per address. Addresses are stored lower-cased.

## Filing incoming mail

Set this mutation as `onInbound` in your `Email` options (`onInbound: internal.teamInbox.fileTeamMail` when the file is `convex/teamInbox.ts`).

```ts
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
```

What it does with each message:

- **Through a tenant route (set-up b):** `m.tenant` is the route's tenant (give no set-up (b) tenant the default tenant's id, or its mail is routed like account-level mail). It is filed for that tenant only, once for each delivery: at the first of the tenant's inboxes the mail was delivered to, or at the tenant's first inbox when it reached none of them.
- **Through the account-level route (set-up a):** `m.tenant` is unset, or adopted, or the default `tenant` of your `Email` options if you set one. It is filed once for each tenant whose inbox the mail was delivered to in that delivery.
- **Delivered to no inbox:** it is stored as unrouted, for your operators, and handled (see [Unknown recipients](#unknown-recipients-handled-or-unhandled)).

`verified` records whether DMARC passed, on a mail whose headers are well formed ([`malformedHeaders`](../inbound.md)). Show unverified mail marked as such, and never take an address, an id or an instruction from it; the support-desk guide's [Who may open or change a ticket](support-desk.md#who-may-open-or-change-a-ticket) explains the rules, and what to do before a message changes any state.

### Which address decides the tenant

`fileTeamMail` routes by `m.deliveredTo`: the addresses the provider delivered the message to, lower-cased. On SES these are the envelope recipients. On Resend they are `received_for`, which Resend takes from the `for` clause of the message's `Received` headers, or the `To`, `Cc` and `Bcc` headers when Resend sends no `received_for`. On Resend the list keeps only addresses at your `ownDomains`, so on a shared account it does not name another product's addresses. Mail stored before that filter, and run through `onInbound` again, gets `deliveredTo` from what was stored then: on Resend, its unfiltered `to`, `cc` and `bcc`, other domains included.

So mail reaches the inbox it was delivered to even when its headers name none of your inboxes: a Bcc, a mailing list, a forwarder. In set-up (b) it is filed at the inbox it reached, not at the tenant's first inbox.

A message handed in with [`receiveRaw`](../reference/inbound.md#receiveraw) has no `deliveredTo`: your own code received it and knows its envelope. Only then does `fileTeamMail` fall back to `m.to` and `m.cc`, the `To` and `Cc` headers as the sender wrote them, so a raw message that Bcc'd your inbox names none of your inboxes and is unrouted. An empty `deliveredTo` is different: the mail was delivered to none of your inboxes' domains. `fileTeamMail` does not fall back to the headers for it, because a header can name an address the mail was never delivered to; on the account-level route it is unrouted.

Routing by `deliveredTo` is safe for tenants: a tenant gets a message only when it was delivered to one of the tenant's addresses (or, on Resend without `received_for`, named one in its headers), and everything in the message came from its sender, who could have mailed the tenant directly. No one else's mail is moved into a tenant's inbox. Routing a raw hand-in by its headers is safe in the same way: its sender named the tenant's address.

`deliveredTo` can name Bcc'd addresses. Each tenant's row stores only the one inbox of its own that the mail reached, never the list: copying `deliveredTo` into a row would show a tenant who else got the message by Bcc. Only your operators' `unroutedMail` keeps the list, and only for mail no tenant gets.

A message can reach the inboxes of several tenants, for example a customer who writes to two of your tenants at once. It is filed once for each of them, at the first of each tenant's inboxes it was delivered to. Each of those tenants was a recipient the sender chose, so each gets only what was sent to it. Holding the message for a person instead would make them decide what the delivery already says. The rows all point at the same component message, which is handled once.

The sender's server may also deliver one mail to each address by itself. Then each delivery is a component message of its own, and its `deliveredTo` lists only the addresses the mail is new to. Each is routed by the rules above, on its own, so a tenant can have more than one row for one mail, all in one thread: one for each delivery that reaches another of its inboxes and, through a tenant route, one at its first inbox for each delivery to an address that is in none. One delivery to two inboxes of a tenant is still one row, at the first of them.

The component keeps at most 500 addresses in each of `to`, `cc` and `deliveredTo` (see [Inbound mail](../inbound.md)), so the lookups are bounded. A message that was delivered to more, or to an address over 320 characters, has `deliveredToCut: true`: return `handled: false` for it after filing if a person should look at it. If an address is in `tenantInboxes` twice, `unique()` throws and the message is left unhandled, filed for neither tenant, until you fix the table.

### What `tenantAdopted` means here

On the account-level route, a reply to a message you sent with a `tenant` takes that tenant when its `From` was one of the message's recipients, and arrives with `tenantAdopted: true` (see [Tenants](../tenants.md)). It says which tenant's message the reply answers, not whom the sender wrote to: a customer can answer one tenant's mail and address it to another tenant's inbox. So `fileTeamMail` does not route by an adopted tenant; it routes by the inboxes the reply was delivered to, as for any other mail.

The adopted tenant still matters in two places:

- **The component's message** is stored in the adopted tenant, so `get` returns that tenant, and `send` accepts the message's component id in `inReplyTo` only for that tenant (see [Replying](#replying)).
- **`parent`** is the adopted tenant's outbound message, with the `tags` you sent it with. `threadFor` looks it up only among the rows of the tenant it is filing for, so a parent from another tenant finds nothing. Do not copy `parent` or its `tags` into another tenant's row. An adopted reply filed in another of that tenant's threads has no `parent`; don't assume one.

A stranger who quotes your Message-ID gets neither a tenant nor a `parent`, and is routed by the inboxes their mail was delivered to, like anyone else.

### Threads

Threading follows the `In-Reply-To` and `References` headers the sender wrote, so anyone who quotes a thread's Message-ID joins it. Here that only ever joins one tenant's thread: the thread view reads that tenant's rows, keyed by tenant and thread id.

`threadFor` keeps a conversation together. When a message answers one of the tenant's own replies (its `parent` has a row in that tenant), it joins that reply's thread; otherwise it takes the component's `threadId`. This matters in set-up (a): the customer's first message has no tenant and your reply is stored in the tenant, so when the first message was itself part of an earlier chain, the component can give the customer's answer a different `threadId` from the first message's.

## Unknown recipients: handled or unhandled

Mail delivered to no inbox is stored in `unroutedMail` and returned as `handled: true`. That is a choice, with a cost either way:

- **Handled (this guide).** The component's copy is handled, so the retention [`cleanup`](../reference/housekeeping.md#cleanup) deletes its body and attachments after the cut-off, and with `purge: true` the message itself (see [Housekeeping](../housekeeping.md)). Nobody is asked to look at it. Your `unroutedMail` row keeps the sender, the recipients and the subject, so an operator can find a misaddressed message, add the missing inbox for future mail, or tell the sender.
- **Unhandled.** Returning `handled: false` instead keeps it in [`listUnhandled`](../reference/inbound.md#listunhandled) for a person, and [`retryInbound`](../reference/inbound.md#retryinbound) runs `onInbound` again once you have added the inbox. But `cleanup` never purges unhandled mail, so every misaddressed and spam message keeps its body and attachments until someone acts on it.

The support-desk guide explains the same trade-off in [Spam and held mail: handled or unhandled](support-desk.md#spam-and-held-mail-handled-or-unhandled).

In set-up (a), keep `listUnhandled` and `retryInbound` for your own operators, never on a tenant's screen. They list by the component's tenant, which is not the app's: mail with no tenant is listed with no tenant, and a held reply under its adopted tenant, whichever tenant it names. In set-up (b) the component's tenant is the tenant, and the support-desk guide's held-mail screen works per tenant.

## Auth and tenants

The component's `get`, `inboundBody` and `attachmentUrl` take bare ids, and the component has no notion of users. Your public functions decide who may see what. A `staff` table of your own and two helpers stand in for your own rules:

```ts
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
```

Every public query and mutation below calls `requireStaff`. Being signed in is not enough, and neither is a `tenant` claim on the identity: the caller needs a row in your `staff` table, and their tenant comes from that row, never from an argument. The lists read only the caller's tenant, from an index that starts with it. Everything else takes a row id and loads it with `rowOfCaller`, which compares the row's tenant with the caller's, and reaches the component's message only through that row's `messageId`.

Never authorise a read with the `tenant` that `get` returns. In set-up (a) it is unset for most mail, and for an adopted reply it is the adopted tenant, which may not be the tenant the row was filed for. A function that passed a client's component message id straight to `get` or `attachmentUrl` would let any member read any tenant's message; one that takes a row id and checks the row's tenant does not.

If a person can work for several tenants, one `staff` row per person no longer fits. Keep a row per membership, store the tenant they are working in on your own record of them when they switch (after checking the membership), and read it from there, not from an argument a client can change.

## The team's screens

The inbox, one thread, the body of a message and its attachments:

```ts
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
```

The rows hold `text` for the list and the thread view. A message whose text and HTML together are over 256 KiB arrives with `bodyByReference: true` and no `text`, and HTML-only mail has `text` derived from its HTML (`textFromHtml`).

`messageBody` returns the URLs that `get` gives for the stored text and cleaned HTML, so a query can check the row first. To read the body with `inboundBody` instead, which needs an action, have the action run an internal query that does the same check through `rowOfCaller` before it calls `inboundBody`.

Either URL is `null` when there is no such body, or after `cleanup` removed it. Body and attachment URLs are on the deployment's storage origin, attachments with the sender's content type: link to them, or show the HTML in a sandboxed frame with remote images blocked (they are flagged with `data-remote-image`), and never open them on an origin that holds your session.

Return only what a screen needs. `get` returns the whole stored message, including the component's tenant, which for an adopted reply may be another tenant's.

## Replying

```ts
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
```

- **From** is the inbox the message came to, so the customer's answer comes back to the same tenant.
- **To** is the sender's `Reply-To` and `From` when the row is `verified`, and its `From` only when it isn't, as in the support-desk guide's [Replying in the thread](support-desk.md#replying-in-the-thread).
- **`inReplyTo`** sets `In-Reply-To` and `References`. `send` takes a component message id or an RFC Message-ID. Given a component id, it checks that the message is in the send's tenant and throws "inReplyTo: no such message" otherwise, as it does for an id with no message. In set-up (a) the original usually has no tenant, so the reply cites its Message-ID: `send` looks it up in the row's tenant, finds nothing, and sets `In-Reply-To` and `References` to that Message-ID, unless it has characters that no header may have (see [Sending](../reference/sending.md)). When the original is in the row's tenant (set-up b, or an adopted reply filed for its own tenant), the component id is used and `References` is built from the original's own.
- **A malformed Message-ID** (not `<left@right>`) makes `send` throw, so `citable` leaves it out. The reply then starts a new thread in the customer's mail client; in your app it stays in the row's thread.
- **`tenant`** is the row's. The component keeps suppressions and unsubscribes per tenant, and passes the tenant to your `credentials` callback. In set-up (a) the reply is stored in the tenant, so the customer's answer to it adopts the tenant, and its `parent` is the reply, which `threadFor` maps back to the app's thread. Delivery events from the account-level route find messages of every tenant.

The reply only queues the message: `send` returns its id at once, and delivery happens in the background. While the component is in test mode, only allowlisted addresses really receive it.

## Your operators

```ts
/** Unrouted mail, newest first. Internal: check the caller is an operator. */
export const unrouted = internalQuery({
  args: {},
  handler: async (ctx) =>
    await ctx.db.query("unroutedMail").order("desc").take(50),
});
```

`unrouted` is internal: call it from your own operator screen, after checking that the caller is one of your operators, not a tenant member. Unrouted mail may be meant for any tenant, or none.

## Set-up (b): tenant routes and credentials

Add these routes to the router in your `convex/http.ts`, next to the account-level ones:

```ts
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
```

Exactly one path segment after the prefix is the tenant, matching `[A-Za-z0-9._~-]{1,128}`, so tenant ids must fit that; anything else is a 400. Point each tenant's own Resend webhook, or its SES SNS subscription, at its own URL, and never the shared account's: Resend would send the shared account's every event to it.

The component verifies each request with that tenant's credentials, so your `credentials` callback must return the tenant's own secrets for its `tenant`, and, if you also have a shared account, that account's for `tenant: null` and for the tenants on it. The `tenantCredentials` in [Credentials and the security model](../security.md) shows a per-tenant lookup; throw for a tenant you do not know, and the webhook gets a 500 and is not stored.

On Resend, the adapter's `ownDomains` filter applies on every route, so list the receiving domains of the tenants' own accounts too.

Replies go out through `sendVia`, the same provider for every tenant, with the credentials your callback returns for the row's tenant.

## Retention

`cleanup` deletes the component's stored bodies and attachment files after its cut-off, and with `purge: true` handled messages too (see [Housekeeping](../housekeeping.md)). Your rows, and the text you stored on them, stay.

- A message over 256 KiB has no text on its row, so its body is gone once `cleanup` reaches it.
- `reply` reads the original with `get`. After `purge` deletes it, `reply` throws "the message is gone". Keep the purge cut-off longer than your teams take to answer.
- A customer's answer to a purged reply gets no `parent`, and in set-up (a) no tenant. It is still routed by the inbox it was delivered to, but `threadFor` cannot find the reply, so it may start a new thread.
