import { getConvexSize, type Value, v } from "convex/values";
import type { Doc } from "./_generated/dataModel.js";
import { type MutationCtx, mutation } from "./_generated/server.js";
import { deleteAttachmentRow } from "./attachments.js";

const MIB = 1024 * 1024;
/**
 * The most one call does, however much is due and however much its transaction
 * has left. Convex also limits how long a function may take, which a mutation
 * can't measure, so what a call does is kept well below the limits it can: a
 * call that runs out of time deletes nothing, and so does each one after it.
 */
const MOST = { messages: 200, reads: 2000 };
/** The largest a row can be, so the most that reading an unseen one costs. */
const LARGEST_ROW = MIB;
/** Left for the mutation that called `cleanup`, and for what estimates miss. */
const SPARE = { reads: 256, bytes: MIB };
/**
 * What must be left, the spare included, for a pass to see whether it has
 * work: nine statuses are the most one looks through, and it reads one row.
 */
const LOOK = { reads: 16, bytes: SPARE.bytes + LARGEST_ROW };
/**
 * What a pass may use before the next one gets its turn: this much, or this
 * share of what the call started with when that is less.
 */
const TURN = { reads: 100, bytes: MIB, share: 1 / 8 };
/**
 * What deleting one event costs, as reads and as times its bytes are read: in
 * the list and with the delete.
 */
const EVENT_COST = { reads: 1, bytes: 2 };
/**
 * The same for one attachment: its row, whether another row uses the file,
 * and the file. Its bytes are read in the list, with the delete, and as the
 * other row (a forward's copy, so as large).
 */
const ATTACHMENT_COST = { reads: 3, bytes: 3 };
/** Reads to finish a message: four stored bodies, two each, and its row. */
const FINISH_READS = 9;

/**
 * Outbound statuses whose bodies may go. `queued` and `sending` still need
 * theirs; `received` is inbound, which is driven from its `inbound` row.
 * Scanning these through an index (never filtering after the read) means a
 * pile of ineligible rows can never starve the rows behind them. A purge
 * deletes messages in these statuses: a delivery still delayed after the
 * retention period never resolves.
 */
export const PURGEABLE: Doc<"messages">["status"][] = [
  "test",
  "suppressed",
  "sent",
  "delivery_delayed",
  "delivered",
  "bounced",
  "complained",
  "failed",
  "rejected",
];

type Room = { reads: number; bytes: number };

/**
 * What this transaction can still do, the spare left out, and the reads that a
 * call may not use (`unused`, when it has more than `MOST`). Convex counts it, so
 * it includes whatever the calling mutation did before. A read by index, a
 * `get` and every delete (a row's or a file's) each cost one index read, which
 * is the limit `cleanup` meets first: 4,096 in one transaction. Its work reads
 * at most two documents, and writes one, for each index read.
 */
async function room(
  ctx: MutationCtx,
  { unused }: Pick<Call, "unused">,
): Promise<Room & { canLook: boolean }> {
  const left = await ctx.meta.getTransactionMetrics();
  return {
    reads:
      Math.min(
        left.databaseQueries.remaining,
        left.documentsWritten.remaining,
        left.documentsRead.remaining / 2,
      ) -
      SPARE.reads -
      unused,
    bytes:
      Math.min(left.bytesRead.remaining, left.bytesWritten.remaining) -
      SPARE.bytes,
    canLook:
      Math.min(
        left.databaseQueries.remaining,
        left.documentsRead.remaining / 2,
      ) >= LOOK.reads && left.bytesRead.remaining >= LOOK.bytes,
  };
}

const less = (a: Room, b: Room): Room => ({
  reads: a.reads - b.reads,
  bytes: a.bytes - b.bytes,
});

/** One call of `cleanup`. */
type Call = {
  /** What it could do when it started. */
  start: Room;
  /** Reads it could do by Convex's limits, and doesn't. */
  unused: number;
  /** What a pass may use before the next one gets its turn. */
  turn: Room;
  /** Nothing has been deleted yet, so no later call will have more room. */
  idle: boolean;
  /**
   * The messages it has begun on (for received mail, their inbound rows): at
   * most `MOST.messages`.
   */
  begun: Set<string>;
  /** The events still to delete of each message it has begun to delete. */
  events: Map<string, Line<Doc<"events">>>;
  now: number;
};

