import { v } from "convex/values";
import { storableType } from "../shared/fileType.js";
import type { StoredFile } from "../shared/largeMime.js";
import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import {
  type ActionCtx,
  internalMutation,
  type MutationCtx,
} from "./_generated/server.js";
import { errorText, runOrSchedule } from "./runOrSchedule.js";

/** A run that dies leaves no more files than this, and one call notes as many. */
const GROUP = 10;

/** Nothing is wrong with the mail: a later try may store the file. */
export class NotStored extends Error {}

/**
 * The files that one run of `process` stores, and how they are removed again. A
 * sender can write anything as the type of one, and Convex doesn't take all that:
 * then it is stored without, and the message alone has what the mail said.
 *
 * One that can't be stored ends the run, which is tried again later. In the last
 * try it is left out when it is refused twice while others aren't, so that it
 * never keeps the rest of its mail from the app.
 */
export class RunFiles {
  /** Those that the row holds for this run. */
  readonly held: Id<"_storage">[] = [];
  private readonly stored: Id<"_storage">[] = [];

  constructor(
    private readonly ctx: ActionCtx,
    private readonly inboundId: Id<"inbound">,
    private readonly isLastTry: boolean,
  ) {}

  /** Stores one and has the row hold it; null: it was left out. */
  async store(file: Blob): Promise<StoredFile | null> {
    const storageId = await this.put(file);
    if (!storageId) return null;
    const [info] = await this.hold([storageId]);
    if (!info) throw new Error("the stored file is gone");
    return { storageId, ...info };
  }

  /**
   * Stores all of them. What it returns has the id of each where the file stood,
   * null for one that was left out and undefined where there was none. The row
   * holds them but for the last few, which go to the message with the next call.
   */
  async storeAll(
    files: ({ data: BlobPart; type: string } | undefined)[],
  ): Promise<(Id<"_storage"> | null | undefined)[]> {
    const ids: (Id<"_storage"> | null | undefined)[] = [];
    let free: Id<"_storage">[] = [];
    for (const file of files) {
      if (file && free.length === GROUP) {
        await this.hold(free);
        free = [];
      }
      const id = file && (await this.put(new Blob([file.data], file)));
      if (id) free.push(id);
      ids.push(id);
    }
    return ids;
  }

  /** Removes them all, unless a message has them. */
  async discard(): Promise<void> {
    if (this.stored.length === 0) return;
    try {
      await runOrSchedule(this.ctx, internal.held.discard, {
        inboundId: this.inboundId,
        files: this.stored,
      });
    } catch (e) {
      // How the run ended still has to be recorded.
      console.error(
        `[convex-email] files of inbound mail ${this.inboundId} were not removed: ${errorText(e)}`,
      );
    }
  }

  private async put(file: Blob): Promise<Id<"_storage"> | null> {
    const why = (e: unknown) => `a file can't be stored: ${errorText(e)}`;
    try {
      return await this.putOnce(file);
    } catch (e) {
      if (!this.isLastTry || !(await this.canStore())) {
        throw new NotStored(why(e));
      }
    }
    // Storage works, but it may not have a moment ago: then the file is fine.
    try {
      return await this.putOnce(file);
    } catch (e) {
      console.error(
        `[convex-email] inbound mail ${this.inboundId}: left out of it, as ${why(e)}`,
      );
      return null;
    }
  }

  private async putOnce(file: Blob): Promise<Id<"_storage">> {
    const id = await this.putWithType(file);
    this.stored.push(id);
    return id;
  }

  private async putWithType(file: Blob): Promise<Id<"_storage">> {
    const { storage } = this.ctx;
    const type = storableType(file.type);
    if (type !== "") {
      try {
        return await storage.store(file);
      } catch (e) {
        // What is wrong with the file, or only for now, isn't the type's fault.
        if (!this.isLastTry && !/mime|type/i.test(errorText(e))) throw e;
        console.warn(
          `[convex-email] a file of type ${type} is stored without it: ${errorText(e)}`,
        );
      }
    }
    return await storage.store(new Blob([file]));
  }

  /** Whether storage takes files at all now. Else the whole mail has to wait. */
  private async canStore(): Promise<boolean> {
    try {
      const { storage } = this.ctx;
      await storage.delete(await storage.store(new Blob(["-"])));
      return true;
    } catch {
      return false;
    }
  }

  private async hold(storageIds: Id<"_storage">[]) {
    const infos = await this.ctx.runMutation(internal.held.hold, {
      inboundId: this.inboundId,
      storageIds,
    });
    if (!infos) throw new Error("the message is no longer waited for");
    this.held.push(...storageIds);
    return infos;
  }
}

/**
 * Files that a run of `process` stored before the message they are for. They are
 * noted on the inbound row, because a run can end with nothing recorded: whatever
 * ends it, deletes them then. `commit` hands them to the message.
 */
export const hold = internalMutation({
  args: { inboundId: v.id("inbound"), storageIds: v.array(v.id("_storage")) },
  handler: async (
    ctx,
    { inboundId, storageIds },
  ): Promise<{ size: number; sha256: string }[] | null> => {
    const row = await ctx.db.get(inboundId);
    // Another run took the row, or it was purged.
    if (row?.state !== "received") return null;
    const infos: { size: number; sha256: string }[] = [];
    for (const id of storageIds) {
      const file = await ctx.db.system.get(id);
      if (!file) return null;
      infos.push({ size: file.size, sha256: hexOf(file.sha256) });
    }
    await ctx.db.patch(inboundId, {
      heldFiles: [...(row.heldFiles ?? []), ...storageIds],
    });
    return infos;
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
  used: (Id<"_storage"> | undefined)[] = [],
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
