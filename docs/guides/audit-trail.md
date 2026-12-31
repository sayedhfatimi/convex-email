# Keep a delivery audit trail

Someone asks whether a receipt reached the customer, or what became of a message sent months ago. Your staff open the message in your app and see every delivery event the provider reported for it, oldest first, long after the component has cleaned up.

The key idea: the component keeps a message's status and event log for as long as you let it, and [`cleanup({ purge: true })`](../reference/housekeeping.md#cleanup) deletes them. For a longer trail, copy each event into a table of your own as it arrives, in [`onEvent`](../reference/hooks.md#onevent). Your app decides who may read that copy and for how long it is kept.

Every code block here is copied from [`example/convex/guides/auditTrail.ts`](../../example/convex/guides/auditTrail.ts), which `bun run check` type-checks against the component's real API.

## Before you start

You need the set-up from these docs: the component installed, `convex/email.ts` with your `mail` client, and your provider's webhook route mounted, so delivery events arrive (see [What your app writes](../what-your-app-writes.md) and [Delivery events](../delivery-events.md)).

In the samples, `mail` is the `Email` client from your `convex/email.ts`; `vEventForApp` and the [`SendInput`](../reference/types.md#sendinput) type come from `@sayedhfatimi/convex-email`, `v` from `convex/values`, and `defineTable`, `Auth`, `GenericDatabaseReader` and `GenericMutationCtx` from `convex/server`. In your app, put the code in `convex/auditTrail.ts`, add `auditedMessages`, `auditEvents` and `staff` to `defineSchema` under those names, and use the builders from `./_generated/server` and `Doc` and `DataModel` from `./_generated/dataModel` (where `GenericDatabaseReader<DataModel>` is `DatabaseReader` and `GenericMutationCtx<DataModel>` is `MutationCtx` from `./_generated/server`).

## What the component keeps

For each message it sends, the component keeps:

- **The status.** One of the statuses in [Statuses](../sending.md#statuses). It only moves forward, so an event that arrives late cannot undo a later state. [`mail.status`](../reference/sending.md#status) and [`mail.get`](../reference/sending.md#get) return it.
- **The event log.** Every verified webhook event, normalized: `sent`, `delivered`, `delivery_delayed`, `bounced` (with `bounceType`), `complained`, `failed`, `rejected`. Redelivered events are stored once. `mail.get` returns the message with its events (type, `bounceType`, time and detail), up to 100 per message. See [Delivery events](../delivery-events.md).

For inbound mail it also keeps the SPF, DKIM and DMARC verdicts, readable from `mail.get` as `verdicts` (see [Inbound mail](../inbound.md)).

How long it keeps them is up to your `cleanup` schedule (see [Housekeeping](../housekeeping.md)):

- `cleanup({ olderThanMs })` deletes stored bodies and attachments, and keeps message rows and events. The status and the event log survive.
- `cleanup({ olderThanMs, purge: true })` also deletes the rows: outbound messages in a final status not updated since the cut-off, with their events, handled inbound mail, and orphan events. After that, `mail.get` returns `null` for the message.
- `orphanedEventsOlderThanMs`, with or without `purge`, deletes orphan events past an age of their own. A message and the events in its log are not affected.

### What the component does not keep

- **Bodies and attachments after `cleanup`.** `mail.get` then returns `null` for the body URLs and `bodiesPurged: true`. If your trail needs what a message said, store it yourself when you send.
- **Anything about a message after `cleanup({ purge: true })`.** Its row, its status and its events are gone.
- **Unmatched events.** An event that matches no message of the component's (one from another product on a shared provider account, say) is stored as an orphan. It never reaches `onEvent`, and `cleanup` deletes it, with `purge: true` or with `orphanedEventsOlderThanMs`. An event that only arrived early, before the send recorded its provider id, is held the same way and applied once the send is recorded: it joins the message's log and reaches `onEvent` then, so it is not lost from the trail, as long as `cleanup` leaves orphans alone for a day or more ([why a day](../reference/housekeeping.md#cleanup)).
- **A tenant on the events it passes to `onEvent`.** The event has the message id, type, `bounceType`, time, the message's tags and the addresses it was for (`recipients`, when it is known), so your own row has to say which tenant a message belongs to.

## How it fits together

- Your code sends through `sendAudited`, which calls [`mail.send`](../reference/sending.md#send) and writes a row of your own with the message id, its tenant and its subject.
- The provider reports an event. The component appends it to the message's log and then calls your `onEvent` mutation through a queue. That mutation copies the event, with the tenant from your row.
- Staff open a message's timeline in your app. It merges the component's log, while the component still has the message, with your copies.
- A purge deletes the component's rows. Yours stay until you delete them.

## Your tables

```ts
/**
 * One row per message your app sends through `sendAudited`. Events carry no
 * tenant, so this row is where a message's tenant comes from.
 */
export const auditedMessages = defineTable({
  tenant: v.optional(v.string()),
  messageId: v.string(), // the component's message id
  subject: v.string(),
  at: v.number(),
}).index("by_message", ["messageId"]);

/** Your copy of each delivery event, kept as long as you keep it. */
export const auditEvents = defineTable({
  tenant: v.optional(v.string()),
  messageId: v.string(),
  type: v.string(), // sent, delivered, bounced, complained, ...
  bounceType: v.optional(v.string()),
  at: v.number(),
}).index("by_message", ["messageId"]);
```

`auditedMessages` is the list of messages your trail covers, and the id your timeline takes is a row of it. Add the columns your staff search by, such as an order id.

## Sending

```ts
/**
 * `mail.send`, plus your own row for the message. Call it where you would
 * call `mail.send`, from code that has already checked who is asking.
 */
export async function sendAudited(
  ctx: GenericMutationCtx<DataModel>,
  msg: SendInput,
): Promise<string> {
  const messageId = await mail.send(ctx, msg);
  await ctx.db.insert("auditedMessages", {
    tenant: msg.tenant,
    messageId,
    subject: msg.subject,
    at: Date.now(),
  });
  return messageId;
}
```

- **It is a helper, not a function your client can call.** It sends to whatever address it is given, so call it from an internal mutation, or from a public one that works out the recipient itself, as you would `mail.send`.
- **The send and the row commit together.** Both happen in the calling mutation, so there is never a message without its row, or a row without its message.
- **The row keeps the tenant you send for.** No tenant means the `tenant` in your `Email` options, as it does in the component.

## Copying events in `onEvent`

```ts
/** Set as `onEvent`: copies each event of an audited message. */
export const recordEvent = internalMutation({
  args: vEventForApp, // { messageId, type, bounceType?, at, tags, recipients? }
  handler: async (ctx, e): Promise<null> => {
    const sent = await ctx.db
      .query("auditedMessages")
      .withIndex("by_message", (q) => q.eq("messageId", e.messageId))
      .unique();
    // Not a message you audit (another part of your app sent it): skip it.
    if (!sent) return null;
    await ctx.db.insert("auditEvents", {
      tenant: sent.tenant, // from your row: the event has none
      messageId: e.messageId,
      type: e.type,
      bounceType: e.bounceType,
      at: e.at,
    });
    return null;
  },
});
```

Set it in your `Email` options: `onEvent: internal.auditTrail.recordEvent` when the file is `convex/auditTrail.ts`. An app has one `onEvent`: if you already handle events (to show bounces, say), call this from the same handler.

- **It runs from a queue,** once for each event that matched a message, so a slow handler never holds up the webhook. An early event runs it once the send is recorded and the event is applied; an event that never matches a message never runs it.
- **It copies only messages you audit.** The event carries no tenant, so the tenant comes from your row, and an event for a message without one is skipped.
- **It starts when you set it.** Events stored before that stay only in the component's log, and a purge deletes them there.
- **The copies are yours to delete.** The component never touches them. Delete old rows on your own schedule, to match the retention your app promises.

## Who may read it

The trail is your app's data, so your app's rule decides who reads it: a row in your own `staff` table, with its tenant.

```ts
/** Who may read the trail, and for which tenant. Add it as `staff`. */
export const staff = defineTable({
  tokenIdentifier: v.string(), // from `ctx.auth.getUserIdentity()`
  tenant: v.optional(v.string()), // none: the `tenant` in your `Email` options
}).index("by_token", ["tokenIdentifier"]);

type Caller = { staff: Doc<"staff">; tenant: string | undefined };

/**
 * Your app's rule for who may read the trail: a row in your `staff` table.
 * No tenant on the row means the `tenant` in your `Email` options.
 */
async function requireStaff(ctx: {
  auth: Auth;
  db: GenericDatabaseReader<DataModel>;
}): Promise<Caller> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new Error("not signed in");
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
```

Signed in is not enough: your customers can sign in too.

## A timeline per tenant

```ts
type TimelineEvent = { type: string; bounceType?: string; at: number };

/** One message's delivery events, oldest first, for staff of its tenant. */
export const timeline = query({
  args: { id: v.id("auditedMessages") },
  handler: async (ctx, { id }): Promise<TimelineEvent[]> => {
    const { tenant } = await requireStaff(ctx);
    const row = await ctx.db.get(id);
    // Another tenant's row gets the same answer as a missing one.
    if (!row || (row.tenant ?? mail.options.tenant) !== tenant) {
      throw new Error("no such message");
    }
    // The component's log while it has the message (null once purged), and
    // your copies, which outlive the purge.
    const live = (await mail.get(ctx, row.messageId))?.events ?? [];
    const kept = await ctx.db
      .query("auditEvents")
      .withIndex("by_message", (q) => q.eq("messageId", row.messageId))
      .take(200);
    const byKey = new Map<string, TimelineEvent>();
    for (const e of [...live, ...kept]) {
      const key = `${e.type}@${e.at}`;
      if (!byKey.has(key)) {
        byKey.set(key, { type: e.type, bounceType: e.bounceType, at: e.at });
      }
    }
    return [...byKey.values()].sort((a, b) => a.at - b.at);
  },
});
```

What matters here:

- **The caller and the tenant come from `ctx.auth` and your `staff` row.** The only argument is the id of your own row, and the row's tenant must be the caller's.
- **Another tenant's message looks missing.** Both throw the same error, so staff of one tenant cannot tell which ids exist in another.
- **Each event shows once.** While the component still has the message, most events are in both its log and your copy. The two are merged and de-duplicated by type and time, so two events of the same type at the same moment show as one.
- **After a purge, your copies are the trail.** `mail.get` returns `null`, and the timeline shows what `recordEvent` copied. Events from before you set `onEvent` are not in it.

For the message's current status, read `status` from `mail.get` while the component has the message. With tenants, pass `tenant` to `sendAudited` as you would to `mail.send` (see [Tenants](../tenants.md)). To keep inbound verdicts past a purge, copy what you need in [`onInbound`](../reference/hooks.md#oninbound) the same way, as the [support desk](support-desk.md) does with its `verified` flag.
