import { v } from "convex/values";
import { getAdapter } from "../adapters/index.js";
import { parseAddressList } from "../shared/address.js";
import {
  forwardHeaderBlock,
  forwardSubject,
  type OmittedFile,
  originalFromRow,
  refusedType,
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
  validAddress,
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

/**
 * Room for the HTML markup around the block and the note, and for the
 * headings of the lists of omitted files: a few hundred bytes in all.
 */
const MARKUP_ALLOWANCE = 4 * 1024;
/** Per omitted file, beyond its escaped name: the size and the list markup. */
const OMITTED_LINE = 64;

/**
 * The original's stored address that a default Reply-To may use: parsed as
 * `send` will parse it, and only when it passes `send`'s address rule (a
 * stranger's header may hold anything).
 */
function usable(stored: string): string | undefined {
  const parsed = parseAddressList(stored);
  const only = parsed.length === 1 ? parsed[0]?.address : undefined;
  return only !== undefined && validAddress(only) ? only : undefined;
}

/** Reply-To when the caller gives none: the original's, else its From. */
function defaultReplyTo(row: Doc<"messages">): string[] {
  const replyTo = row.replyTo.flatMap((a) => usable(a) ?? []);
  if (replyTo.length > 0) return replyTo;
  const from = usable(row.from);
  return from === undefined ? [] : [from];
}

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
 * listed in `forward.omitted`, as are files of a type the provider refuses.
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
    // Another tenant's message reads as a missing one, before any other
    // check, so the error never tells a caller that an id exists elsewhere.
    if (!row || row.tenant !== tenant) {
      throw new Error("forward: no such message");
    }
    if (row.direction !== "inbound") {
      throw new Error("forward: only an inbound message can be forwarded");
    }
    if (row.bodiesPurgedAt !== undefined) {
      throw new Error("forward: the original's body was removed by cleanup");
    }

    const caps = getAdapter(config.sendVia).capabilities;
    const files =
      forward.attachments === false
        ? []
        : await ctx.db
            .query("attachments")
            .withIndex("by_message", (q) => q.eq("messageId", row._id))
            .collect();
    const block = forwardHeaderBlock(originalFromRow(row));
    // Every file could end up in the omitted list, in both parts, with its
    // name escaped for HTML (at most 6 bytes per byte, as in `&quot;`).
    const listBytes = files.reduce(
      (n, f) => n + 2 * (6 * bytes(f.filename) + OMITTED_LINE),
      0,
    );
    const textBytes = await blobSize(ctx, row.textStorageId);
    const originalHtml = row.htmlStorageId !== undefined;
    const noteText = forward.note?.text;
    const noteHtml = forward.note?.html;
    // `composeForward` builds an HTML part when the note or the original has
    // HTML. Then a text original with no HTML of its own appears again, in a
    // `<pre>`, and a text note with no HTML note appears again in a `<p>`,
    // each escaped (at most 6 bytes per byte). The header block is in the
    // text part as it is and, when there is an HTML part, escaped there too.
    const hasHtmlPart = originalHtml || !!noteHtml;
    const escapedCopies = hasHtmlPart && !originalHtml ? 6 * textBytes : 0;
    const escapedNote = hasHtmlPart && !noteHtml ? 6 * bytes(noteText) : 0;
    const bodyBytes =
      textBytes +
      (await blobSize(ctx, row.htmlStorageId)) +
      bytes(noteText) +
      bytes(noteHtml) +
      escapedCopies +
      escapedNote +
      bytes(block) +
      (hasHtmlPart ? 6 * bytes(block) : 0) +
      listBytes +
      MARKUP_ALLOWANCE;
    if (bodyBytes > caps.maxMessageBytes) {
      throw new Error(
        `forward: the original message is too large to forward (${bodyBytes} bytes; ${config.sendVia} allows ${caps.maxMessageBytes})`,
      );
    }

    const copies: Doc<"attachments">[] = [];
    const omitted: OmittedFile[] = [];
    let total = bodyBytes;
    // Keep scanning past a file that does not fit: a later one may.
    for (const file of files) {
      // The provider would reject the whole message for this file, so it is
      // left off whatever its size (and takes none of the message's room).
      if (refusedType(file.filename, caps.refusedExtensions)) {
        omitted.push({
          filename: file.filename,
          size: file.size,
          reason: "type",
        });
      } else if (
        file.size <= caps.maxAttachmentBytes &&
        total + file.size <= caps.maxMessageBytes
      ) {
        copies.push(file);
        total += file.size;
      } else {
        omitted.push({ filename: file.filename, size: file.size });
      }
    }

    const input: SendInput = {
      from: forward.from,
      to: forward.to,
      cc: forward.cc,
      bcc: forward.bcc,
      // Defaults come from a stranger's message, so they are made safe;
      // what the caller passes is validated as strictly as `send`.
      replyTo: forward.replyTo ?? defaultReplyTo(row),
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
