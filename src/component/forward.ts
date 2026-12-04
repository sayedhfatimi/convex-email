import { v } from "convex/values";
import { getAdapter } from "../adapters/index.js";
import {
  forwardHeaderBlock,
  forwardSubject,
  originalFromRow,
} from "../shared/forward.js";
import { vRuntimeConfig, vStream } from "../shared/validators.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import { type MutationCtx, mutation } from "./_generated/server.js";
import { upsertConfig } from "./config.js";
import {
  enqueueMessage,
  type ForwardPlan,
  findIdempotent,
  type SendInput,
  vEnqueueResult,
} from "./send.js";

const addressList = v.union(v.string(), v.array(v.string()));

export const vForwardInput = v.object({
  /** The component message id of an inbound message. */
  inbound: v.id("messages"),
  from: v.string(),
  to: addressList,
  cc: v.optional(addressList),
  bcc: v.optional(addressList),
  replyTo: v.optional(addressList),
  subject: v.optional(v.string()),
  note: v.optional(
    v.object({ text: v.optional(v.string()), html: v.optional(v.string()) }),
  ),
  attachments: v.optional(v.boolean()),
  category: v.optional(v.string()),
  tags: v.optional(v.record(v.string(), v.string())),
  tenant: v.optional(v.string()),
  idempotencyKey: v.optional(v.string()),
  stream: v.optional(vStream),
});

/** Room for the omitted-files list and the HTML markup around the block. */
const COMPOSE_ALLOWANCE = 16 * 1024;

const bytes = (s: string | undefined) =>
  s === undefined ? 0 : new TextEncoder().encode(s).byteLength;

async function blobSize(
  ctx: MutationCtx,
  id: Id<"_storage"> | undefined,
): Promise<number> {
  if (id === undefined) return 0;
  return (await ctx.db.system.get("_storage", id))?.size ?? 0;
}

/**
 * Queue a forward of an inbound message as a normal send: test mode,
 * suppression, the category rule, idempotency and stream lanes all apply.
 * The bodies are composed at delivery; the original's files are attached by
 * reference, in order, while they fit the provider's limits, and the rest are
 * listed in `forward.omitted`.
 */
export const enqueue = mutation({
  args: { config: vRuntimeConfig, forward: vForwardInput },
  returns: vEnqueueResult,
  handler: async (ctx, { config, forward }) => {
    const tenant = forward.tenant ?? config.defaultTenant;

    // An idempotent replay returns the first forward before anything else.
    const seen = await findIdempotent(ctx, tenant, forward.idempotencyKey);
    if (seen) {
      await upsertConfig(ctx, config);
      return { messageId: seen._id, status: seen.status, deduplicated: true };
    }

    const row = await ctx.db.get(forward.inbound);
    if (!row) throw new Error("forward: no such message");
    if (row.direction !== "inbound") {
      throw new Error("forward: only an inbound message can be forwarded");
    }
    if (row.tenant !== tenant) {
      throw new Error("forward: message belongs to another tenant");
    }
    if (row.bodiesPurgedAt !== undefined) {
      throw new Error("forward: the original's body was removed by cleanup");
    }

    const block = forwardHeaderBlock(originalFromRow(row));
    const bodyBytes =
      (await blobSize(ctx, row.textStorageId)) +
      (await blobSize(ctx, row.htmlStorageId)) +
      bytes(forward.note?.text) +
      bytes(forward.note?.html) +
      2 * bytes(block) +
      COMPOSE_ALLOWANCE;

    const copies: Doc<"attachments">[] = [];
    const omitted: { filename: string; size: number }[] = [];
    if (forward.attachments !== false) {
      const caps = getAdapter(config.sendVia).capabilities;
      const files = await ctx.db
        .query("attachments")
        .withIndex("by_message", (q) => q.eq("messageId", row._id))
        .collect();
      let total = bodyBytes;
      // Keep scanning past a file that does not fit: a later one may.
      for (const file of files) {
        if (
          file.size <= caps.maxAttachmentBytes &&
          total + file.size <= caps.maxMessageBytes
        ) {
          copies.push(file);
          total += file.size;
        } else {
          omitted.push({ filename: file.filename, size: file.size });
        }
      }
    }

    const input: SendInput = {
      from: forward.from,
      to: forward.to,
      cc: forward.cc,
      bcc: forward.bcc,
      replyTo:
        forward.replyTo ?? (row.replyTo.length > 0 ? row.replyTo : [row.from]),
      subject: forward.subject ?? forwardSubject(row.subject),
      category: forward.category,
      tags: forward.tags,
      tenant: forward.tenant,
      idempotencyKey: forward.idempotencyKey,
      stream: forward.stream,
    };
    const plan: ForwardPlan = {
      of: row._id,
      bodyBytes,
      copies,
      omitted,
      note: forward.note,
    };
    return await enqueueMessage(ctx, config, input, plan);
  },
});
