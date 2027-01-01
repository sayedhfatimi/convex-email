import { v } from "convex/values";
import {
  vDisposition,
  vEventType,
  vMessageStatus,
  vStream,
  vVerdicts,
} from "../shared/validators.js";
import { internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { action, internalQuery, query } from "./_generated/server.js";
import { vInboundProvider } from "./schema.js";

const MAX_EVENTS = 100;
const MAX_ATTACHMENTS = 100;

export const status = query({
  args: { messageId: v.id("messages") },
  returns: v.union(vMessageStatus, v.null()),
  handler: async (ctx, { messageId }) =>
    (await ctx.db.get(messageId))?.status ?? null,
});

const vMessageView = v.object({
  id: v.id("messages"),
  direction: v.union(v.literal("outbound"), v.literal("inbound")),
  provider: vInboundProvider,
  tenant: v.optional(v.string()),
  stream: vStream,
  from: v.string(),
  to: v.array(v.string()),
  cc: v.array(v.string()),
  bcc: v.array(v.string()),
  replyTo: v.array(v.string()),
  subject: v.string(),
  status: vMessageStatus,
  category: v.optional(v.string()),
  tags: v.record(v.string(), v.string()),
  rfcMessageId: v.string(),
  inReplyTo: v.optional(v.string()),
  threadId: v.string(),
  error: v.optional(v.string()),
  suppressedRecipients: v.array(v.string()),
  verdicts: v.optional(vVerdicts),
  /** URLs that serve the stored bodies; null once `cleanup` has removed them. */
  htmlUrl: v.union(v.string(), v.null()),
  textUrl: v.union(v.string(), v.null()),
  bodiesPurged: v.boolean(),
  truncated: v.boolean(),
  /** Inbound: the header block isn't written as the standard says. */
  malformedHeaders: v.optional(v.literal(true)),
  /** Inbound: the text was derived from the HTML (the sender sent no text that shows). */
  textFromHtml: v.boolean(),
  /** Outbound: the inbound message this forwards. */
  forwardOf: v.optional(v.id("messages")),
  /** Outbound: an attempt got no provider answer, so it may have been delivered. */
  deliveryAmbiguous: v.boolean(),
  /** Inbound: the tenant was taken from the outbound message it answers. */
  tenantAdopted: v.boolean(),
  attachments: v.array(
    v.object({
      id: v.id("attachments"),
      filename: v.string(),
      contentType: v.string(),
      size: v.number(),
      contentId: v.optional(v.string()),
      disposition: vDisposition,
    }),
  ),
  events: v.array(
    v.object({
      type: vEventType,
      bounceType: v.optional(
        v.union(
          v.literal("hard"),
          v.literal("soft"),
          v.literal("undetermined"),
        ),
      ),
      at: v.number(),
      detail: v.optional(v.string()),
    }),
  ),
  createdAt: v.number(),
  updatedAt: v.number(),
});

/** A message with its attachments and delivery events (never a credential). */
export const get = query({
  args: { messageId: v.id("messages") },
  returns: v.union(vMessageView, v.null()),
  handler: async (ctx, { messageId }) => {
    const m = await ctx.db.get(messageId);
    if (!m) return null;
    const attachments = await ctx.db
      .query("attachments")
      .withIndex("by_message", (q) => q.eq("messageId", messageId))
      .take(MAX_ATTACHMENTS);
    const events = await ctx.db
      .query("events")
      .withIndex("by_message", (q) => q.eq("messageId", messageId))
      .take(MAX_EVENTS);
    return {
      id: m._id,
      direction: m.direction,
      provider: m.provider,
      tenant: m.tenant,
      stream: m.stream,
      from: m.from,
      to: m.to,
      cc: m.cc,
      bcc: m.bcc,
      replyTo: m.replyTo,
      subject: m.subject,
      status: m.status,
      category: m.category,
      tags: m.tags,
      rfcMessageId: m.rfcMessageId,
      inReplyTo: m.inReplyTo,
      threadId: m.threadId,
      error: m.error,
      suppressedRecipients: m.suppressedRecipients,
      verdicts: m.verdicts,
      htmlUrl: m.htmlStorageId
        ? await ctx.storage.getUrl(m.htmlStorageId)
        : null,
      textUrl: m.textStorageId
        ? await ctx.storage.getUrl(m.textStorageId)
        : null,
      bodiesPurged: m.bodiesPurgedAt !== undefined,
      truncated: m.truncated === true,
      malformedHeaders: m.malformedHeaders,
      textFromHtml: m.textFromHtml === true,
      forwardOf: m.forward?.of,
      deliveryAmbiguous: m.deliveryAmbiguous === true,
      tenantAdopted: m.tenantAdopted === true,
      attachments: attachments.map((a) => ({
        id: a._id,
        filename: a.filename,
        contentType: a.contentType,
        size: a.size,
        contentId: a.contentId,
        disposition: a.disposition,
      })),
      events: events
        .map((e) => ({
          type: e.type,
          bounceType: e.bounceType,
          at: e.at,
          detail: e.detail,
        }))
        .sort((a, b) => a.at - b.at),
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
    };
  },
});

export const bodyIds = internalQuery({
  args: { messageId: v.id("messages") },
  returns: v.object({
    textStorageId: v.optional(v.id("_storage")),
    htmlStorageId: v.optional(v.id("_storage")),
  }),
  handler: async (ctx, { messageId }) => {
    const m = await ctx.db.get(messageId);
    return { textStorageId: m?.textStorageId, htmlStorageId: m?.htmlStorageId };
  },
});

/**
 * The text and HTML of a stored message. An action because only actions can
 * read file storage. Missing parts (never stored, or removed by `cleanup`)
 * are left out.
 */
export const body = action({
  args: { messageId: v.id("messages") },
  returns: v.object({
    text: v.optional(v.string()),
    html: v.optional(v.string()),
  }),
  handler: async (
    ctx,
    { messageId },
  ): Promise<{ text?: string; html?: string }> => {
    const ids: {
      textStorageId?: Id<"_storage">;
      htmlStorageId?: Id<"_storage">;
    } = await ctx.runQuery(internal.queries.bodyIds, { messageId });
    const read = async (id: Id<"_storage"> | undefined) => {
      if (id === undefined) return undefined;
      const blob = await ctx.storage.get(id);
      return blob ? await blob.text() : undefined;
    };
    return {
      text: await read(ids.textStorageId),
      html: await read(ids.htmlStorageId),
    };
  },
});

export const attachmentUrl = query({
  args: { attachmentId: v.id("attachments") },
  returns: v.union(v.string(), v.null()),
  handler: async (ctx, { attachmentId }) => {
    const a = await ctx.db.get(attachmentId);
    return a ? await ctx.storage.getUrl(a.storageId) : null;
  },
});
