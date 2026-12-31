# Forward to a person

Mail arrives at an address your app owns, and a person needs to see it: `billing@` goes to whoever does billing this month, or someone presses a button on a message to get a copy in their own mailbox.

This guide is about doing that safely. The component forwards a message: it composes the body, shares the attachments, and sends it with every send rule applied. It does not know who may receive what. Your app owns that: a table of reserved addresses and the people they go to, and the check of who may press the button.

Every code block here is copied from [`example/convex/guides/forwardToPerson.ts`](../../example/convex/guides/forwardToPerson.ts), which `bun run check` type-checks against the component's real API.

## Before you start

You need the set-up from these docs: the component installed, `convex/email.ts` with your `mail` client and [`credentials`](../reference/hooks.md#credentials) callback, and a provider receiving mail for your domain (see [Inbound mail](../inbound.md), [Forward a message](../inbound.md#forward-a-message), and [Resend set-up](../get-started/resend.md) or [Amazon SES set-up](../get-started/ses.md)). Forwards go out from a domain you send from.

In the samples, `mail` is the `Email` client from your `convex/email.ts`; `vInboundForApp` and the [`InboundForApp`](../reference/types.md#inboundforapp) type come from `@sayedhfatimi/convex-email`, `v` from `convex/values`, and `defineTable`, `Auth` and `GenericDatabaseReader` from `convex/server`. In your app, put the code in `convex/forwardToPerson.ts`, add the tables to `defineSchema` under their names, and use the builders from `./_generated/server` and `Doc` and `DataModel` from `./_generated/dataModel`.

## How it fits together

- Mail to a reserved address reaches your [`onInbound`](../reference/hooks.md#oninbound) mutation. It looks the address up in your own table, finds the person it belongs to, and calls [`mail.forward`](../reference/sending.md#forward) with that person's address.
- A person can also press a button on a message. Your mutation takes only the message id, finds the person from `ctx.auth`, and forwards to that person's own address.
- The component composes the forward at delivery: your optional note, a `---------- Forwarded message ---------` block, then the original body, with the original's attachments shared from storage, never copied. It sets `Auto-Submitted: auto-forwarded` and a default Reply-To of the original's Reply-To, else its From, so the person's reply goes to the customer.

Nothing in the mail decides who receives it. The recipient comes from your table or from the signed-in person.

## The tables

Two tables of your own. `people` stands in for the users table your app already has.

```ts
/** Stands in for your own users table. */
export const people = defineTable({
  tenant: v.optional(v.string()), // your `Email` options' `tenant`, if you set one
  tokenIdentifier: v.string(), // from `ctx.auth.getUserIdentity()`
  email: v.string(), // where forwards go: a bare address your app has verified
  name: v.string(),
}).index("by_token", ["tokenIdentifier"]);

/** Which person receives mail sent to a reserved address. */
export const forwardRoutes = defineTable({
  tenant: v.optional(v.string()), // the same tenant as the person's
  address: v.string(), // the reserved address, lower-case
  personId: v.id("people"),
}).index("by_address", ["tenant", "address"]);
```

A route belongs to a tenant, and so does a person. A single-tenant app without tenants leaves both unset, and the tenant comparisons below are then equal; if your `Email` options set `tenant`, store it on routes and people too, because that is the tenant the mail arrives in.

## Forward to me

The button is a public mutation, so it works out who is asking and checks the message is theirs to forward: it is in the person's tenant, and one of the addresses it was sent to is routed to them.

```ts
/** The signed-in user, from your own users table. */
async function requireUser(ctx: {
  auth: Auth;
  db: GenericDatabaseReader<DataModel>;
}): Promise<Doc<"people">> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new Error("not signed in");
  const user = await ctx.db
    .query("people")
    .withIndex("by_token", (q) =>
      q.eq("tokenIdentifier", identity.tokenIdentifier),
    )
    .unique();
  if (!user) throw new Error("no such user");
  return user;
}

/** The address forwards go out from: a domain you send from. */
const FORWARD_FROM = "Forwards <forwards@example.com>";

/** The signed-in user forwards a message sent to one of their addresses. */
export const forwardToMe = mutation({
  args: { messageId: v.string() },
  handler: async (ctx, { messageId }): Promise<string> => {
    const user = await requireUser(ctx);
    const original = await mail.get(ctx, messageId);
    // In the person's own tenant, whatever the route says. Another tenant's
    // message gets the same error as a missing one.
    if (!original || original.tenant !== user.tenant) {
      throw new Error("no such message");
    }
    // Theirs only if one of the addresses it went to is routed to them.
    let theirs = false;
    for (const a of [...original.to, ...original.cc]) {
      const route = await ctx.db
        .query("forwardRoutes")
        .withIndex("by_address", (q) =>
          q.eq("tenant", user.tenant).eq("address", a.trim().toLowerCase()),
        )
        .unique();
      if (route?.personId === user._id) theirs = true;
    }
    if (!theirs) throw new Error("not your message");
    return await mail.forward(ctx, {
      inbound: messageId,
      from: FORWARD_FROM,
      // Their own address, from your table, never from an argument.
      to: user.email,
      tenant: original.tenant,
    });
  },
});
```

What matters here:

- **The only argument is the message id.** The recipient is `user.email`, from your table, found through `ctx.auth`. If the address came from an argument, any signed-in person could send any message to anyone.
- **The message must be theirs.** It is read with [`mail.get`](../reference/sending.md#get), and it must be in the person's tenant and sent to an address that `forwardRoutes` routes to them (the `to` and `cc` addresses, lower-cased). Without the route check, anyone signed in could forward anything in the tenant, such as mail for someone else's `billing@`, to their own mailbox. Any other rule of your own goes in the same place. `forward` is then given the message's own tenant. Mail that reached the person only by Bcc can't be forwarded with this button: `mail.get` has no `deliveredTo`, and the check reads `to` and `cc`.
- **It throws for a purged message.** Once [`cleanup`](../reference/housekeeping.md#cleanup) has removed a message's body (any run past its cut-off) there is nothing to forward, and `forward` says so (see [Retention](#retention)). With `purge: true` the message itself is gone, and `forward` throws that there is no such message.

`forward` only queues the message; delivery happens in the background. While the component is in test mode, only allowlisted addresses really receive it.

## Reserved addresses

Set `forwardReserved` as `onInbound` in your `Email` options (`onInbound: internal.forwardToPerson.forwardReserved` when the file is `convex/forwardToPerson.ts`). An app has one `onInbound`: if it receives other mail too, move the handler's body into a plain function and call it from yours for mail sent to a reserved address.

```ts
/** RFC 3834: the header every forward carries, and so a loop guard. */
function isAutoForwarded(m: InboundForApp): boolean {
  return m.headers.some(
    ({ name, value }) =>
      name.toLowerCase() === "auto-submitted" &&
      value.trim().toLowerCase() === "auto-forwarded",
  );
}

/** Set as `onInbound` in the `Email` options. */
export const forwardReserved = internalMutation({
  args: vInboundForApp,
  handler: async (ctx, m): Promise<{ handled: boolean; note?: string }> => {
    // A forward that comes back, say between two reserved addresses. Kept
    // unhandled, so a person can see it.
    if (isAutoForwarded(m)) {
      return { handled: false, note: "auto-forwarded: not forwarded again" };
    }

    // The addresses the provider delivered the mail to, so a reserved
    // address given only as Bcc is routed too. A raw hand-in has none, so it
    // falls back to the To and Cc headers.
    const addresses = new Set(
      m.deliveredTo ??
        [...m.to, ...m.cc].map((a) => a.address.trim().toLowerCase()),
    );
    const recipients = new Map<string, Doc<"people">>();
    for (const address of addresses) {
      const route = await ctx.db
        .query("forwardRoutes")
        .withIndex("by_address", (q) =>
          q.eq("tenant", m.tenant).eq("address", address),
        )
        .unique();
      const person = route && (await ctx.db.get(route.personId));
      // A person in another tenant never receives this tenant's mail.
      if (person && person.tenant === route.tenant) {
        recipients.set(person._id, person);
      }
    }
    if (recipients.size === 0)
      return { handled: false, note: "no reserved address" };

    try {
      for (const person of recipients.values()) {
        await mail.forward(ctx, {
          inbound: m.messageId,
          from: FORWARD_FROM,
          to: person.email,
          note: { text: "Sent to an address that forwards to you." },
          tenant: m.tenant,
          // A retry of this handler queues no second copy.
          idempotencyKey: `forward-${m.messageId}-${person._id}`,
        });
      }
    } catch (error) {
      // Over the provider's size limit, say: keep it for a person to see.
      return { handled: false, note: String(error) };
    }
    return { handled: true };
  },
});
```

The steps, and why:

- **A forward that comes back.** Every forward carries `Auto-Submitted: auto-forwarded`. If one arrives at a reserved address (a person whose own address is reserved, say) it is not forwarded again, so two routes cannot bounce mail between them. It is returned as not handled, so it stays in [`listUnhandled`](../reference/inbound.md#listunhandled) for a person to see.
- **The recipients are the addresses the provider delivered to.** That is `deliveredTo`, so a reserved address that was only a Bcc is routed too. A raw hand-in has none, so it falls back to the `to` and `cc` headers. An empty list means the mail reached none of your domains, and nothing is routed.
- **The route and the person come from your tables,** matched on the message's tenant. The check that the person is in the route's tenant keeps a mistaken row from sending one tenant's mail to another's staff.
- **One forward per person,** however many of their addresses the message was delivered to. When the sender's server delivers the mail to each address by itself, each delivery is a message of its own, and is forwarded on its own (see [Inbound mail](../inbound.md)).
- **`tenant: m.tenant`.** The forward is in the tenant the mail arrived in.
- **`idempotencyKey`** names the message and the person. If `onInbound` runs again (a retry, or [`retryInbound`](../reference/inbound.md#retryinbound) after a failure), the forwards already queued are returned, not queued twice.
- **A failure keeps the mail.** If `forward` throws, say because the original alone is over the provider's size limit, the handler returns `handled: false` with the error as its note. The message stays in `listUnhandled` for a person to look at. Mail that matches no reserved address is returned the same way; return `handled: true` for it instead if another handler takes it.

The note says why the person is getting the mail. Keep it to your own text: the sender's name and subject are in the forwarded block, which the component escapes; the body is the cleaned HTML the component stored.

## What the person receives

The body is inline, so any mail client shows it as one message:

```text
Sent to an address that forwards to you.

---------- Forwarded message ---------
From: Customer <customer@example.net>
Date: ...
Subject: Where is my order?
To: billing@example.com

It has not arrived.
```

The subject is "Fwd: " plus the original's, never doubled. The attachments are the original's, shared from storage. A file that would push the message over the provider's size limit (10 MiB on both Resend and SES) is left off and listed in the body under "Not attached (too large):". A file of a type the provider refuses (`.exe`, `.js` and others) is left off too and listed under "Not attached (file type refused by the provider):", so the forward still goes out. `attachments: false` leaves all of them off. Replying goes to the original's Reply-To, else its From.

`mail.get` on the forward returns `forwardOf`, the id of the original, so your app can show "forwarded to Ann" on the message.

## Retention

`cleanup` removes the bodies of handled inbound mail older than its cut-off, in any run (see [Housekeeping](../housekeeping.md)); with `purge: true` it deletes the message too. A forward of a message whose body is gone throws, and of one that is deleted throws "no such message". A forward already queued when its original is purged fails permanently, with an error saying the body was removed, and is not retried: forward from `onInbound`, or soon after the mail arrives, and keep the purge cut-off longer than people take to press the button.

A forward that has been delivered does not depend on the original any more: its body was composed and stored when it was sent.
