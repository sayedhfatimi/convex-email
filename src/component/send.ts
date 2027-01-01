import { type Infer, v } from "convex/values";
import { getAdapter } from "../adapters/index.js";
import {
  domainOf,
  normalizeAddress,
  parseAddressList,
} from "../shared/address.js";
import { hasControl, noControl } from "../shared/control.js";
import { type OmittedFile, oneLine } from "../shared/forward.js";
import { buildReferences, generateMessageId } from "../shared/threading.js";
import type { MessageStatus, RuntimeConfig } from "../shared/types.js";
import {
  vMessageStatus,
  vRuntimeConfig,
  vStream,
} from "../shared/validators.js";
import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import { type MutationCtx, mutation } from "./_generated/server.js";
import { findCited, Room } from "./byMessageId.js";
import { isCleaned } from "./cleanup.js";
import { getConfig, upsertConfig } from "./config.js";
import { enqueueDelivery } from "./deliver.js";
import { isSuppressed, isUnsubscribed } from "./suppression.js";

const TAG_VALUE = /^[A-Za-z0-9_-]{1,256}$/;
const TAG_KEY = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
/** The component sets these; an app-supplied copy would corrupt threading or unsubscribe. */
const HEADER_NAME = /^[!-9;-~]+$/;
const RESERVED_HEADERS = new Set([
  "from",
  "to",
  "cc",
  "bcc",
  "sender",
  "reply-to",
  "subject",
  "date",
  "return-path",
  "mime-version",
  "message-id",
  "in-reply-to",
  "references",
  "list-unsubscribe",
  "list-unsubscribe-post",
]);

export const vSendInput = v.object({
  from: v.string(),
  to: v.union(v.string(), v.array(v.string())),
  cc: v.optional(v.union(v.string(), v.array(v.string()))),
  bcc: v.optional(v.union(v.string(), v.array(v.string()))),
  replyTo: v.optional(v.union(v.string(), v.array(v.string()))),
  subject: v.string(),
  html: v.optional(v.string()),
  text: v.optional(v.string()),
  attachments: v.optional(v.array(v.id("attachments"))),
  inReplyTo: v.optional(v.union(v.id("messages"), v.string())),
  category: v.optional(v.string()),
  tenant: v.optional(v.string()),
  stream: v.optional(vStream),
  tags: v.optional(v.record(v.string(), v.string())),
  headers: v.optional(
    v.array(v.object({ name: v.string(), value: v.string() })),
  ),
  idempotencyKey: v.optional(v.string()),
});

const MESSAGE_ID = /^<[^<>\s@]+@[^<>\s]+>$/;
const MAX_LINE = 998;
const MAX_HEADERS = 50;
const MAX_TAGS = 50;
const MAX_RECIPIENTS = 100;
/** Read to find the message an RFC Message-ID names, in the app's transaction. */
const MAX_PARENT_BYTES = 1024 * 1024;

/**
 * One `@` with a non-empty local part and domain; no control character,
 * whitespace, `<`, `>`, `,`, `"` or `;`.
 */
