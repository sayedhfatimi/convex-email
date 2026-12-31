import { getConvexSize, type Value, v } from "convex/values";
import type { Doc } from "./_generated/dataModel.js";
import { type MutationCtx, mutation } from "./_generated/server.js";
import { deleteAttachmentRow } from "./attachments.js";

const MIB = 1024 * 1024;
/** Left for the mutation that called `cleanup`, and for what estimates miss. */
const SPARE = { reads: 256, bytes: MIB };
/**
 * The most one step may cost, a message's attachments apart (see
 * `attachmentsThatFit`). A step starts only when this much is left. Bytes
 * allow for rows of 1 MiB, the largest there can be.
 */
const STEP = { reads: 80, bytes: 8 * MIB };
/** What a pass may use before the next one gets its turn. */
const TURN = { reads: 100, bytes: MIB };
/** Rows one step deletes: events, and attachments no message holds. */
const EVENTS_PER_STEP = 50;
const LOOSE_PER_STEP = 20;
/** A step reads no further once the rows it has are this large. */
const STEP_ROWS_BYTES = MIB / 4;
/**
 * Reads to delete one attachment: its row, whether another row uses the file,
 * and the file. Its bytes are read as often: in the list, with the delete, and
 * as the other row.
 */
const ATTACHMENT_COST = 3;
/** Reads a step still needs after a message's attachments: bodies and rows. */
const AFTER_ATTACHMENTS = 10;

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
 * What this transaction can still do, the spare left out. Convex counts it, so
 * it includes whatever the calling mutation did before. A read by index, a
 * `get` and every delete (a row's or a file's) each cost one index read, which
 * is the limit `cleanup` meets first: 4,096 in one transaction. Its work reads
 * at most two documents, and writes one, for each index read.
 */
async function room(ctx: MutationCtx): Promise<Room> {
  const left = await ctx.meta.getTransactionMetrics();
  return {
    reads:
      Math.min(
        left.databaseQueries.remaining,
        left.documentsWritten.remaining,
        left.documentsRead.remaining / 2,
      ) - SPARE.reads,
    bytes:
      Math.min(left.bytesRead.remaining, left.bytesWritten.remaining) -
      SPARE.bytes,
  };
}

/**
 * One small piece of a pass. It returns the files it deleted; `"done"` when
 * nothing was left to do; or `"full"` when the next message needs more than
 * the transaction has left. It finds its work afresh each time, because
 * another pass may have deleted what it saw before.
 */
type Pass = () => Promise<number | "done" | "full">;

/**
 * Runs the passes in turn until each is done or the transaction is nearly
 * full. No pass can hold another back, and what a finished one leaves goes to
 * the rest.
 */
