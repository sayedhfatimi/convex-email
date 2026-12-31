import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel.js";
import { type MutationCtx, mutation } from "./_generated/server.js";
import { deleteAttachmentRow } from "./attachments.js";

/** Messages (and, separately, loose attachments) handled per call. */
const BATCH = 200;
/** Attachment rows deleted per call, across all messages. */
const ATTACHMENT_BUDGET = 1000;
/** Events deleted per call, across purged messages and orphans. */
const EVENT_BUDGET = 1000;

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

export type Budget = { messages: number; attachments: number; events: number };

/**
 * Remove stored bodies and attachment files of messages older than
 * `olderThanMs`, keeping each message row and its events. Inbound mail is
 * only purged once the app has handled it (and its kept raw MIME goes with
 * it). Attachments stored but never linked to a message and older than the
 * cut-off go too. Bounded per call: when `more` is true, call it again.
 * `removed` counts stored files deleted.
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
    const budget: Budget = {
      messages: BATCH,
      attachments: ATTACHMENT_BUDGET,
      events: EVENT_BUDGET,
    };
    let removed = 0;
    let more = false;

    // First, so that no backlog of messages can hold these events back.
    if (orphanedEventsOlderThanMs !== undefined) {
      more = await deleteOrphans(ctx, now - orphanedEventsOlderThanMs, budget);
    }

    // Outbound.
    let stop = false;
    for (const status of PURGEABLE) {
      const limit = budget.messages;
      if (limit <= 0) {
        more = true;
        break;
      }
      const rows = await ctx.db
        .query("messages")
        .withIndex("by_status_purged", (q) =>
          q
            .eq("status", status)
            .eq("bodiesPurgedAt", undefined)
            .lt("_creationTime", cutoff),
        )
        .take(limit + 1);
      if (rows.length > limit) more = true;
      for (const message of rows.slice(0, limit)) {
        const n = await purgeMessage(ctx, message, now, budget);
        if (n === null) {
          stop = true;
          more = true;
          break;
        }
        removed += n;
      }
      if (stop) break;
    }

    // The inbound pass is skipped when outbound spent the whole budget, so
    // there may be work left even if no outbound status said so.
    if (budget.messages <= 0) more = true;

    // Inbound, once the app has handled it.
    const inboundLimit = budget.messages;
    if (!stop && inboundLimit > 0) {
      const rows = await ctx.db
        .query("inbound")
        .withIndex("by_state_purged", (q) =>
          q
            .eq("state", "handled")
            .eq("purgedAt", undefined)
            .lt("_creationTime", cutoff),
        )
        .take(inboundLimit + 1);
      if (rows.length > inboundLimit) more = true;
      for (const row of rows.slice(0, inboundLimit)) {
        const message = row.messageId ? await ctx.db.get(row.messageId) : null;
        // Only the row that created the message may purge it: a `handled`
        // duplicate must not take the bodies of an original still unhandled.
        if (
          message &&
          message.inboundId === row._id &&
          message.bodiesPurgedAt === undefined
        ) {
          const n = await purgeMessage(ctx, message, now, budget);
          if (n === null) {
            stop = true;
            more = true;
            break;
          }
          removed += n;
        }
        if (row.rawStorageId !== undefined) {
          await ctx.storage.delete(row.rawStorageId);
          removed += 1;
        }
        await ctx.db.patch(row._id, { rawStorageId: undefined, purgedAt: now });
      }
    }

    const looseLimit = Math.min(BATCH, Math.max(budget.attachments, 0));
    const loose = await ctx.db
      .query("attachments")
      .withIndex("by_message", (q) =>
        q.eq("messageId", undefined).lt("_creationTime", cutoff),
      )
      .take(looseLimit + 1);
    if (loose.length > looseLimit) more = true;
    removed += await deleteAttachments(ctx, loose.slice(0, looseLimit));

    if (purge) {
      // Only on a budget the passes above left intact; otherwise the next
      // call gets to it.
      if (!stop && budget.messages > 0 && budget.attachments > 0) {
        const r = await purgeRows(ctx, cutoff, budget);
        removed += r.removed;
        if (r.more) more = true;
      } else {
        more = true;
      }
    }

    return { removed, more };
  },
});

/**
 * The purge passes, in order: final outbound messages, handled inbound
 * rows, orphan events. A pass that runs out of budget mid-way ends the
 * purge for this call.
 */