async function begin(ctx: MutationCtx, now: number): Promise<Call> {
  const all = await room(ctx, { unused: 0 });
  const unused = Math.max(0, all.reads - MOST.reads);
  const start = { reads: all.reads - unused, bytes: all.bytes };
  return {
    start,
    unused,
    turn: {
      reads: Math.min(TURN.reads, start.reads * TURN.share),
      bytes: Math.min(TURN.bytes, start.bytes * TURN.share),
    },
    idle: true,
    begun: new Set(),
    events: new Map(),
    now,
  };
}

/**
 * The rows of a query, read once and in order, for as long as the call goes on.
 * Looking for the next row from the start each time passes over every row that
 * the call has deleted, so its time would grow with the square of their number.
 */
type Line<T> = {
  /** The first row not yet passed, or `null` at the end. */
  first: () => Promise<T | null>;
  /** Passes that row. */
  pass: () => void;
};

function line<T>(query: AsyncIterable<T>): Line<T> {
  const rows = query[Symbol.asyncIterator]();
  let row: T | null | undefined;
  return {
    first: async () => {
      if (row === undefined) {
        const next = await rows.next();
        row = next.done ? null : next.value;
      }
      return row;
    },
    pass: () => {
      row = undefined;
    },
  };
}

/** Whether the call may work on this message, or its inbound row. */
function mayBegin(call: Call, id: string): boolean {
  if (call.begun.has(id)) return true;
  if (call.begun.size >= MOST.messages) return false;
  call.begun.add(id);
  return true;
}

/**
 * One small piece of a pass. It returns the files it deleted; `"done"` when
 * nothing was left to do; or `"full"` when what it found next is more than the
 * call may still do. Each pass goes through its rows once. A purge has two that
 * can meet the same message: see `outboundBodies`.
 */
type Pass = () => Promise<number | "done" | "full">;

/**
 * Runs the passes in turn until each is done or finds more work than fits. No
 * pass can hold another back, and what a finished one leaves goes to the rest.
 */
async function takeTurns(
  ctx: MutationCtx,
  call: Call,
  passes: Pass[],
): Promise<{ removed: number; more: boolean }> {
  let removed = 0;
  let more = false;
  let waiting = passes;
  let left = await room(ctx, call);
  while (waiting.length > 0) {
    const next: Pass[] = [];
    for (const pass of waiting) {
      const before = left;
      for (;;) {
        // The spare may go on finding out that nothing is left, no further.
        const spent = left.reads <= 0 || left.bytes <= 0;
        if (!left.canLook || (more && spent)) return { removed, more: true };
        const result = await pass();
        left = await room(ctx, call);
        if (result === "done") break;
        if (result === "full") {
          more = true;
          break;
        }
        call.idle = false;
        removed += result;
        const used = less(before, left);
        if (used.reads >= call.turn.reads || used.bytes >= call.turn.bytes) {
          next.push(pass);
          break;
        }
      }
    }
    waiting = next;
  }
  return { removed, more };
}

/**
 * Remove stored bodies and attachment files of messages older than
 * `olderThanMs`, keeping each message row and its events. Inbound mail is
 * only purged once the app has handled it (and its kept raw MIME goes with
 * it). Attachments stored but never linked to a message and older than the
 * cut-off go too. One call does no more than `MOST`, and than fits in its
 * transaction, a little of each kind in turn: when `more` is true, call it
 * again. `removed` counts stored files deleted.
 *
 * With `purge`, the rows go as well: outbound messages in a final status not
 * updated since the cut-off (with their events and attachments), handled
 * inbound rows (with the message each one stored), and orphan events. Never
 * `queued` or `sending` messages, inbound rows in any other state,
 * suppressions or unsubscribes.
 *
 * With `orphanedEventsOlderThanMs`, orphan events stored longer ago than that
 * go, with or without `purge`; with it, whichever age is shorter applies.
 *
 * A message's attachments go in one call, unless they are more than a call has
 * room for: then a part goes in each (see `attachmentsToDelete`).
 */
