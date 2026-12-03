import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel.js";
import { type MutationCtx, mutation } from "./_generated/server.js";

/** Messages (and, separately, loose attachments) handled per call. */
const BATCH = 200;
/** Attachment rows deleted per call, across all messages. */
const ATTACHMENT_BUDGET = 1000;

/**
 * Outbound statuses whose bodies may go. `queued` and `sending` still need
 * theirs; `received` is inbound, which is driven from its `inbound` row.
 * Scanning these through an index (never filtering after the read) means a
 * pile of ineligible rows can never starve the rows behind them.
 */
const PURGEABLE: Doc<"messages">["status"][] = [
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

type Budget = { messages: number; attachments: number };

/**
 * Remove stored bodies and attachment files of messages older than
 * `olderThanMs`, keeping each message row and its events. Inbound mail is
 * only purged once the app has handled it (and its kept raw MIME goes with
 * it). Attachments stored but never linked to a message and older than the
 * cut-off go too. Bounded per call: when `more` is true, call it again.
 * `removed` counts stored files deleted.
 */
export const run = mutation({
  args: { olderThanMs: v.number() },
  returns: v.object({ removed: v.number(), more: v.boolean() }),
  handler: async (ctx, { olderThanMs }) => {
    if (!Number.isFinite(olderThanMs) || olderThanMs < 0) {
      throw new Error("olderThanMs must be a non-negative number");
    }
    const now = Date.now();
    const cutoff = now - olderThanMs;
    const budget: Budget = { messages: BATCH, attachments: ATTACHMENT_BUDGET };
    let removed = 0;
    let more = false;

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

    return { removed, more };
  },
});

/** Returns files deleted, or null when the attachment budget is out. */
async function purgeMessage(
  ctx: MutationCtx,
  message: Doc<"messages">,
  now: number,
  budget: Budget,
): Promise<number | null> {
  const attachments = await ctx.db
    .query("attachments")
    .withIndex("by_message", (q) => q.eq("messageId", message._id))
    .take(budget.attachments + 1);
  if (attachments.length > budget.attachments) return null;
  budget.attachments -= attachments.length;
  let removed = await deleteAttachments(ctx, attachments);
  for (const id of [message.htmlStorageId, message.textStorageId]) {
    if (id === undefined) continue;
    await ctx.storage.delete(id);
    removed += 1;
  }
  await ctx.db.patch(message._id, {
    htmlStorageId: undefined,
    textStorageId: undefined,
    bodiesPurgedAt: now,
  });
  budget.messages -= 1;
  return removed;
}

async function deleteAttachments(
  ctx: MutationCtx,
  rows: Doc<"attachments">[],
): Promise<number> {
  for (const row of rows) {
    await ctx.storage.delete(row.storageId);
    await ctx.db.delete(row._id);
  }
  return rows.length;
}