export function validAddress(a: string): boolean {
  if (hasControl(a) || /[\s<>,";]/.test(a)) return false;
  const at = a.indexOf("@");
  return at > 0 && at === a.lastIndexOf("@") && at < a.length - 1;
}

const bytes = (s: string | undefined) =>
  s === undefined ? 0 : new TextEncoder().encode(s).byteLength;

const unique = (xs: string[]) => [...new Set(xs)];

const addresses = (raw: string | string[] | undefined) =>
  unique(parseAddressList(raw ?? []).map((a) => a.address));

type Parent = Pick<
  Doc<"messages">,
  "rfcMessageId" | "references" | "threadId" | "tenant"
>;

async function resolveParent(
  ctx: MutationCtx,
  tenant: string | undefined,
  inReplyTo: string,
  recipients: string[],
): Promise<Parent | null> {
  const id = ctx.db.normalizeId("messages", inReplyTo);
  if (id) {
    const parent = await ctx.db.get(id);
    // Another tenant's message reads as a missing one.
    if (!parent || parent.tenant !== tenant) {
      throw new Error("inReplyTo: no such message");
    }
    return parent;
  }
  const room = new Room(MAX_PARENT_BYTES);
  return await findCited(ctx, tenant, [inReplyTo], recipients, room);
}

export type SendInput = Infer<typeof vSendInput>;

/**
 * What `forward.enqueue` hands `enqueueMessage` besides the send input: the
 * inbound message forwarded, the bytes its composed bodies may take, the
 * original's attachment rows to copy (same files), the ones left off, and
 * the app's note.
 */
export type ForwardPlan = {
  of: Id<"messages">;
  bodyBytes: number;
  copies: Doc<"attachments">[];
  omitted: OmittedFile[];
  note?: { text?: string; html?: string };
};

/** The header every forward carries (RFC 3834), so auto-responders stay quiet. */
const AUTO_FORWARDED = { name: "Auto-Submitted", value: "auto-forwarded" };

export const vEnqueueResult = v.object({
  messageId: v.id("messages"),
  // `queued | test | suppressed` for a fresh send; a deduplicated replay
  // returns whatever the first message has since become.
  status: vMessageStatus,
  deduplicated: v.boolean(),
});

/** The message an earlier call with this idempotency key created, if any. */
export async function findIdempotent(
  ctx: MutationCtx,
  tenant: string | undefined,
  key: string | undefined,
): Promise<Doc<"messages"> | null> {
  if (key === undefined) return null;
  return await ctx.db
    .query("messages")
    .withIndex("by_tenant_idempotencyKey", (q) =>
      q.eq("tenant", tenant).eq("idempotencyKey", key),
    )
    .first();
}

export const enqueue = mutation({
  args: { config: vRuntimeConfig, message: vSendInput },
  returns: vEnqueueResult,
  handler: async (ctx, { config, message }) =>
    await enqueueMessage(ctx, config, message),
});

/**
 * Validate and queue an outbound message: `send.enqueue`'s body, shared with
 * `forward.enqueue`. With `forward`, the message has no bodies of its own
 * (delivery composes them), its size counts `forward.bodyBytes` and the
 * copied files, and the row records the forward and copies the files.
 */
export async function enqueueMessage(
  ctx: MutationCtx,
  config: RuntimeConfig,
  message: SendInput,
  forward?: ForwardPlan,
): Promise<{
  messageId: Id<"messages">;
  status: MessageStatus;
  deduplicated: boolean;
}> {
  const tenant = message.tenant ?? config.defaultTenant;

  // An idempotent replay returns the first message before anything else,
  // so a replay with attachments does not trip the one-link rule.
  const seen = await findIdempotent(ctx, tenant, message.idempotencyKey);
  if (seen) {
    await upsertConfig(ctx, config);
    return { messageId: seen._id, status: seen.status, deduplicated: true };
  }

  // 1. Validate. Everything here runs before any storage or db write.
  if (!config.providers.includes(config.sendVia)) {
    throw new Error(
      `sendVia "${config.sendVia}" is not among the configured providers`,
    );
  }
  const stream = message.stream ?? "transactional";
  if (forward) {
    if ((message.attachments ?? []).length > 0) {
      throw new Error("forward: pass attachments as a boolean");
    }
    // Delivery composes a forward's bodies; until then the row has none.
    if (message.html !== undefined || message.text !== undefined) {
      throw new Error("forward: the body is composed from the original");
    }
  } else if (message.html === undefined && message.text === undefined) {
    throw new Error("a message needs html or text");
  }
  if (message.subject.length > MAX_LINE) {
    throw new Error(`subject is over the ${MAX_LINE} character limit`);
  }
  noControl("subject", message.subject);
  noControl("from", message.from);
  const tags = Object.entries(message.tags ?? {});
  if (tags.length > MAX_TAGS) {
    throw new Error(`more than ${MAX_TAGS} tags`);
  }
  for (const [key, value] of tags) {
    if (key.startsWith("cx_")) {
      throw new Error(`tag key "${key}" uses the reserved "cx_" prefix`);
    }
    if (!TAG_KEY.test(key)) {
      throw new Error(`tag key "${key}" must match ${TAG_KEY.source}`);
    }
    if (!TAG_VALUE.test(value)) {
      throw new Error(`tag "${key}" value must match ${TAG_VALUE.source}`);
    }
  }
  const headers = message.headers ?? [];
  if (headers.length > MAX_HEADERS) {
    throw new Error(`more than ${MAX_HEADERS} headers`);
  }
  const seenHeaders = new Set<string>();
  for (const h of headers) {
    if (!HEADER_NAME.test(h.name)) {
      throw new Error(`header name "${h.name}" is not a valid field name`);
    }
    const lower = h.name.toLowerCase();
    if (seenHeaders.has(lower)) {
      throw new Error(`header "${h.name}" is given more than once`);
    }
    seenHeaders.add(lower);
    if (RESERVED_HEADERS.has(lower) || lower.startsWith("content-")) {
      throw new Error(`header "${h.name}" is set by the component`);
    }
    if (h.value.length > MAX_LINE) {
      throw new Error(
        `header "${h.name}" value is over ${MAX_LINE} characters`,
      );
    }
    noControl(`header "${h.name}" value`, h.value, true);
  }
  if (
    stream === "bulk" &&
    message.category !== undefined &&
    !config.unsubscribe
  ) {
    throw new Error(
      "a bulk message with a category needs an unsubscribe configuration",
    );
  }

  const from = parseAddressList(message.from)[0];
  if (!from || !validAddress(from.address)) {
    throw new Error("from is not a valid address");
  }
  const domain = config.messageIdDomain ?? domainOf(from.address);
  if (!domain) throw new Error("no domain for the Message-ID");

  const toList = addresses(message.to);
  const ccList = addresses(message.cc);
  const bccList = addresses(message.bcc);
  const all = [...toList, ...ccList, ...bccList];
  if (all.length === 0) throw new Error("a message needs a recipient");
  if (all.length > MAX_RECIPIENTS) {
    throw new Error(`more than ${MAX_RECIPIENTS} recipients`);
  }
  if (
    message.category !== undefined &&
    config.unsubscribe &&
    all.length !== 1
  ) {
    // One List-Unsubscribe token per message, so it must name the only
    // recipient (several would share, and could expose, one address).
    throw new Error(
      "a message with a category needs exactly one recipient across to, cc and bcc",
    );
  }
  const replyToList = addresses(message.replyTo);
  for (const a of [...all, ...replyToList]) {
    if (!validAddress(a)) throw new Error(`"${a}" is not a valid address`);
  }

  const attachmentDocs: Doc<"attachments">[] = [];
  for (const id of message.attachments ?? []) {
    const att = await ctx.db.get(id);
    // Another tenant's attachment reads as a missing one.
    if (!att || att.tenant !== tenant) {
      throw new Error("attachment: no such attachment");
    }
    if (att.messageId) {
      throw new Error("attachment: already linked to a message");
    }
    attachmentDocs.push(att);
  }
  const caps = getAdapter(config.sendVia).capabilities;
  for (const att of attachmentDocs) {
    if (att.size > caps.maxAttachmentBytes) {
      throw new Error(
        `attachment "${att.filename}" is ${att.size} bytes; ${config.sendVia} allows ${caps.maxAttachmentBytes}`,
      );
    }
  }
  const total = forward
    ? forward.bodyBytes + forward.copies.reduce((n, a) => n + a.size, 0)
    : bytes(message.html) +
      bytes(message.text) +
      attachmentDocs.reduce((n, a) => n + a.size, 0);
  if (total > caps.maxMessageBytes) {
    throw new Error(
      `message is ${total} bytes; ${config.sendVia} allows ${caps.maxMessageBytes}`,
    );
  }

  // Threading (reads only).
  let inReplyTo: string | undefined;
  let references: string[] = [];
  const rfcMessageId = generateMessageId(domain);
  let threadId = rfcMessageId;
  if (message.inReplyTo !== undefined) {
    const isId = ctx.db.normalizeId("messages", message.inReplyTo) !== null;
    if (!isId && !MESSAGE_ID.test(message.inReplyTo)) {
      throw new Error("inReplyTo is not a message id or an RFC Message-ID");
    }
    const parent = await resolveParent(ctx, tenant, message.inReplyTo, all);
    if (parent) {
      references = buildReferences(parent);
      inReplyTo = buildReferences({ ...parent, references: [] })[0];
      threadId = parent.threadId;
    } else {
      const cited = { rfcMessageId: message.inReplyTo, references: [] };
      references = buildReferences(cited);
      inReplyTo = references[0];
      threadId = message.inReplyTo;
    }
  }

  // 2 and 3. Suppression, then unsubscribes for the category.
  const { keep, dropped } = recipientFilter(ctx, tenant, message.category);
  const to = await keep(toList);
  const cc = await keep(ccList);
  const bcc = await keep(bccList);
  const remaining = unique([...to, ...cc, ...bcc]);

  // 4. Bodies and row. Writes begin here.
  await upsertConfig(ctx, config);
  const htmlStorageId =
    message.html === undefined
      ? undefined
      : await ctx.storage.store(
          new Blob([message.html], { type: "text/html" }),
        );
  const textStorageId =
    message.text === undefined
      ? undefined
      : await ctx.storage.store(
          new Blob([message.text], { type: "text/plain" }),
        );
  const note = forward?.note;
  const noteTextStorageId =
    note?.text === undefined
      ? undefined
      : await ctx.storage.store(new Blob([note.text], { type: "text/plain" }));
  const noteHtmlStorageId =
    note?.html === undefined
      ? undefined
      : await ctx.storage.store(new Blob([note.html], { type: "text/html" }));

  // 5. Test mode: only a fully allowlisted recipient list reaches the provider.
  let status: "queued" | "test" | "suppressed";
  // Every To dropped: the rest are not sent a message with no To.
  if (remaining.length === 0 || (toList.length > 0 && to.length === 0)) {
    status = "suppressed";
  } else {
    status = blockedByTestMode(config, remaining) ? "test" : "queued";
  }

  const now = Date.now();
  const messageId: Id<"messages"> = await ctx.db.insert("messages", {
    direction: "outbound",
    provider: config.sendVia,
    tenant,
    stream,
    from: message.from.trim(),
    to,
    cc,
    bcc,
    replyTo: replyToList,
    subject: message.subject,
    htmlStorageId,
    textStorageId,
    headers: forward ? [...headers, AUTO_FORWARDED] : headers,
    rfcMessageId,
    inReplyTo,
    references,
    threadId,
    status,
    category: message.category,
    unsubscribeHeader:
      message.category !== undefined && config.unsubscribe ? true : undefined,
    unsubscribe:
      message.category !== undefined && config.unsubscribe
        ? {
            url: config.unsubscribe.url,
            ...(config.unsubscribe.mailto
              ? { mailto: config.unsubscribe.mailto }
              : {}),
          }
        : undefined,
    tags: message.tags ?? {},
    idempotencyKey: message.idempotencyKey,
    suppressedRecipients: unique(dropped),
    forward: forward
      ? {
          of: forward.of,
          omitted: forward.omitted,
          noteTextStorageId,
          noteHtmlStorageId,
        }
      : undefined,
    createdAt: now,
    updatedAt: now,
  });
  for (const att of attachmentDocs) {
    await ctx.db.patch(att._id, { messageId });
  }
  // A forward's files are new rows on the original's files: never copied.
  for (const copy of forward?.copies ?? []) {
    await ctx.db.insert("attachments", {
      messageId,
      tenant,
      storageId: copy.storageId,
      // Copied from a stranger's MIME, so made one line here; `store` and
      // `register` refuse such metadata from the app instead.
      filename: oneLine(copy.filename),
      contentType: oneLine(copy.contentType),
      size: copy.size,
      contentId:
        copy.contentId === undefined ? undefined : oneLine(copy.contentId),
      disposition: copy.disposition,
    });
  }
  if (status === "queued") await enqueueDelivery(ctx, messageId, stream);
  // A forward in test mode is never sent, but still gets its composed body.
  if (forward && status === "test") {
    await ctx.scheduler.runAfter(0, internal.deliver.composeOnly, {
      messageId,
    });
  }
  return { messageId, status, deduplicated: false };
}

/**
 * Drops suppressed recipients, and unsubscribed ones when the message has a
 * category. `keep` filters one list; `dropped` collects every address it
 * removed, across all the lists passed through it.
 */
function recipientFilter(
  ctx: MutationCtx,
  tenant: string | undefined,
  category: string | undefined,
): { keep: (list: string[]) => Promise<string[]>; dropped: string[] } {
  const dropped: string[] = [];
  const keep = async (list: string[]) => {
    const kept: string[] = [];
    for (const address of list) {
      const out =
        (await isSuppressed(ctx, tenant, address)) ||
        (category !== undefined &&
          (await isUnsubscribed(ctx, tenant, address, category)));
      (out ? dropped : kept).push(address);
    }
    return kept;
  };
  return { keep, dropped };
}

/**
 * Test mode: true when it is on and any recipient is outside the allowlist,
 * so nothing may leave. No config means test mode was never set: not blocked.
 * Recipients are already bare and lower-cased (`addresses()` at enqueue, the
 * stored row at retry); only the allowlist needs normalising.
 */
function blockedByTestMode(
  config: { testMode: boolean; testAllowlist: string[] } | null,
  recipients: string[],
): boolean {
  if (!config?.testMode) return false;
  const allow = new Set(config.testAllowlist.map(normalizeAddress));
  return !recipients.every((a) => allow.has(a));
}

/**
 * Queue a `failed` outbound message again, on its own stream's pool. Any
 * other status is refused, and so is a failure the provider reported after
 * accepting the message (it has a provider id): send that one anew. A
 * message whose delivery was ambiguous (an attempt got no provider answer)
 * may already have arrived, so it is refused unless `force` is set. The
 * suppression and unsubscribe checks run again, as at enqueue: recipients
 * suppressed or unsubscribed since move to `suppressedRecipients`, and a
 * message left with no To is `suppressed` rather than queued. Test mode
 * applies again from the stored config, as on a first send: a message with a
 * recipient outside the allowlist becomes `test` and nothing is sent. A retry
 * that queues clears `deliveryAmbiguous`. Returns the resulting status.
 */
export const retry = mutation({
  args: { messageId: v.id("messages"), force: v.optional(v.boolean()) },
  returns: v.union(
    v.literal("queued"),
    v.literal("suppressed"),
    v.literal("test"),
  ),
  handler: async (ctx, { messageId, force }) => {
    const message = await ctx.db.get(messageId);
    if (!message) throw new Error("no such message");
    if (message.direction !== "outbound" || message.status !== "failed") {
      throw new Error(
        `only a failed message can be retried; this one is ${message.direction} and ${message.status}`,
      );
    }
    if (message.providerId !== undefined) {
      throw new Error(
        "the provider accepted this message and reported the failure later; send it again as a new message",
      );
    }
    // Before the check that `force` answers: nothing makes this one sendable.
    if (isCleaned(message)) {
      throw new Error("retrySend: the message's body was removed by cleanup");
    }
    if (message.deliveryAmbiguous && force !== true) {
      throw new Error(
        "this message may already have been delivered: an attempt got no answer from the provider (a network error or timeout). Pass { force: true } to send it again anyway",
      );
    }
    const { keep, dropped } = recipientFilter(
      ctx,
      message.tenant,
      message.category,
    );
    const to = await keep(message.to);
    const cc = await keep(message.cc);
    const bcc = await keep(message.bcc);
    const suppressedRecipients = unique([
      ...message.suppressedRecipients,
      ...dropped,
    ]);
    // Same rule as enqueue: no To left means the rest are not sent.
    let status: "queued" | "suppressed" | "test";
    if (
      (message.to.length > 0 && to.length === 0) ||
      to.length + cc.length + bcc.length === 0
    ) {
      status = "suppressed";
    } else {
      status = blockedByTestMode(
        await getConfig(ctx),
        unique([...to, ...cc, ...bcc]),
      )
        ? "test"
        : "queued";
    }
    await ctx.db.patch(messageId, {
      status,
      to,
      cc,
      bcc,
      suppressedRecipients,
      error: undefined,
      ...(status === "queued" ? { deliveryAmbiguous: undefined } : {}),
      updatedAt: Date.now(),
    });
    if (status === "queued") {
      await enqueueDelivery(ctx, messageId, message.stream);
    }
    if (message.forward && status === "test") {
      await ctx.scheduler.runAfter(0, internal.deliver.composeOnly, {
        messageId,
      });
    }
    return status;
  },
});