export const run = mutation({
  args: {
    olderThanMs: v.number(),
    purge: v.optional(v.boolean()),
    orphanedEventsOlderThanMs: v.optional(v.number()),
  },
  returns: v.object({ removed: v.number(), more: v.boolean() }),
  handler: async (ctx, { olderThanMs, purge, orphanedEventsOlderThanMs }) => {
    if (!Number.isFinite(olderThanMs) || olderThanMs < 0) {
      throw new Error("olderThanMs must be a non-negative number");
    }
    if (
      orphanedEventsOlderThanMs !== undefined &&
      (!Number.isFinite(orphanedEventsOlderThanMs) ||
        orphanedEventsOlderThanMs < 0)
    ) {
      throw new Error(
        "orphanedEventsOlderThanMs must be a non-negative number",
      );
    }
    const now = Date.now();
    const cutoff = now - olderThanMs;
    const orphanAges = [
      ...(purge ? [olderThanMs] : []),
      ...(orphanedEventsOlderThanMs === undefined
        ? []
        : [orphanedEventsOlderThanMs]),
    ];
    const call = await begin(ctx, now);
    // The passes whose steps are always small go first, so that one message
    // with very many attachments can't use the call up before they start.
    return await takeTurns(ctx, call, [
      ...(orphanAges.length > 0
        ? [orphans(ctx, call, now - Math.min(...orphanAges))]
        : []),
      looseAttachments(ctx, call, cutoff),
      // A purge takes an inbound message's bodies with its row, but may keep
      // an outbound row whose bodies are due.
      ...(purge
        ? [outboundRows(ctx, call, cutoff), inboundRows(ctx, call, cutoff)]
        : [inboundBodies(ctx, call, cutoff)]),
      outboundBodies(ctx, call, cutoff),
    ]);
  },
});

/** A pass over outbound messages in a final status, one status at a time. */
function byStatus(
  ctx: MutationCtx,
  call: Call,
  due: (status: Doc<"messages">["status"]) => AsyncIterable<Doc<"messages">>,
  each: (message: Doc<"messages">) => Promise<Taken | "full">,
  skip: (message: Doc<"messages">) => boolean = () => false,
): Pass {
  const statuses = PURGEABLE.values();
  let rows: Line<Doc<"messages">> | undefined;
  /** An earlier step took a part of the message in front. */
  let again = false;
  return async () => {
    for (;;) {
      if (!rows) {
        const status = statuses.next();
        if (status.done) return "done";
        rows = line(due(status.value));
      }
      const first = await rows.first();
      if (!first) {
        rows = undefined;
        continue;
      }
      const message = again ? await ctx.db.get(first._id) : first;
      if (!message || (!again && skip(message))) {
        again = false;
        rows.pass();
        // Nothing was deleted, but the next row is one more to read.
        if (!(await room(ctx, call)).canLook) return "full";
        continue;
      }
      if (!mayBegin(call, message._id)) return "full";
      const taken = await each(message);
      if (taken === "full") return taken;
      again = !taken.whole;
      if (taken.whole) rows.pass();
      return taken.removed;
    }
  };
}

/** A pass over the inbound rows that are due. */
function byInboundRow(
  ctx: MutationCtx,
  call: Call,
  due: AsyncIterable<Doc<"inbound">>,
  take: (message: Doc<"messages">, after: Room) => Promise<Taken | "full">,
  finish: (row: Doc<"inbound">) => Promise<void>,
): Pass {
  const rows = line(due);
  return async () => {
    const row = await rows.first();
    if (!row) return "done";
    if (!mayBegin(call, row._id)) return "full";
    const taken = await withMessage(ctx, call, row, take);
    if (taken === "full") return taken;
    if (taken.whole) {
      await finish(row);
      rows.pass();
    }
    return taken.removed;
  };
}

/**
 * The bodies of outbound messages. In a purge, `outboundRows` runs beside it:
 * a message that it has begun on is left to it, and may be gone by now.
 */
const outboundBodies = (ctx: MutationCtx, call: Call, cutoff: number): Pass =>
  byStatus(
    ctx,
    call,
    (status) =>
      ctx.db
        .query("messages")
        .withIndex("by_status_purged", (q) =>
          q
            .eq("status", status)
            .eq("bodiesPurgedAt", undefined)
            .lt("_creationTime", cutoff),
        ),
    (message) => purgeBodies(ctx, call, message),
    (message) => call.begun.has(message._id),
  );

