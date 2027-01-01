import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel.js";
import { internalMutation, type MutationCtx } from "./_generated/server.js";

/**
 * Files that a run of `process` stored before the message they are for. Each is
 * noted on the inbound row at once, because a run can end with nothing recorded:
 * whatever ends it, deletes them then. `commit` hands them to the message.
 */
export const hold = internalMutation({
  args: { inboundId: v.id("inbound"), storageId: v.id("_storage") },
  handler: async (
    ctx,
    { inboundId, storageId },
  ): Promise<{ size: number; sha256: string } | null> => {
    const row = await ctx.db.get(inboundId);
    const file = await ctx.db.system.get(storageId);
    // Another run took the row, or it was purged.
    if (row?.state !== "received" || !file) return null;
    await ctx.db.patch(inboundId, {
      heldFiles: [...(row.heldFiles ?? []), storageId],
    });
    return { size: file.size, sha256: hexOf(file.sha256) };
  },
});

/** Convex has a file's hash in base64. */
const hexOf = (base64: string): string =>
  Array.from(atob(base64), (ch) =>
    ch.charCodeAt(0).toString(16).padStart(2, "0"),
  ).join("");

/** Deletes the files, but for those that are gone already. */
async function deleteFiles(
  ctx: MutationCtx,
  ids: Id<"_storage">[],
): Promise<void> {
  for (const id of ids) {
    if (await ctx.db.system.get(id)) await ctx.storage.delete(id);
  }
}

/** Deletes what is held for a row, but for the files in `used`. */
export async function dropHeld(
  ctx: MutationCtx,
  row: Doc<"inbound">,
  used: Id<"_storage">[] = [],
): Promise<void> {
  const held = row.heldFiles ?? [];
  if (held.length === 0) return;
  await deleteFiles(
    ctx,
    held.filter((id) => !used.includes(id)),
  );
  await ctx.db.patch(row._id, { heldFiles: undefined });
}

/**
 * Deletes what a run stored, unless a message has it: Convex can also say that a
 * mutation failed when it went through.
 */
export const discard = internalMutation({
  args: { inboundId: v.id("inbound"), files: v.array(v.id("_storage")) },
  handler: async (ctx, { inboundId, files }): Promise<null> => {
    const row = await ctx.db.get(inboundId);
    const message = row?.messageId ? await ctx.db.get(row.messageId) : null;
    for (const id of files) {
      if (id === message?.textStorageId || id === message?.htmlStorageId) {
        continue;
      }
      const attachment = await ctx.db
        .query("attachments")
        .withIndex("by_storageId", (q) => q.eq("storageId", id))
        .first();
      if (!attachment) await deleteFiles(ctx, [id]);
    }
    if (row?.heldFiles) {
      const heldFiles = row.heldFiles.filter((id) => !files.includes(id));
      await ctx.db.patch(inboundId, {
        heldFiles: heldFiles.length > 0 ? heldFiles : undefined,
      });
    }
    return null;
  },
});
