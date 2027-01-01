# Build a support desk

Mail to `support@example.com` becomes a ticket. Follow-ups join it, agents answer from your app, and the customer's answer comes back into the same ticket.

This guide goes further than [Build a mailbox](../mailbox.md): a ticket per thread, with its own status and assignee, replies in the thread, large bodies and attachments, and spam and forged mail handled before anything acts on a message.

The live demo at [demo.convex-email.dev](https://demo.convex-email.dev) shows the same idea: incoming mail as tickets, grouped by thread.

Every code block here is copied from [`example/convex/guides/supportDesk.ts`](../../example/convex/guides/supportDesk.ts), which `bun run check` type-checks against the component's real API.

## Before you start

You need the set-up from these docs: the component installed, `convex/email.ts` with your `mail` client and [`credentials`](../reference/hooks.md#credentials) callback, and a provider receiving mail for your domain (see [What your app writes](../what-your-app-writes.md), [Inbound mail](../inbound.md), and [Resend set-up](../get-started/resend.md) or [Amazon SES set-up](../get-started/ses.md)).

In the samples, `mail` is the `Email` client from your `convex/email.ts`; `vInboundForApp` and the [`InboundForApp`](../reference/types.md#inboundforapp) and [`InboundId`](../reference/types.md#inboundid) types come from `@sayedhfatimi/convex-email`, `v` and `GenericId` from `convex/values`, and `defineTable`, `Auth`, `GenericDatabaseReader`, `GenericQueryCtx` and `GenericMutationCtx` from `convex/server`. In your app, put the code in `convex/supportDesk.ts`, add the six tables (the five below and `staff`, under [Auth and tenants](#auth-and-tenants)) to `defineSchema` under their names, and use the builders from `./_generated/server`, `internal` from `./_generated/api`, and `Doc` and `DataModel` from `./_generated/dataModel` (where `GenericDatabaseReader<DataModel>` is `DatabaseReader`, `GenericQueryCtx<DataModel>` and `GenericMutationCtx<DataModel>` are `QueryCtx` and `MutationCtx` from `./_generated/server`, and `GenericId<"supportTickets">` is `Id<"supportTickets">`).

## How it fits together

- The component receives each message, parses and cleans it, resolves its thread, and calls your [`onInbound`](../reference/hooks.md#oninbound) mutation with a `threadId`.
- Your `onInbound` mutation finds the ticket for that `threadId` (within the tenant) or opens one, and files the message on it.
- An agent answers with [`mail.send({ inReplyTo })`](../reference/sending.md#send), which puts the reply in the same thread.
- When the customer answers, the answer arrives with the same `threadId`, and with a `parent` naming your reply, so it lands on the same ticket.

Two kinds of state stay apart. A ticket's `open`, `pending` or `closed` status, and its assignee, are fields in your table. The component's `handled` and `unhandled` only say whether your `onInbound` mutation has processed a message: a handled message can belong to an open ticket, and closing a ticket changes nothing in the component.

## The tables

Five tables of your own: tickets, the messages on them, a spam folder, mail held for a person, and a person's decisions on held mail.

```ts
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
```

A ticket is keyed by `tenant` and `threadId`: the component threads within a tenant, and a thread id is a Message-ID, so two tenants can hold the same one.

`latestFromCustomer` is the component message id of the message that opened the ticket, or of the customer's latest verified message after it. Replies answer it, so a reply never goes to someone who only joined the thread.

## Filing incoming mail

Set this mutation as `onInbound` in your `Email` options (`onInbound: internal.supportDesk.fileSupportMail` when the file is `convex/supportDesk.ts`).

```ts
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
```

What it does with each message:

- **DMARC failed:** forged. It goes in the spam folder and is handled.
- **New thread, DMARC passed** (and no `malformedHeaders`): it opens a ticket.
- **New thread, no DMARC pass** (any other verdict, such as `none` or `temperror`, or no verdict at all): it is held for a person, unhandled, with a `supportHeld` row in its tenant. Each run deletes the message's `supportHeld` row first, so the row goes once the message is handled.
- **Follow-up on an existing ticket:** it is filed on the ticket. It reopens the ticket only when it is verified; otherwise it is filed as unverified and the ticket is left as it was.
- **A mail that is already on the ticket:** nothing changes. A customer's server may deliver one mail to two of your addresses by itself (`support@` and `sales@`, say), and each delivery is a message of its own in the same thread, with the others in its `copies`. Without this check the mail is on the ticket twice, and the second could reopen a ticket an agent has just closed. The check finds the message itself too, which a retry can hand over again. A copy on another ticket doesn't count: it can be another customer's (see [Auth and tenants](#auth-and-tenants)).

`text` is stored with the message so your ticket view can show it without an action. A message whose text and HTML together are over 256 KiB arrives with `bodyByReference: true` and no `text`; read it with `messageBody` below. HTML-only mail has `text` derived from its HTML (`textFromHtml`).

## Who may open or change a ticket

Threading follows the `In-Reply-To` and `References` headers the sender wrote, so anyone who quotes a thread's Message-ID joins it. The trust rule decides what a message is allowed to do:

- **A new ticket** needs `verdicts.dmarc === "pass"`: the sender's domain vouches for the `From` address. A customer's first email answers none of your mail, so it has no `parent`, and DMARC is the only check there is.
- **`malformedHeaders` counts as no pass,** here and below: the server that checked DMARC may have read another `From` than you (see [Inbound mail](../inbound.md)).
- **A reply to your mail** (it has a `parent`) changes a ticket only with a DMARC pass and `parent.senderWasRecipient`: the sender was a recipient of our reply on this ticket. Without `senderWasRecipient`, anyone who saw your reply's Message-ID could reopen the ticket.
- **The `parent` is always on this ticket.** The component sets `parent` only from the thread the message is filed under: the nearest of your outbound messages it cites that is in that thread. Your reply on another ticket, cited in `References`, is never the `parent`, so a customer of another ticket can't borrow it. `parent.threadId` is always the message's own `threadId`; `fileSupportMail` compares it with the ticket's anyway, as belt and braces.
- **A follow-up that answers none of your mail** (the customer writing again in their own thread) changes a ticket only with a DMARC pass and the same address that opened the ticket.

An unverified message is still filed, with `verified: false`, so an agent can read it. Show it marked as unverified, and never take an address, a ticket id or an instruction from it.

A domain without a DMARC record never gets a pass. Mail from it is held before it opens a ticket, and its later replies are filed unverified and do not reopen the ticket: show unverified messages on pending tickets too, or an agent can miss an answer, and reopen the ticket by hand with `setStatus`.

`parent.tags` are the tags you set when you sent the original. This guide finds tickets by `threadId` and does not need them; if you read them, read them only when `senderWasRecipient` is true.

## Spam and held mail: handled or unhandled

Returning `handled: false`, or throwing, keeps the component's copy `unhandled`. It shows in [`listUnhandled`](../reference/inbound.md#listunhandled), [`retryInbound`](../reference/inbound.md#retryinbound) runs it through `onInbound` again, and [`cleanup`](../reference/housekeeping.md#cleanup) never purges it: its body, attachments and row stay until someone acts. Your agents find it through the `supportHeld` row `fileSupportMail` writes, never through `listUnhandled`, which lists by the component's tenant. Mail that throws, or whose provider fetch failed, has no `supportHeld` row: leave it to your own operators, with the internal `unhandled` and `retry` from [Inbound mail](../inbound.md).

So use `handled: false` only for mail a person must look at. Here that is a new sender without a DMARC pass, which may well be a real customer.

For mail you just want gone, store it in your own table as spam and return `handled: true`, as `fileSupportMail` does for a DMARC fail. The component's copy is then handled, and the retention `cleanup` deletes its body and attachments, and with `purge: true` the message itself (see [Housekeeping](../housekeeping.md)). Your spam row keeps the sender and subject, so a false positive can still be found.

The [`fileInbound` sample](../mailbox.md) in Build a mailbox returns `handled: false` on a DMARC fail. That keeps every forged message until a person deals with it; this guide drops forged mail instead. Choose that way if a person must see every forged message, for example because forwarding and mailing lists can break DMARC for real customers.

## Auth and tenants

The component's `get`, [`inboundBody`](../reference/inbound.md#inboundbody), [`attachmentUrl`](../reference/sending.md#attachmenturl) and `listUnhandled` take bare ids or a tenant you pass, and the component has no notion of users. Your public functions decide who may see what. A `staff` table of your own and these helpers stand in for your own rules:

```ts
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
```

Every public query, mutation and action below calls `requireStaff`. Being signed in is not enough: your customers can sign in too, so the caller needs a row in your `staff` table, and the tenant they work for comes from that row, never from an argument. The lists read that tenant. A function that loads a ticket then calls `requireTenant` with the ticket's own tenant, and one that reads a body or an attachment checks the tenant of the ticket the message is filed on, or of its `supportHeld` row (through `messageOfCaller`). The held-mail functions load a `supportHeld` row with `heldOfCaller`, which checks its tenant the same way.

No tenant means the `tenant` in your `Email` options, on both sides: the component stores that default on every message that has no tenant of its own, and `listUnhandled` reads it when given none. So `requireStaff` fills the default in for a staff row with no tenant, and `requireTenant` does the same for a ticket's or a message's tenant before it compares them. Without that, a staff member with no tenant would see the tickets on a list but fail the check on each one. A single-tenant app with no default has no tenant anywhere, and the check passes.

The tenant here is the one the component stored. With per-tenant webhook routes, or SES, that is the route's tenant. On one shared Resend account mounted with one account-level route, inbound mail arrives with no tenant (see [Tenants](../tenants.md)); an app that serves several customers from such an account works out the tenant from the recipient address in its own code instead. The component then takes a mail to two of those customers for one mail, and each one's message names the other's in `copies`. `alreadyFiled` looks at the customer's own ticket only, so each of them gets the mail.

## The agent's screens

A list of tickets by status, one ticket with its messages, and the two fields the app owns, assignee and status:

```ts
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
```

`assign` takes the ticket for the signed-in agent, and any agent of the tenant can take or give back any of its tickets. To assign a ticket to someone else, check in your `staff` table that they work for the same tenant first.

## Replying in the thread

```ts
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
```

`inReplyTo` takes the component message id of the customer's message. The component sets `In-Reply-To` and `References` from it and puts the reply in the same thread. Without it, the reply would start a new thread, and the customer's answer would open a new ticket.

Where the reply goes depends on whether the customer's message passed DMARC. If it did, the reply goes to its `Reply-To` and its `From` (once, when they are the same), so the customer can answer from either. If it did not (a held message a person admitted), the reply goes to its `From` only, because its `Reply-To` is whatever an unauthenticated sender wrote.

When the customer answers, the answer carries the same `threadId`, and its `parent` is your reply. `senderWasRecipient` is `true` only when they answer from an address the reply was sent to; an answer from any other address (a colleague, a second mailbox) is filed unverified and leaves the ticket as it was. A verified answer, with a DMARC pass, is filed on the ticket and sets it back to `open`.

The reply only queues the message: `send` returns its id at once, and delivery happens in the background. While the component is in test mode, only allowlisted addresses really receive it.

## Large bodies and attachments

```ts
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
```

Both take a component message id and authorise it with `messageOfCaller`: a message filed on a ticket goes through your own `supportMessages` row, its ticket and the ticket's tenant; any other message must have a `supportHeld` row in the tenant, the row `review` checks. So an agent reads only mail on a ticket of their tenant or held for their review, not any message of the tenant by guessing an id. Spam-folder rows keep the sender and subject only, so their bodies are not readable from the app.

`messageBody` returns the URLs that `get` gives for the stored text and cleaned HTML, so a query can check the ticket first. Use it for a message stored with `bodyByReference: true`, or to show the HTML. Either URL is `null` when there is no such body, or after `cleanup` removed it. To read the body with `inboundBody` instead, which needs an action, have the action run an internal query that does the same check through `messageOfCaller` before it calls `inboundBody`. The HTML is cleaned with an allow-list, but remote images are kept and flagged (`data-remote-image`): block them by default.

`attachmentUrl` returns a URL that serves the file while it is stored, from the deployment's storage origin with the sender's content type, and the body URLs are the same kind. Treat them as secrets: anyone with one can fetch the file until `cleanup` deletes it, so hand them only to authorised users. Link to them, or show the HTML in a sandboxed frame; never open them on an origin that holds your session.

## Reviewing held mail and spam

A review screen for held mail: an agent decides whether a held message opens a ticket or is spam, then runs it through `onInbound` again.

```ts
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
```

The flow for one held message:

1. `heldMail` lists the tenant's `supportHeld` rows, oldest first, up to `QUEUE`. An agent can open a held message's body and attachments with `messageBody` and `attachmentLink` to judge it.
2. `review` takes the `supportHeld` row's id and records the decision, keyed by the component message id the row names.
3. `processAgain` takes the same row id. `retryInbound` needs the component's inbound id, which `onInbound` does not get, so it pages through the unhandled mail of the row's tenant in `listUnhandled`, 100 rows at a time with the [`after`](../reference/inbound.md#listunhandled) cursor, until it finds the message (and throws `no longer held` if it is not there), then calls `retryInbound`, which calls `fileSupportMail` again. That deletes the decision and the `supportHeld` row, and either opens a ticket (or, if one was opened for the thread in the meantime, files the message on it) or files the message as spam. Either way the message is then handled, and the retention `cleanup` can remove it.

Admitting a message does not authenticate its sender. The ticket opens, but the message is filed with `verified: false`, and `reply` answers its `From` only, never its `Reply-To`. Its `From` may still be forged: the real owner of that address gets the answer, not the forger, but an agent should confirm who they are talking to before sharing anything about an account.

`review` and `processAgain` only act on a `supportHeld` row of the caller's tenant, so an agent can't act on another tenant's mail by guessing an id. A `failed` row (the provider fetch gave up) has no message and no `supportHeld` row, so it is for your operators, not this screen.

## Retention

`cleanup` deletes the component's stored bodies and attachment files after its cut-off, and with `purge: true` handled messages too (see [Housekeeping](../housekeeping.md)). Your tickets and the text you stored stay, because they are in your tables.

- A message over 256 KiB has no text in your table, so its body is gone once `cleanup` reaches it. Store what you need to keep.
- `reply` answers `latestFromCustomer` through [`mail.get`](../reference/sending.md#get). After `purge` deletes that message, `reply` throws "the customer's message is gone". Keep the purge cut-off longer than a ticket stays open.
- A customer's answer to a purged message of yours gets no `parent` and may not join its thread (see Housekeeping), so it can open a new ticket instead of reopening the old one.
