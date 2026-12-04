import { v } from "convex/values";
import { vDisposition } from "../shared/validators.js";
import type { Doc } from "./_generated/dataModel.js";
import { type MutationCtx, mutation } from "./_generated/server.js";

/**
 * Delete an attachment row, and its file only when no other row uses it: a
 * forward's rows point at the same file as the original's. Returns whether
 * the file was deleted.
 */
export async function deleteAttachmentRow(
  ctx: MutationCtx,
  row: Doc<"attachments">,
): Promise<boolean> {
  await ctx.db.delete(row._id);
  const other = await ctx.db
    .query("attachments")
    .withIndex("by_storageId", (q) => q.eq("storageId", row.storageId))
    .first();
  if (other) return false;
  await ctx.storage.delete(row.storageId);
  return true;
}

/** Store bytes in component file storage and register them as an attachment. */
export const store = mutation({
  args: {
    bytes: v.bytes(),
    filename: v.string(),
    contentType: v.string(),
    contentId: v.optional(v.string()),
    disposition: v.optional(vDisposition),
    tenant: v.optional(v.string()),
  },
  returns: v.id("attachments"),
  handler: async (ctx, args) => {
    const storageId = await ctx.storage.store(
      new Blob([args.bytes], { type: args.contentType }),
    );
    return await ctx.db.insert("attachments", {
      storageId,
      filename: args.filename,
      contentType: args.contentType,
      size: args.bytes.byteLength,
      tenant: args.tenant,
      contentId: args.contentId,
      disposition: args.disposition ?? "attachment",
    });
  },
});

/** A one-time upload URL for bytes the app would rather not pass through a mutation. */
export const uploadUrl = mutation({
  args: {},
  returns: v.string(),
  handler: async (ctx) => await ctx.storage.generateUploadUrl(),
});

/** Register a file uploaded through `uploadUrl`. */
export const register = mutation({
  args: {
    storageId: v.id("_storage"),
    filename: v.string(),
    contentType: v.optional(v.string()),
    contentId: v.optional(v.string()),
    disposition: v.optional(vDisposition),
    tenant: v.optional(v.string()),
  },
  returns: v.id("attachments"),
  handler: async (ctx, args) => {
    const meta = await ctx.db.system.get("_storage", args.storageId);
    if (!meta) throw new Error("attachment: no such stored file");
    const taken = await ctx.db
      .query("attachments")
      .withIndex("by_storageId", (q) => q.eq("storageId", args.storageId))
      .first();
    if (taken) throw new Error("attachment: stored file already registered");
    return await ctx.db.insert("attachments", {
      storageId: args.storageId,
      filename: args.filename,
      contentType:
        args.contentType ?? meta.contentType ?? "application/octet-stream",
      size: meta.size,
      tenant: args.tenant,
      contentId: args.contentId,
      disposition: args.disposition ?? "attachment",
    });
  },
});