/** Bodies and raw MIME of inbound mail, once the app has handled it. */
const inboundBodies = (ctx: MutationCtx, call: Call, cutoff: number): Pass =>
  byInboundRow(
    ctx,
    call,
    ctx.db
      .query("inbound")
      .withIndex("by_state_purged", (q) =>
        q
          .eq("state", "handled")
          .eq("purgedAt", undefined)
          .lt("_creationTime", cutoff),
      ),
    (message, after) => purgeBodies(ctx, call, message, after),
    (row) =>
      ctx.db.patch(row._id, { rawStorageId: undefined, purgedAt: call.now }),
  );

/** Attachments stored but never linked to a message. */
function looseAttachments(ctx: MutationCtx, call: Call, cutoff: number): Pass {
  const rows = line(
    ctx.db
      .query("attachments")
      .withIndex("by_message", (q) =>
        q.eq("messageId", undefined).lt("_creationTime", cutoff),
      ),
  );
  return async () => {
    let removed = 0;
    const { count, all } = await deleteSome(
      rows,
      ATTACHMENT_COST,
      await room(ctx, call),
      call.turn,
      async (row) => {
        if (await deleteAttachmentRow(ctx, row)) removed += 1;
      },
    );
    if (count === 0) return all ? "done" : "full";
    return removed;
  };
}

/** A purge's outbound rows, by the last time anything happened to each. */
const outboundRows = (ctx: MutationCtx, call: Call, cutoff: number): Pass =>
  byStatus(
    ctx,
    call,
    (status) =>
      ctx.db
        .query("messages")
        .withIndex("by_status_updatedAt", (q) =>
          q.eq("status", status).lt("updatedAt", cutoff),
        ),
    (message) => deleteMessage(ctx, call, message),
  );

/** A purge's inbound rows: those the app has handled. */
const inboundRows = (ctx: MutationCtx, call: Call, cutoff: number): Pass =>
  byInboundRow(
    ctx,
    call,
    ctx.db
      .query("inbound")
      .withIndex("by_state", (q) =>
        q.eq("state", "handled").lt("_creationTime", cutoff),
      ),
    (message, after) => deleteMessage(ctx, call, message, after),
    (row) => ctx.db.delete(row._id),
  );

/**
 * Events that match no message and were stored before `cutoff`, oldest first.
 * One may still be waiting for its send to be recorded (`adoptOrphans`): only
 * its age tells them apart, so the cut-off is the caller's to choose.
 */
function orphans(ctx: MutationCtx, call: Call, cutoff: number): Pass {
  const rows = line(
    ctx.db
      .query("events")
      .withIndex("by_orphan", (q) =>
        q.eq("orphan", true).lt("_creationTime", cutoff),
      ),
  );
  return async () => {
    const { count, all } = await deleteSome(
      rows,
      EVENT_COST,
      await room(ctx, call),
      call.turn,
      (event) => ctx.db.delete(event._id),
    );
    if (count === 0) return all ? "done" : "full";
    return 0;
  };
}

/**
 * What a step did for one message: the files it deleted, and whether that was
 * the last of the message (`whole`) or a later step goes on with it.
 */
type Taken = { removed: number; whole: boolean };

/**
 * Runs `take` on the message an inbound row stored, if any, then deletes the
 * row's raw MIME, unless the message isn't finished. The row is left to the
 * caller. A duplicate row points at a message too, but must not take one whose
 * own row is still unhandled.
 */
async function withMessage(
  ctx: MutationCtx,
  call: Call,
  row: Doc<"inbound">,
  take: (message: Doc<"messages">, after: Room) => Promise<Taken | "full">,
): Promise<Taken | "full"> {
  const after = { reads: 2, bytes: getConvexSize(row) };
  const left = less(await room(ctx, call), after);
  if (left.reads < 1 || left.bytes < LARGEST_ROW) return "full";
  const message = row.messageId ? await ctx.db.get(row.messageId) : null;
  let removed = 0;
  if (message?.inboundId === row._id) {
    const taken = await take(message, after);
    if (taken === "full" || !taken.whole) return taken;
    removed = taken.removed;
  }
  if (row.rawStorageId !== undefined) {
    await ctx.storage.delete(row.rawStorageId);
    removed += 1;
  }
  return { removed, whole: true };
}

