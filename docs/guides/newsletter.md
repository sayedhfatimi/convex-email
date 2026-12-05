# Send a newsletter

People subscribe on your settings page, you write an issue, and every subscriber gets their own copy. Anyone can leave with one click from their mail client, and an address that bounces hard or complains stops getting mail.

The key idea: your app owns the list, and the component owns delivery and opt-outs. Who is subscribed is a table of your own, changed only by the person it belongs to. The component sends each issue on its own lane, adds the one-click unsubscribe headers (`List-Unsubscribe` and `List-Unsubscribe-Post`), and drops any address that has opted out or is suppressed, whatever your table says.

Every code block here is copied from [`example/convex/guides/newsletter.ts`](../../example/convex/guides/newsletter.ts), which `bun run check` type-checks against the component's real API.

## Before you start

You need the set-up from these docs: the component installed, and `convex/email.ts` with your `mail` client, its [`credentials`](../reference/hooks.md#credentials) callback returning an `unsubscribeSecret`, the `unsubscribe: { url }` option, and the unsubscribe routes mounted (see [What your app writes](../what-your-app-writes.md) and [Unsubscribe](../delivery-events.md#unsubscribe)). Issues go out from a domain you send from (see [Resend set-up](../get-started/resend.md) or [Amazon SES set-up](../get-started/ses.md)).

[Unsubscribe](../delivery-events.md#unsubscribe) shows the pattern this guide builds on: a preference table, `setNewsletter` and [`onUnsubscribe`](../reference/hooks.md#onunsubscribe). This guide makes that preference a subscriber list and adds the send.

In the samples, `mail` is the `Email` client from your `convex/email.ts`; `vUnsubscribeForApp` comes from `@sayedhfatimi/convex-email`, `v` from `convex/values`, and `defineTable` from `convex/server`. In your app, put the code in `convex/newsletter.ts`, add `subscribers` to `defineSchema` under that name, and use the builders from `./_generated/server`.

## How it fits together

- A signed-in person subscribes or unsubscribes their own address from your settings page. Your mutation takes the address from their verified identity and tells the component too.
- Your own code sends an issue: an internal mutation reads the subscribed rows and calls [`mail.send`](../reference/sending.md#send) once per address, on the bulk lane, with the category `newsletter`.
- The component adds `List-Unsubscribe` and `List-Unsubscribe-Post` to each message, so mail clients that support them show an unsubscribe button. A click stores an opt-out in the component and then calls your `onUnsubscribe` mutation, which turns the row off.
- Before anything leaves, the component drops an address that is suppressed (it bounced hard or complained) or opted out of the category, and in test mode it holds back any address not on the allowlist.

## The list

One table of your own. A row is kept when someone unsubscribes, so the list remembers that they chose.

```ts
/** Your subscriber list: one row per address that ever chose. */
export const subscribers = defineTable({
  address: v.string(), // lower-case, as the component stores it
  subscribed: v.boolean(),
})
  .index("by_address", ["address"])
  .index("by_subscribed", ["subscribed"]);
```

Addresses are stored lower-case and trimmed, because that is how the component stores them: the address `onUnsubscribe` receives then matches your row.

## Subscribe and unsubscribe

The settings page calls a public mutation, so it works out who is asking. It acts only on the caller's own address.

```ts
/** The signed-in person subscribes or unsubscribes their own address. */
export const setSubscribed = mutation({
  args: { on: v.boolean() },
  handler: async (ctx, { on }): Promise<void> => {
    // The address comes from the caller's identity, never from an argument,
    // and only once your auth provider has verified it.
    const user = await ctx.auth.getUserIdentity();
    if (!user?.email) throw new Error("not signed in");
    if (user.emailVerified !== true) throw new Error("email not verified");
    const address = user.email.trim().toLowerCase();
    const row = await ctx.db
      .query("subscribers")
      .withIndex("by_address", (q) => q.eq("address", address))
      .unique();
    if (row) await ctx.db.patch(row._id, { subscribed: on });
    else await ctx.db.insert("subscribers", { address, subscribed: on });
    // The component keeps its own opt-out from the one-click link. Clear it
    // on a re-subscribe, or the next issue to this address is dropped.
    await mail.unsubscribes.set(ctx, {
      address,
      category: "newsletter",
      unsubscribed: !on,
    });
  },
});
```

What matters here:

- **The only argument is on or off.** The address is the caller's, from `ctx.auth`, and only when the auth provider says it is verified. If it came from an argument, or from an unverified identity, anyone could sign up someone else's address, or unsubscribe them.
- **It changes both records.** A one-click unsubscribe stores an opt-out in the component, and the component drops every later `newsletter` message to that address. If a person who once clicked it subscribes again and only your row changes, they are back on your list but their issues are silently dropped. [`mail.unsubscribes.set`](../reference/suppressions-and-unsubscribes.md#unsubscribesset) clears the component's opt-out too. It never calls `onUnsubscribe`, so there is no loop.

## Sending an issue

`sendIssue` is internal: it sends to everyone on the list, so only your own code calls it, from an admin function that has checked who is asking, or from a cron.

```ts
/** The address issues go out from: a domain you send from. */
const NEWSLETTER_FROM = "News <news@example.com>";

/**
 * One message per subscriber, on the bulk lane. Internal: your own admin
 * function or a cron calls it, after checking who is asking.
 */
export const sendIssue = internalMutation({
  args: { subject: v.string(), html: v.string() },
  handler: async (ctx, { subject, html }): Promise<number> => {
    const list = await ctx.db
      .query("subscribers")
      .withIndex("by_subscribed", (q) => q.eq("subscribed", true))
      .collect();
    for (const { address } of list) {
      await mail.send(ctx, {
        from: NEWSLETTER_FROM,
        to: address, // one recipient: the unsubscribe link names it
        subject,
        html,
        stream: "bulk",
        category: "newsletter",
      });
    }
    return list.length;
  },
});
```

The steps, and why:

- **One message per address.** The unsubscribe link in a message names one address, so a message with a `category` has exactly one recipient across `to`, `cc` and `bcc`; a send that names more throws. Subscribers never see each other's addresses.
- **`stream: "bulk"`.** Bulk messages have their own queue, so a large issue never delays a sign-in email on the transactional lane. On Amazon SES, return a second configuration set as `configurationSets: { transactional, bulk }` from your credentials callback to keep the newsletter's reputation and metrics apart (see [Amazon SES set-up](../get-started/ses.md)); without one, bulk mail uses the transactional set.
- **`category: "newsletter"`.** With the `unsubscribe` option configured, the component adds the one-click unsubscribe headers. A bulk send with a category and no `unsubscribe` option is rejected.
- **It returns how many messages it created.** Each one is `queued`, or `suppressed` or `test` (see below and [Statuses](../sending.md#statuses)).
- **All or nothing.** It is one mutation: if a send throws (an address that is not valid, say), nothing is queued, so running it again after a failure sends nobody a second copy. Running it again after a success sends the issue again.

`mail.send` only queues; delivery happens in the background. The component adds the unsubscribe header, not a link in the body: put a visible link to your own settings page in the issue's HTML as well, for mail clients that do not show the header.

One mutation suits a modest list. Each send writes a message row and stores its body, and a mutation can only write so much, so for a long list send a page of `subscribers` per mutation and schedule the next page. Give each send an `idempotencyKey` made of the issue and the address, so a page that runs twice queues nothing twice.

## One-click unsubscribe

When someone presses Unsubscribe in their mail client, the client POSTs to your unsubscribe route. The component checks the signed token, stores the opt-out, and answers at once. It then calls your `onUnsubscribe` mutation from a queue:

```ts
/** Set as `onUnsubscribe`: a one-click opt-out turns the row off. */
export const onNewsletterUnsubscribe = internalMutation({
  args: vUnsubscribeForApp, // { tenant?, address, category, at }
  handler: async (ctx, { address, category }): Promise<null> => {
    if (category !== "newsletter") return null;
    const row = await ctx.db
      .query("subscribers")
      .withIndex("by_address", (q) => q.eq("address", address))
      .unique();
    if (row) await ctx.db.patch(row._id, { subscribed: false });
    else await ctx.db.insert("subscribers", { address, subscribed: false });
    return null;
  },
});
```

Set it in your `Email` options: `onUnsubscribe: internal.newsletter.onNewsletterUnsubscribe` when the file is `convex/newsletter.ts`. An app has one `onUnsubscribe`: if you send other categories, check `category` in one handler, as this one does.

- **Your row follows the opt-out,** so your settings page shows the person as unsubscribed. A row is inserted if there was none (you deleted it, say, or other code of yours sent the newsletter to that address), so the choice is remembered.
- **The opt-out holds without it.** The component drops the address from the moment it stores the opt-out, before your handler runs, and even if it fails. The handler keeps your list in step; it is not what stops the mail.
- **It is called once per new opt-out,** and not for a repeat click or anything you do through `mail.unsubscribes.set`. Opt-outs stored before you set `onUnsubscribe` are not replayed: walk your addresses with [`mail.unsubscribes.list`](../reference/suppressions-and-unsubscribes.md#unsubscribeslist) once to catch up (see [Unsubscribe](../delivery-events.md#unsubscribe)).

## Bounces and complaints

A hard bounce or a complaint suppresses the address in the component, for every category and lane. Your row still says `subscribed`, and that is fine: the next issue to it is created with status `suppressed`, the address is listed in its `suppressedRecipients`, and nothing leaves. To show it in your app, read suppressions with [`mail.suppressions.list`](../reference/suppressions-and-unsubscribes.md#suppressionslist), or watch for `bounced` (with `bounceType: "hard"`) and `complained` events in [`onEvent`](../reference/hooks.md#onevent) (see [Suppression](../delivery-events.md#suppression)). Remove a suppression with [`mail.suppressions.remove`](../reference/suppressions-and-unsubscribes.md#suppressionsremove) only once you know the address works again.

## Test mode

While [`testMode`](../reference/email-client.md#testmode) is on, which is the default, a message to an address not on [`testAllowlist`](../reference/email-client.md#testallowlist) is stored with status `test` and nothing leaves. Put your own addresses on the allowlist, subscribe them, and send an issue: they get it, and everyone else's copy is stored as `test`. Turn test mode off (`EMAIL_LIVE=true` in the example) when you are ready to send to the list. See [Test mode](../get-started/test-mode.md).

## Tenants

This guide is for an app without tenants. With tenants, add `tenant` to `subscribers` and key the index by (tenant, address), take the tenant from your own row for the caller, and pass it to `mail.send` and `mail.unsubscribes.set`. `onUnsubscribe` receives the tenant the link was signed for (see [Tenants](../tenants.md)).
