# Delivery events

This page covers delivery events and what the component does with them: suppression and unsubscribe.

Each webhook is verified, parsed into normalized events and appended to the message's event log: `sent`, `delivered`, `delivery_delayed`, `bounced` (with `bounceType`: `hard`, `soft` or `undetermined`), `complained`, `failed`, `rejected`. Duplicates (providers redeliver) are ignored. An event for a message this component did not send, for example from another product on a shared Resend account, is stored as an orphan and otherwise ignored. An event that arrives before the send is recorded (a fast provider can report one before the component stores its provider id) is held the same way and applied once the send is recorded, from the tenant's own route or an account-level one. Orphan events stay until [`cleanup`](reference/housekeeping.md#cleanup) removes them: with `orphanedEventsOlderThanMs` once they are older than that, whatever happens to the messages, or with `purge: true` once they are older than `olderThanMs`. Use a day or more for either: an early event waits as an orphan until its send is recorded, and is lost if it is deleted first ([why a day](reference/housekeeping.md#cleanup)).

[`onEvent`](reference/hooks.md#onevent) is called through a queue for each event that matched a message (not for orphans; for an early event, once it is applied), so a slow handler never blocks the webhook:

```ts
export const onEvent = internalMutation({
  args: vEventForApp, // { messageId, type, bounceType?, at, tags, recipients? }
  handler: async (): Promise<null> => null,
});
```

## Suppression

A hard bounce or a complaint adds a suppression for each address the event is for: the event's `recipients`, which `onEvent` receives too, so your app and the component always agree on who bounced. When the provider names the addresses (SES does for bounces and complaints), those are suppressed, and only if the message went to them. When it doesn't (Resend's events don't say which recipient bounced), a message with one recipient still suppresses that address, and a message with several suppresses nothing, rather than blocking good addresses with the bad one: the event is stored, the status moves and `onEvent` is called without `recipients`, and the provider's own suppression list still refuses the address. Soft and undetermined bounces suppress nothing. A suppressed address is dropped from later sends (listed in the message's `suppressedRecipients`); if every recipient is dropped, or every `to` recipient is (no message goes out without a `To`), the message is `suppressed`. Addresses are lower-cased and trimmed, never plus-stripped.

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

[`mail.suppressions.add`](reference/suppressions-and-unsubscribes.md#suppressionsadd) adds one by hand.

## Unsubscribe

Send with a `category` and, if you configured the [`unsubscribe`](reference/email-client.md#unsubscribe) option (`{ url, mailto? }`), the message carries `List-Unsubscribe` (your URL with a signed token `t`, plus a `mailto:` when set) and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`. The token is signed with the `unsubscribeSecret` from your [`credentials`](reference/hooks.md#credentials) callback, which is asked with `{ provider: null, tenant, purpose: "unsubscribe" }` both when signing and when checking a link, so links survive a provider cutover. The token names the tenant, address and category. The URL and `mailto` are those configured when the message was sent. A bulk send with a category and no `unsubscribe` option is rejected; on the transactional stream the header is simply left off.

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

How [`unsubscribeHandler`](reference/http-handlers.md#unsubscribehandler) behaves:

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

When a recipient's one-click unsubscribe stores a new opt-out, the component can tell your app, so a preference you keep yourself stays in step. Set [`onUnsubscribe`](reference/hooks.md#onunsubscribe) in the `Email` options to an `internalMutation` that takes `vUnsubscribeForApp`, the validator for [`UnsubscribeForApp`](reference/types.md#unsubscribeforapp) (`tenant` is the verified token's tenant, present only when there is one):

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
- **When it is not called:** a repeat POST for an address already opted out of that category, a GET (which records nothing), a bad or forged link, and anything you do through [`mail.unsubscribes.set`](reference/suppressions-and-unsubscribes.md#unsubscribesset), in either direction, so there is no echo loop.
- **Tenants:** with tenants, key your own table by (tenant, address) and pass `tenant` to `unsubscribes.set`.
- **Not replayed:** opt-outs stored before you configured `onUnsubscribe` do not call it. To backfill, walk your addresses with [`mail.unsubscribes.list`](reference/suppressions-and-unsubscribes.md#unsubscribeslist) once.
- Inbound `mailto:` unsubscribes arrive as ordinary inbound mail for [`onInbound`](reference/hooks.md#oninbound), and suppressions (bounces and complaints) are reported by `onEvent`; neither calls `onUnsubscribe`.
