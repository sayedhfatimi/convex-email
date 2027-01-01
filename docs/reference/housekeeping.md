# Housekeeping

Remove old bodies, attachment files and rows with [`cleanup`](#cleanup), or one message at once with [`purgeMessage`](#purgemessage). Both methods are on `Email`; construct it as described in [Email client](email-client.md#email).

## `cleanup`

```ts
cleanup(ctx: MutationCtx | ActionCtx, a: { olderThanMs: number; purge?: boolean; orphanedEventsOlderThanMs?: number }): Promise<{ removed: number; more: boolean }>;
```

Remove stored bodies and attachment files older than a cut-off, and with `purge: true` the rows too. It works from a mutation or an action. It covers the whole component, every tenant together, and does a bounded amount of work per call, so call it again while it reports `more`.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `a` (object), required:
  - `olderThanMs` (`number`), required. An age in milliseconds, zero or more. The cut-off is the time of the call minus this value.
  - `purge` (`boolean`), optional. Defaults to `false`. With `true`, rows are deleted as well as files.
  - `orphanedEventsOlderThanMs` (`number`), optional. An age in milliseconds, zero or more. Delivery events that match no message (orphans) are deleted once they were stored longer ago than this, whatever `olderThanMs` and `purge` are. Use a day (`24 * 60 * 60 * 1000`) or more; see Behaviour. Without it, only `purge` deletes orphans.

**Returns:** `Promise<{ removed: number; more: boolean }>`.

- `removed`: how many stored files were deleted in this call (bodies, attachment files and kept raw MIME). Deleted rows are not counted.
- `more`: `true` when the call found more work than one call does. What it deleted stays deleted. Call `cleanup` again until it is `false`. A call with next to no room left can't look for work, and answers `true` too; see Behaviour.

**Errors:**

- `olderThanMs must be a non-negative number`: `olderThanMs` is negative, `NaN` or infinite.
- `orphanedEventsOlderThanMs must be a non-negative number`: the same, for `orphanedEventsOlderThanMs`.

**Behaviour:**

- Without `purge`, files go and rows stay. For outbound messages in a final status (`test`, `suppressed`, `sent`, `delivery_delayed`, `delivered`, `bounced`, `complained`, `failed`, `rejected`) created before the cut-off, the stored bodies and the attachment rows and files are deleted. The message row and its events stay, and the message's `bodiesPurged` becomes `true`. For inbound mail whose row is `handled` and created before the cut-off, the message's bodies and attachments are deleted in the same way and its kept raw MIME goes too. Attachments never linked to a message and created before the cut-off are deleted.
- With `purge: true`, the rows go as well: outbound messages in a final status whose last update is before the cut-off, with their events and attachments; handled inbound rows created before the cut-off, with the message each one stored; and events that match no message (orphans).
- With `orphanedEventsOlderThanMs`, orphans past that age go, a share of them in each call, so a backlog of messages never holds them back, nor they the messages. Messages and the events that belong to them are not affected. With `purge: true` as well, an orphan goes at the shorter of the two ages.
- An event that arrives before its send is recorded waits as an orphan too, and nothing but its age tells it from the others. If it is deleted first, it is lost: the message's status misses it, a bounce or complaint suppresses nobody, and [`onEvent`](hooks.md#onevent) is not called. The wait is normally seconds, but it lasts through the delivery's retries, and on Resend a [`retrySend`](sending.md#retrysend) within 24 hours can still claim events of the first attempt. That is why a day is the shortest safe age, for `purge` as well.
- Never touched, with or without `purge`: messages that are `queued` or `sending`, inbound rows that are `received`, `fetched`, `unhandled` or `failed`, suppressions and unsubscribes.
- A file that an attachment of another message still uses is kept; the file is deleted with the last row that uses it.
- How much one call does: at most 200 messages, and about 2,000 index reads, which is half of [what Convex allows](https://docs.convex.dev/production/state/limits#transactions) in a transaction. An event takes about 1, an attachment 3, and a message with an HTML and a text body about 4, or 5 when its row goes too. So a call takes a second or two, however much is due, and stays far from the time that Convex gives a function. With less room than that, because of what the calling mutation did or of large rows, it does what fits. A call that leaves work returns `more: true`.
- What comes first: nothing. While several kinds of work are waiting (bodies, rows, attachments never linked to a message, orphans), a call does a little of each in turn, and what one kind doesn't need goes to the others.
- A message's attachments go in one call, together, when a call has room for them all: up to about 560, fewer when the calling mutation leaves less room. With more than that, each call deletes as many as fit, and the message and the rest of its attachments stay for the next one. Until the last, [`get`](sending.md#get) can show the message with some of its attachments. No file is ever left without its row, or a row without its file. The events of a purged message can go over several calls, and its row goes last.
- A forward of a received message that is partly cleaned is refused, like that of a cleaned one, so it never goes out with some of the files: the first of those calls also deletes the message's bodies, and `bodiesPurged` is `true` from then on. Received mail has at most 100 attachments, so this happens only when the calling mutation leaves little room. A sent message can't be forwarded; its bodies go with the last of its attachments.
- A `failed` message that is cleaned, wholly or partly, can't be queued again: [`retrySend`](sending.md#retrysend) refuses it with `retrySend: the message's body was removed by cleanup`, from the first of those calls on. Choose an `olderThanMs` longer than you may take to retry a failure.
- Call it from a mutation that does little else, and repeat it from an action, as below. Whatever the calling mutation has read or written counts towards the same limits, so a loop inside one mutation can fail and undo it all. With less room a call does less, and it still deletes something each time, down to about 300 of the 4,096 index reads and 2 of the 16 MiB (of reads, and of writes). `cleanup` leaves the last 256 reads and 1 MiB to your mutation. Below that it deletes nothing, and `more` still says whether there is work, down to about 50 index reads and 2 MiB of reads; with less it is always `true`. Rows near Convex's limit of 1 MiB each need more room: up to about 8 MiB.
- Costs of `purge: true`: a reply to a purged message no longer joins its thread, a purged inbound row no longer de-duplicates a redelivered notification, and the `idempotencyKey` of a purged message can be used again. Keep your own copy of the events you need; see [Keep a delivery audit trail](../guides/audit-trail.md).
- A forward of an inbound message whose body `cleanup` removed is refused by [`forward`](sending.md#forward) with `forward: the original's body was removed by cleanup`, and a [`get`](sending.md#get) for a cleaned message returns `null` for its body URLs.
- The component does not schedule `cleanup`. Call it from your own cron job, for example once a day. Where more can fall due between two runs than one call removes, schedule an action that repeats it, as below: what one call a day leaves only grows.

**Since:** the `purge` parameter since 0.1.2, `orphanedEventsOlderThanMs` since 0.3.0.

**Example:**

`internal.email.cleanup` here is your own `internalMutation` in `convex/email.ts`, which calls `mail.cleanup(ctx, { olderThanMs: ... })` and returns its result.

```ts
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
```

**See also:** [`purgeMessage`](#purgemessage), [`purgeInbound`](inbound.md#purgeinbound), [`keepRawMime`](email-client.md#keeprawmime), [Housekeeping](../housekeeping.md).

## `purgeMessage`

```ts
purgeMessage(ctx: MutationCtx | ActionCtx, a: { id: MessageId | InboundId; tenant?: string }): Promise<{ purged: boolean; reason?: "in_flight" }>;
```

Remove any one stored message now, sent or received. It works from a mutation or an action.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `a` (object), required:
  - `id` ([`MessageId`](types.md#messageid) or [`InboundId`](types.md#inboundid)), required. The message id, or for received mail the `id` of its inbound row from [`listUnhandled`](inbound.md#listunhandled).
  - `tenant` (`string`), optional. Defaults to the [`tenant`](email-client.md#tenant) option. The message must be in this tenant.

**Returns:** `Promise<{ purged: boolean; reason?: "in_flight" }>`.

- `purged`: `true` when something was removed. It is `false` when nothing was: an unknown or malformed id, a message already purged, another tenant's message, or a message still being sent. All but the last cannot be told apart.
- `reason`: `"in_flight"` when the message is this tenant's and still `queued` or `sending`. Nothing was changed; call again once it has settled. Absent otherwise.

**Errors:**

- `message too large to purge`: the sent message has more attachments or events than one call can delete (1000 of each). Nothing is deleted. `cleanup` with `purge: true` still removes such a message, over several calls.
- `inbound message too large to purge`: the same, for a received message.

**Behaviour:**

- A sent message in a final status (`test`, `suppressed`, `sent`, `delivery_delayed`, `delivered`, `bounced`, `complained`, `failed`, `rejected`) is deleted with its events, its attachments, its stored bodies and, for a forward, its note, all in one transaction. A file that an attachment of another message still uses is kept.
- A received message's id, or its inbound row's id, does exactly what [`purgeInbound`](inbound.md#purgeinbound) does, tombstones included.
- Once a sent message is gone, a reply to it no longer finds it. An inbound reply gets no `parent`, does not adopt its tenant and may not join its thread. A [`send`](sending.md#send) with its component id as `inReplyTo` throws `inReplyTo: no such message`: leave `inReplyTo` out and the message is sent in a thread of its own.
- Its `idempotencyKey` can be used again: a `send` that repeats the key sends again.
- An event that arrives after its message was purged matches no message. It is stored as an orphan, never reaches [`onEvent`](hooks.md#onevent), and may hold the recipient's address, until [`cleanup`](#cleanup) deletes it: with `orphanedEventsOlderThanMs` once it is older than that, or with `purge: true` once it is older than `olderThanMs`.
- `sent` is a final status, so a message can be purged before the provider reports what became of it. A hard bounce or complaint that arrives after the purge adds no suppression, so the next `send` to that address goes out. If your app relies on [suppression](../delivery-events.md#suppression), purge a sent message once it is `delivered`, or a few days after the send. The few days are safer: a complaint usually comes after `delivered`, and with several recipients `delivered` may be about only one of them.
- Suppressions and unsubscribes already stored stay, and the provider's own copy is not touched.
- The component cannot tell who is asking. Authorize the caller before you call it.

**Since:** 0.3.0.

**Example:**

```ts
export const purgeMessage = internalMutation({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<"purged" | "in_flight" | "nothing"> => {
    const { purged, reason } = await mail.purgeMessage(ctx, { id });
    // `in_flight`: still being sent, so call this again later.
    return reason ?? (purged ? "purged" : "nothing");
  },
});
```

**See also:** [`cleanup`](#cleanup), [`purgeInbound`](inbound.md#purgeinbound), [Housekeeping](../housekeeping.md#delete-one-message).