/**
 * Deletes the next rows, each at `cost`, with what is `left`, in half a `turn`
 * at most. `all` says whether none are left; it may be false after the last.
 */
async function deleteSome<T extends Value>(
  rows: Line<T>,
  cost: Room,
  left: Room,
  turn: Room,
  remove: (row: T) => Promise<void>,
): Promise<{ count: number; all: boolean }> {
  // The first look for a row is a read.
  const most = Math.min(
    (left.reads - 1) / cost.reads,
    Math.max(1, turn.reads / 2 / cost.reads),
  );
  let count = 0;
  let bytes = 0;
  for (;;) {
    const row = await rows.first();
    if (!row) return { count, all: true };
    bytes += getConvexSize(row) * cost.bytes;
    if (count + 1 > most || bytes > left.bytes) return { count, all: false };
    await remove(row);
    rows.pass();
    count += 1;
    if (bytes >= turn.bytes / 2 || bytes + LARGEST_ROW > left.bytes) {
      return { count, all: false };
    }
  }
}

/**
 * The attachments of a message to delete in this step, leaving room for
 * `after`: all of them (`whole`) when that fits. Otherwise `"full"` if a later
 * call has room for them all, so that nothing finds a message with some of its
 * files. A message with more than a call can delete would wait for ever, and
 * everything behind it too: it gives up what fits now, and the rest later.
 */
async function attachmentsToDelete(
  ctx: MutationCtx,
  call: Call,
  message: Doc<"messages">,
  after: Room,
): Promise<{ rows: Doc<"attachments">[]; whole: boolean } | "full"> {
  const cost = ATTACHMENT_COST;
  const now = less(await room(ctx, call), after);
  if (now.reads < 1 || now.bytes < LARGEST_ROW) return "full";
  // What the message can count on once the passes before it have little left:
  // two of them take a turn and a half each at most. With `purge` or
  // `orphanedEventsOlderThanMs` there can be more, so it can wait some calls
  // longer; they have less to do each time.
  const alone = less(less(call.start, after), {
    reads: 3 * call.turn.reads,
    bytes: 3 * call.turn.bytes,
  });
  const fits = (within: Room, count: number, bytes: number) =>
    1 + count * cost.reads <= within.reads &&
    bytes * cost.bytes + LARGEST_ROW <= within.bytes;
  const rows: Doc<"attachments">[] = [];
  let count = 0;
  let bytes = 0;
  /** What reading and deleting `rows` takes. */
  let needed = 0;
  for await (const row of ctx.db
    .query("attachments")
    .withIndex("by_message", (q) => q.eq("messageId", message._id))) {
    const size = getConvexSize(row);
    count += 1;
    bytes += size;
    if (count === rows.length + 1 && fits(now, count, bytes)) {
      rows.push(row);
      needed += size * cost.bytes;
      continue;
    }
    // Not all of them fit now.
    needed += size;
    if (call.idle || !fits(alone, count, bytes)) {
      return rows.length > 0 ? { rows, whole: false } : "full";
    }
    if (needed + LARGEST_ROW > now.bytes) return "full";
  }
  return count === rows.length ? { rows, whole: true } : "full";
}

/**
 * Deletes a message's attachments and bodies, or a part when they don't fit in
 * one call, leaving room for `after`. When `whole`, the row is the caller's to
 * change or delete.
 */
async function deleteBodies(
  ctx: MutationCtx,
  call: Call,
  message: Doc<"messages">,
  after: Room,
): Promise<Taken | "full"> {
  const attachments = await attachmentsToDelete(ctx, call, message, after);
  if (attachments === "full") return attachments;
  const { rows, whole } = attachments;
  if (whole) return { removed: await deleteFiles(ctx, message, rows), whole };
  // A sent message is found by its own row, whose `bodiesPurgedAt` must stay
  // unset until the last part. The mark stops a failed one being sent again
  // with some of its files.
  if (message.direction === "outbound") {
    if (!message.bodiesPurging) {
      await ctx.db.patch(message._id, { bodiesPurging: true });
    }
    return { removed: await deleteAttachments(ctx, rows), whole };
  }
  // Received mail can be forwarded, so its bodies go with the first part: a
  // forward is then refused, not sent with some of the files. Its inbound row
  // leads the next call back to it.
  const removed = await deleteFiles(ctx, message, rows);
  await markPurged(ctx, message, call.now);
  return { removed, whole };
}