async function purgeRows(
  ctx: MutationCtx,
  cutoff: number,
  budget: Budget,
): Promise<{ removed: number; more: boolean }> {
  let removed = 0;
  let more = false;

  // Outbound, by the last time anything happened to the message.
  for (const status of PURGEABLE) {
    const limit = budget.messages;
    if (limit <= 0) {
      more = true;
      break;
    }
    const rows = await ctx.db
      .query("messages")
      .withIndex("by_status_updatedAt", (q) =>
        q.eq("status", status).lt("updatedAt", cutoff),
      )
      .take(limit + 1);
    if (rows.length > limit) more = true;
    for (const message of rows.slice(0, limit)) {
      const n = await deleteMessage(ctx, message, budget);
      if (n === null) return { removed, more: true };
      removed += n;
    }
  }

  // Inbound the app has handled. A duplicate row deletes only itself: the
  // message belongs to the row that stored it.
  const inboundLimit = budget.messages;
  if (inboundLimit <= 0) return { removed, more: true };
  const inbound = await ctx.db
    .query("inbound")
    .withIndex("by_state", (q) =>
      q.eq("state", "handled").lt("_creationTime", cutoff),
    )
    .take(inboundLimit + 1);
  if (inbound.length > inboundLimit) more = true;
  for (const row of inbound.slice(0, inboundLimit)) {
    const message = row.messageId ? await ctx.db.get(row.messageId) : null;
    if (message && message.inboundId === row._id) {
      const n = await deleteMessage(ctx, message, budget);
      if (n === null) return { removed, more: true };
      removed += n;
    }
    if (row.rawStorageId !== undefined) {
      await ctx.storage.delete(row.rawStorageId);
      removed += 1;
    }
    await ctx.db.delete(row._id);
  }

  // Orphan events, with what is left of the event budget.
  if (await deleteOrphans(ctx, cutoff, budget)) more = true;

  return { removed, more };
}

/**
 * Deletes events that match no message and were stored before `cutoff`,
 * oldest first, within the event budget. Returns whether any are left. One
 * may still be waiting for its send to be recorded (`adoptOrphans`): only its
 * age tells them apart, so the cut-off is the caller's to choose.
 */
async function deleteOrphans(
  ctx: MutationCtx,
  cutoff: number,
  budget: Budget,
): Promise<boolean> {
  const limit = budget.events;
  const orphans = await ctx.db
    .query("events")
    .withIndex("by_orphan", (q) =>
      q.eq("orphan", true).lt("_creationTime", cutoff),
    )
    .take(limit + 1);
  const due = orphans.slice(0, limit);
  for (const event of due) await ctx.db.delete(event._id);
  budget.events -= due.length;
  return orphans.length > limit;
}

/** Returns files deleted, or null when the attachment budget is out. */
async function purgeMessage(
  ctx: MutationCtx,
  message: Doc<"messages">,
  now: number,
  budget: Budget,
): Promise<number | null> {
  const removed = await deleteFiles(ctx, message, budget);
  if (removed === null) return null;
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
  budget.messages -= 1;
  return removed;
}

/**
 * Deletes a message with its events, attachments and bodies. Returns files
 * deleted, or null when a budget runs out: events deleted by then stay
 * deleted, and the row stays for the next call.
 */
export async function deleteMessage(
  ctx: MutationCtx,
  message: Doc<"messages">,
  budget: Budget,
): Promise<number | null> {
  const events = await ctx.db
    .query("events")
    .withIndex("by_message", (q) => q.eq("messageId", message._id))
    .take(budget.events + 1);
  for (const event of events.slice(0, budget.events)) {
    await ctx.db.delete(event._id);
  }
  if (events.length > budget.events) {
    budget.events = 0;
    return null;
  }
  budget.events -= events.length;
  const removed = await deleteFiles(ctx, message, budget);
  if (removed === null) return null;
  await ctx.db.delete(message._id);
  budget.messages -= 1;
  return removed;
}

/**
 * Deletes a message's attachments (rows and files) and stored bodies,
 * leaving the row to the caller. Returns files deleted, or null, with
 * nothing deleted, when the attachment budget is out.
 */
async function deleteFiles(
  ctx: MutationCtx,
  message: Doc<"messages">,
  budget: Budget,
): Promise<number | null> {
  const attachments = await ctx.db
    .query("attachments")
    .withIndex("by_message", (q) => q.eq("messageId", message._id))
    .take(budget.attachments + 1);
  if (attachments.length > budget.attachments) return null;
  budget.attachments -= attachments.length;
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
