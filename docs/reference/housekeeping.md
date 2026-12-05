# Housekeeping

Remove old bodies, attachment files and rows. The method is on `Email`; construct it as described in [Email client](email-client.md#email). To remove one inbound message at once, use [`purgeInbound`](inbound.md#purgeinbound).

## `cleanup`

```ts
cleanup(ctx: MutationCtx | ActionCtx, a: { olderThanMs: number; purge?: boolean }): Promise<{ removed: number; more: boolean }>;
```

Remove stored bodies and attachment files older than a cut-off, and with `purge: true` the rows too. It works from a mutation or an action. It covers the whole component, every tenant together, and does a bounded amount of work per call, so call it again while it reports `more`.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `a` (object), required:
  - `olderThanMs` (`number`), required. An age in milliseconds, zero or more. The cut-off is the time of the call minus this value.
  - `purge` (`boolean`), optional. Defaults to `false`. With `true`, rows are deleted as well as files.

**Returns:** `Promise<{ removed: number; more: boolean }>`.

- `removed`: how many stored files were deleted in this call (bodies, attachment files and kept raw MIME). Deleted rows are not counted.
- `more`: `true` when the call stopped at its limits and more work may remain. Call `cleanup` again until it is `false`.

**Errors:**

- `olderThanMs must be a non-negative number`: `olderThanMs` is negative, `NaN` or infinite.

**Behaviour:**

- Without `purge`, files go and rows stay. For outbound messages in a final status (`test`, `suppressed`, `sent`, `delivery_delayed`, `delivered`, `bounced`, `complained`, `failed`, `rejected`) created before the cut-off, the stored bodies and the attachment rows and files are deleted. The message row and its events stay, and the message's `bodiesPurged` becomes `true`. For inbound mail whose row is `handled` and created before the cut-off, the message's bodies and attachments are deleted in the same way and its kept raw MIME goes too. Attachments never linked to a message and created before the cut-off are deleted.
- With `purge: true`, the rows go as well: outbound messages in a final status whose last update is before the cut-off, with their events and attachments; handled inbound rows created before the cut-off, with the message each one stored; and events that match no message (orphans).
- Never touched, with or without `purge`: messages that are `queued` or `sending`, inbound rows that are `received`, `fetched`, `unhandled` or `failed`, suppressions and unsubscribes.
- A file that an attachment of another message still uses is kept; the file is deleted with the last row that uses it.
- Limits per call: 200 messages, 1000 attachment rows and 1000 events, across all passes. A call that hits a limit returns `more: true`.
- Costs of `purge: true`: a reply to a purged message no longer joins its thread, a purged inbound row no longer de-duplicates a redelivered notification, and the `idempotencyKey` of a purged message can be used again. Keep your own copy of the events you need; see [Keep a delivery audit trail](../guides/audit-trail.md).
- A forward of an inbound message whose body `cleanup` removed is refused by [`forward`](sending.md#forward) with `forward: the original's body was removed by cleanup`, and a [`get`](sending.md#get) for a cleaned message returns `null` for its body URLs.
- The component does not schedule `cleanup`. Call it from your own cron job, for example once a day.

**Since:** the `purge` parameter since 0.1.2.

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

**See also:** [`purgeInbound`](inbound.md#purgeinbound), [`keepRawMime`](email-client.md#keeprawmime), [Housekeeping](../housekeeping.md).