/** Records that a message's bodies are gone. */
async function markPurged(
  ctx: MutationCtx,
  message: Doc<"messages">,
  now: number,
): Promise<void> {
  if (message.bodiesPurgedAt !== undefined) return;
  await ctx.db.patch(message._id, {
    htmlStorageId: undefined,
    textStorageId: undefined,
    // A row never keeps the id of a deleted file.
    ...(message.forward
      ? {
          forward: {
            ...message.forward,
            noteTextStorageId: undefined,
            noteHtmlStorageId: undefined,
          },
        }
      : {}),
    bodiesPurgedAt: now,
    bodiesPurging: undefined,
  });
}

/** Whether `cleanup` removed a message's bodies or files, all or some. */
export const isCleaned = (message: Doc<"messages">): boolean =>
  message.bodiesPurgedAt !== undefined || message.bodiesPurging === true;

/** What finishing a message takes, once its attachments are gone. */
const toFinish = (message: Doc<"messages">, after: Room): Room => ({
  reads: after.reads + FINISH_READS,
  bytes: after.bytes + getConvexSize(message),
});

const NOTHING: Room = { reads: 0, bytes: 0 };

/** Deletes a message's files, keeping its row. */
async function purgeBodies(
  ctx: MutationCtx,
  call: Call,
  message: Doc<"messages">,
  after: Room = NOTHING,
): Promise<Taken | "full"> {
  const finish = toFinish(message, after);
  const taken = await deleteBodies(ctx, call, message, finish);
  if (taken !== "full" && taken.whole) {
    await markPurged(ctx, message, call.now);
  }
  return taken;
}

/**
 * Deletes a message with its events, attachments and bodies. One with many
 * events, or more attachments than fit, takes several steps, and its row goes
 * in the last: what was deleted by then stays deleted.
 */
async function deleteMessage(
  ctx: MutationCtx,
  call: Call,
  message: Doc<"messages">,
  after: Room = NOTHING,
): Promise<Taken | "full"> {
  const finish = toFinish(message, after);
  const left = less(await room(ctx, call), finish);
  if (left.reads < 1 || left.bytes < LARGEST_ROW) return "full";
  let events = call.events.get(message._id);
  if (!events) {
    events = line(
      ctx.db
        .query("events")
        .withIndex("by_message", (q) => q.eq("messageId", message._id)),
    );
    call.events.set(message._id, events);
  }
  const { count, all } = await deleteSome(
    events,
    EVENT_COST,
    left,
    call.turn,
    (event) => ctx.db.delete(event._id),
  );
  if (count > 0) call.idle = false;
  if (!all) return count > 0 ? { removed: 0, whole: false } : "full";
  const taken = await deleteBodies(ctx, call, message, finish);
  if (taken !== "full" && taken.whole) await ctx.db.delete(message._id);
  return taken;
}

/**
 * Deletes a message's attachments (rows and files, given as `attachments`)
 * and stored bodies, leaving its row to the caller. Returns files deleted.
 */
export async function deleteFiles(
  ctx: MutationCtx,
  message: Doc<"messages">,
  attachments: Doc<"attachments">[],
): Promise<number> {
  let removed = await deleteAttachments(ctx, attachments);
  for (const id of [
    message.htmlStorageId,
    message.textStorageId,
    message.forward?.noteTextStorageId,
    message.forward?.noteHtmlStorageId,
  ]) {
    if (id === undefined) continue;
    // A file already gone must not wedge cleanup.
    if ((await ctx.db.system.get(id)) === null) continue;
    await ctx.storage.delete(id);
    removed += 1;
  }
  return removed;
}

async function deleteAttachments(
  ctx: MutationCtx,
  rows: Doc<"attachments">[],
): Promise<number> {
  let removed = 0;
  for (const row of rows) {
    if (await deleteAttachmentRow(ctx, row)) removed += 1;
  }
  return removed;
}
