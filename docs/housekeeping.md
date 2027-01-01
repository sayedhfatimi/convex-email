# Housekeeping

This page covers [`cleanup`](reference/housekeeping.md#cleanup), which deletes stored bodies and, with `purge`, old messages, and [`purgeMessage`](reference/housekeeping.md#purgemessage), which deletes one message now.

`cleanup({ olderThanMs })` deletes stored bodies, attachment rows and files (a file another message still uses, such as a forward's, stays until the last one goes), and the kept raw MIME of handled inbound mail, for messages older than the cut-off. It keeps message rows and events, so history and threading survive. It never touches `queued` or `sending` messages, or inbound mail that is unhandled or failed. It is global (not per tenant), and each call removes at most 200 messages, fewer with attachments or, with `purge`, events, a little of each kind of work in turn: when it returns `more: true`, call it again, from an action and not in a loop inside one mutation ([how much one call does](reference/housekeeping.md#cleanup)). A duplicate inbound row never purges the message it points at; only the row that stored that message does.

`cleanup({ olderThanMs, purge: true })` does the same and then deletes the rows as well: outbound messages in a final status (`test`, `suppressed`, `sent`, `delivery_delayed`, `delivered`, `bounced`, `complained`, `failed`, `rejected`) not updated since the cut-off, with their events and attachments; handled inbound rows older than the cut-off, with the message each one stored and its raw MIME (a duplicate row deletes only itself); and orphan events older than the cut-off. A message is kept when its status (or its Message-ID) changed after the cut-off; an event that changes neither, such as a second recipient's `delivered`, does not extend its life, and the purge deletes that event with the message. A delivery still delayed after the cut-off counts as final. It never touches `queued` or `sending` messages, inbound mail that is received, fetched, unhandled or failed, suppressions or unsubscribes. It is global and bounded the same way: call it again while it returns `more: true`. Deleting the rows has costs. A reply to a purged message no longer joins its thread: `inReplyTo` with the purged message's Message-ID starts a new thread from that id, and with its component id it throws. An inbound reply to a purged message gets no `parent` and does not adopt its tenant. A `send` with a purged message's `idempotencyKey` sends again. A late event for a purged message is stored as an orphan, which a later purge removes, or sooner a `cleanup` with [`orphanedEventsOlderThanMs`](#delete-unmatched-events-sooner). A provider that redelivers a purged inbound notification has it processed again, because the row that de-duplicated it is gone. A suppression keeps the id of a message that may be gone.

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
  crons.interval(
    "clean email",
    { hours: 24 },
    internal.readmeExamples.cleanupAll,
  );
  return crons;
};
```

where `internal.email.cleanup` is the `internalMutation` in the example app that calls `mail.cleanup(ctx, { olderThanMs: 90 * 24 * 60 * 60 * 1000 })`. The cron job runs `cleanupAll`, because one call removes at most 200 messages, and fewer with attachments or, with `purge`, events: about 100 with five attachments each. Where more than one call removes falls due in a day, a job that makes a single call falls further behind each day, and no error says so. A run that is cut short goes on at the next one.

## Delete unmatched events sooner

A delivery event that matches no message, such as one that arrives after its message was deleted, is stored as an orphan and may hold the recipient's address. If you keep mail for years, give these events a shorter life of their own:

```ts
/** Bodies go after five years, events that match no message after a week. */
export const cleanupOrphanedEvents = internalMutation({
  args: {},
  handler: async (ctx): Promise<{ removed: number; more: boolean }> =>
    await mail.cleanup(ctx, {
      olderThanMs: 5 * 365 * 24 * 60 * 60 * 1000,
      orphanedEventsOlderThanMs: 7 * 24 * 60 * 60 * 1000,
    }),
});
```

It works with or without `purge` and covers every tenant. These events and the messages take turns within a call, so neither holds the other back; call it again while it returns `more: true`. Use a day or more: an event that arrives before its send is recorded waits as an orphan too, and is lost if it is deleted first ([why a day](reference/housekeeping.md#cleanup)).

## Delete one message

[`mail.purgeMessage`](reference/housekeeping.md#purgemessage) deletes any one stored message, sent or received, when you say so rather than by age: for a privacy request, or because your own records decide how long each message is kept.

```ts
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
```

- **A sent message** goes with its events, attachments, stored bodies and a forward's note. While it is `queued` or `sending` nothing changes and the answer is `{ purged: false, reason: "in_flight" }`: ask again later.
- **A received message** goes as [`purgeInbound`](inbound.md#purge-one-inbound-message) removes it, leaving a tombstone so that the same notification delivered again is still a no-op.
- **Afterwards** the costs are those of `purge` above: replies to the message no longer find it, its `idempotencyKey` is free again, and a late event for it is stored as an orphan, which may hold the recipient's address until `cleanup` removes it, with [`orphanedEventsOlderThanMs`](#delete-unmatched-events-sooner) or with `purge`.
- **Wait for the bounce.** `sent` counts as final, so a message can be purged before the provider reports a bounce. A hard bounce or complaint that arrives after the purge adds no suppression, and the next send to that address goes out. If your app relies on [suppression](delivery-events.md#suppression), wait until the message is `delivered`, or a few days after the send, which also covers most complaints ([more](reference/housekeeping.md#purgemessage)).
- **You authorize the caller.** The component cannot tell who is asking.