async function takeTurns(
  ctx: MutationCtx,
  passes: Pass[],
): Promise<{ removed: number; more: boolean }> {
  let removed = 0;
  let more = false;
  let waiting = passes;
  let left = await room(ctx);
  while (waiting.length > 0) {
    const next: Pass[] = [];
    for (const pass of waiting) {
      const start = left;
      for (;;) {
        if (left.reads < STEP.reads || left.bytes < STEP.bytes) {
          return { removed, more: true };
        }
        const result = await pass();
        left = await room(ctx);
        if (result === "done") break;
        if (result === "full") {
          more = true;
          break;
        }
        removed += result;
        if (
          start.reads - left.reads >= TURN.reads ||
          start.bytes - left.bytes >= TURN.bytes
        ) {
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
 * cut-off go too. One call does what fits in its transaction, a little of
 * each kind in turn: when `more` is true, call it again. `removed` counts
 * stored files deleted.
 *
 * With `purge`, the rows go as well: outbound messages in a final status not
 * updated since the cut-off (with their events and attachments), handled
 * inbound rows (with the message each one stored), and orphan events. Never
 * `queued` or `sending` messages, inbound rows in any other state,
 * suppressions or unsubscribes.
 *
 * With `orphanedEventsOlderThanMs`, orphan events stored longer ago than that
 * go, with or without `purge`; with it, whichever age is shorter applies.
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
    // The passes whose steps are always small go first, so that one message
    // with very many attachments can't use the call up before they start.
    return await takeTurns(ctx, [
      ...(orphanAges.length > 0
        ? [orphans(ctx, now - Math.min(...orphanAges))]
        : []),
      looseAttachments(ctx, cutoff),
      // A purge takes an inbound message's bodies with its row, but may keep
      // an outbound row whose bodies are due.
      ...(purge
        ? [outboundRows(ctx, cutoff), inboundRows(ctx, cutoff)]
        : [inboundBodies(ctx, cutoff, now)]),
      outboundBodies(ctx, cutoff, now),
    ]);
  },
});

/** A pass over outbound messages in a final status, one status at a time. */
function byStatus(
  first: (status: Doc<"messages">["status"]) => Promise<Doc<"messages"> | null>,
  each: (message: Doc<"messages">) => Promise<number | "full">,
): Pass {
  const statuses = [...PURGEABLE];
  return async () => {
    for (;;) {
      const status = statuses[0];
      if (status === undefined) return "done";
      const message = await first(status);
      if (message) return await each(message);
      statuses.shift();
    }
  };
}

const outboundBodies = (ctx: MutationCtx, cutoff: number, now: number): Pass =>
  byStatus(
    (status) =>
      ctx.db
        .query("messages")
        .withIndex("by_status_purged", (q) =>
          q
            .eq("status", status)
            .eq("bodiesPurgedAt", undefined)
            .lt("_creationTime", cutoff),
        )
        .first(),
    (message) => purgeBodies(ctx, message, now),
  );

/** Bodies and raw MIME of inbound mail, once the app has handled it. */
const inboundBodies =
  (ctx: MutationCtx, cutoff: number, now: number): Pass =>
  async () => {
    const row = await ctx.db
      .query("inbound")
      .withIndex("by_state_purged", (q) =>
        q
          .eq("state", "handled")
          .eq("purgedAt", undefined)
          .lt("_creationTime", cutoff),
      )
      .first();
    if (!row) return "done";
    let removed = 0;
    const message = await ownMessage(ctx, row);
    if (message && message.bodiesPurgedAt === undefined) {
      const n = await purgeBodies(ctx, message, now);
      if (n === "full") return n;
      removed += n;
    }
    if (row.rawStorageId !== undefined) {
      await ctx.storage.delete(row.rawStorageId);
      removed += 1;
    }
    await ctx.db.patch(row._id, { rawStorageId: undefined, purgedAt: now });
    return removed;
  };

/** Attachments stored but never linked to a message. */
const looseAttachments =
  (ctx: MutationCtx, cutoff: number): Pass =>
  async () => {
    const { rows } = await readSome(
      ctx.db
        .query("attachments")
        .withIndex("by_message", (q) =>
          q.eq("messageId", undefined).lt("_creationTime", cutoff),
        ),
      LOOSE_PER_STEP,
    );
    if (rows.length === 0) return "done";
    return await deleteAttachments(ctx, rows);
  };

/** A purge's outbound rows, by the last time anything happened to each. */
const outboundRows = (ctx: MutationCtx, cutoff: number): Pass =>
  byStatus(
    (status) =>
      ctx.db
        .query("messages")
        .withIndex("by_status_updatedAt", (q) =>
          q.eq("status", status).lt("updatedAt", cutoff),
        )
        .first(),
    async (message) => (await deleteMessage(ctx, message)).result,
  );

/** A purge's inbound rows: those the app has handled. */
const inboundRows =
  (ctx: MutationCtx, cutoff: number): Pass =>
  async () => {
    const row = await ctx.db
      .query("inbound")
      .withIndex("by_state", (q) =>
        q.eq("state", "handled").lt("_creationTime", cutoff),
      )
      .first();
    if (!row) return "done";
    let removed = 0;
    const message = await ownMessage(ctx, row);
    if (message) {
      const { result, gone } = await deleteMessage(ctx, message);
      if (!gone || result === "full") return result;
      removed += result;
    }
    if (row.rawStorageId !== undefined) {
      await ctx.storage.delete(row.rawStorageId);
      removed += 1;
    }
    await ctx.db.delete(row._id);
    return removed;
  };

/**
 * Events that match no message and were stored before `cutoff`, oldest first.
 * One may still be waiting for its send to be recorded (`adoptOrphans`): only
 * its age tells them apart, so the cut-off is the caller's to choose.
 */
const orphans =
  (ctx: MutationCtx, cutoff: number): Pass =>
  async () => {
    const { rows } = await readSome(
      ctx.db
        .query("events")
        .withIndex("by_orphan", (q) =>
          q.eq("orphan", true).lt("_creationTime", cutoff),
        ),
      EVENTS_PER_STEP,
    );
    if (rows.length === 0) return "done";
    for (const event of rows) await ctx.db.delete(event._id);
    return 0;
  };

/**
 * The message an inbound row stored, if any. A duplicate row points at a
 * message too, but must not take one whose own row is still unhandled.
 */
async function ownMessage(
  ctx: MutationCtx,
  row: Doc<"inbound">,
): Promise<Doc<"messages"> | null> {
  const message = row.messageId ? await ctx.db.get(row.messageId) : null;
  return message?.inboundId === row._id ? message : null;
}

/**
 * Reads up to `count` rows, fewer once they reach `bytes`. `all` says whether
 * that was every one.
 */
async function readSome<T extends Value>(
  query: AsyncIterable<T>,
  count: number,
  bytes: number = STEP_ROWS_BYTES,
): Promise<{ rows: T[]; all: boolean }> {
  const rows: T[] = [];
  let size = 0;
  for await (const row of query) {
    if (rows.length >= count || size >= bytes) return { rows, all: false };
    rows.push(row);
    size += getConvexSize(row);
  }
  return { rows, all: true };
}

/**
 * A message's attachments, or null when this transaction can't delete all of
 * them: they go together or wait together, so that nothing (a forward, for
 * one) finds a message with some of its files.
 */
async function attachmentsThatFit(
  ctx: MutationCtx,
  message: Doc<"messages">,
): Promise<Doc<"attachments">[] | null> {
  const left = await room(ctx);
  const { rows, all } = await readSome(
    ctx.db
      .query("attachments")
      .withIndex("by_message", (q) => q.eq("messageId", message._id)),
    (left.reads - AFTER_ATTACHMENTS) / ATTACHMENT_COST,
    (left.bytes - STEP.bytes / 2) / ATTACHMENT_COST,
  );
  return all ? rows : null;
}

/** Deletes a message's files, keeping its row. */
async function purgeBodies(
  ctx: MutationCtx,
  message: Doc<"messages">,
  now: number,
): Promise<number | "full"> {
  const attachments = await attachmentsThatFit(ctx, message);
  if (attachments === null) return "full";
  const removed = await deleteFiles(ctx, message, attachments);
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
  });
  return removed;
}

/**
 * Deletes a message with its events, attachments and bodies. One with many
 * events takes several steps, and its row goes in the last (`gone`): events
 * deleted by then stay deleted.
 */
async function deleteMessage(
  ctx: MutationCtx,
  message: Doc<"messages">,
): Promise<{ result: number | "full"; gone: boolean }> {
  const events = await readSome(
    ctx.db
      .query("events")
      .withIndex("by_message", (q) => q.eq("messageId", message._id)),
    EVENTS_PER_STEP,
  );
  for (const event of events.rows) await ctx.db.delete(event._id);
  if (!events.all) return { result: 0, gone: false };
  const attachments = await attachmentsThatFit(ctx, message);
  if (attachments === null) return { result: "full", gone: false };
  const removed = await deleteFiles(ctx, message, attachments);
  await ctx.db.delete(message._id);
  return { result: removed, gone: true };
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
