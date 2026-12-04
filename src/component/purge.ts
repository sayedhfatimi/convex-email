import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel.js";
import { type MutationCtx, mutation } from "./_generated/server.js";
import { deleteMessage } from "./cleanup.js";
import { getConfig } from "./config.js";

const PURGED = "purged";

const isTombstone = (row: Doc<"inbound">) =>
  row.state === "handled" &&
  row.appNote === PURGED &&
  row.purgedAt !== undefined &&
  row.messageId === undefined;

/**
 * Reduce an inbound row to what makes a redelivery of the same notification
 * a no-op (`provider`, `providerId`, and the tenant the notification came
 * with: none for an adopted tenant), deleting its raw MIME. It is
 * left `handled`, so the pipeline and retries leave it alone and `cleanup`'s
 * purge deletes it later. Returns whether the row changed.
 */
async function tombstone(
  ctx: MutationCtx,
  row: Doc<"inbound">,
  now: number,
): Promise<boolean> {
  if (isTombstone(row)) return false;
  if (
    row.rawStorageId !== undefined &&
    (await ctx.db.system.get(row.rawStorageId)) !== null
  ) {
    await ctx.storage.delete(row.rawStorageId);
  }
  await ctx.db.replace(row._id, {
    provider: row.provider,
    ...(row.providerId === undefined ? {} : { providerId: row.providerId }),
    // Adopted mail arrived with no tenant, and its redelivery will too.
    ...(row.tenant === undefined || row.tenantAdopted
      ? {}
      : { tenant: row.tenant }),
    state: "handled",
    appNote: PURGED,
    purgedAt: now,
  });
  return true;
}

/**
 * What `id` names in `scope`: an inbound message (given its id, or the id of
 * the row that stored it), or an inbound row with no message of its own.
 */
async function resolve(
  ctx: MutationCtx,
  id: string,
  scope: string | undefined,
): Promise<{ message: Doc<"messages"> } | { row: Doc<"inbound"> } | null> {
  const messageId = ctx.db.normalizeId("messages", id);
  if (messageId) {
    const message = await ctx.db.get(messageId);
    if (message?.direction !== "inbound" || message.tenant !== scope) {
      return null;
    }
    return { message };
  }
  const inboundId = ctx.db.normalizeId("inbound", id);
  const row = inboundId ? await ctx.db.get(inboundId) : null;
  if (!row || row.tenant !== scope) return null;
  const message = row.messageId ? await ctx.db.get(row.messageId) : null;
  // Only the row that stored the message may take it with it.
  return message?.inboundId === row._id ? { message } : { row };
}

/**
 * Remove one inbound message now. `id` is the message's id or the id of its
 * inbound row. A message goes with its events, attachments and stored
 * bodies (a file a forward shares stays), and every inbound row pointing at
 * it becomes a tombstone. A row with no message of its own (received,
 * failed, or a duplicate) becomes a tombstone and nothing else changes: a
 * duplicate's message belongs to the row that stored it.
 *
 * `purged: false` whenever there was nothing of it in this tenant: unknown,
 * malformed, already purged, outbound, or another tenant's. The caller must
 * authorize the request; the component cannot.
 */
export const inbound = mutation({
  args: { id: v.string(), tenant: v.optional(v.string()) },
  returns: v.object({ purged: v.boolean() }),
  handler: async (ctx, args) => {
    const scope = args.tenant ?? (await getConfig(ctx))?.defaultTenant;
    const found = await resolve(ctx, args.id, scope);
    if (!found) return { purged: false };
    const now = Date.now();
    if ("row" in found) {
      return { purged: await tombstone(ctx, found.row, now) };
    }

    const { message } = found;
    const rows = await ctx.db
      .query("inbound")
      .withIndex("by_messageId", (q) => q.eq("messageId", message._id))
      .collect();
    const own = message.inboundId;
    if (own !== undefined && !rows.some((r) => r._id === own)) {
      const row = await ctx.db.get(own);
      if (row) rows.push(row);
    }
    // Inbound mail holds at most 100 attachments: this budget always suffices.
    const deleted = await deleteMessage(ctx, message, {
      messages: 1,
      attachments: 1000,
      events: 1000,
    });
    if (deleted === null) throw new Error("inbound message too large to purge");
    for (const row of rows) await tombstone(ctx, row, now);
    return { purged: true };
  },
});
