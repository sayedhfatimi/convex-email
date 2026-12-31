import {
  vOnCompleteArgs,
  vWorkId,
  type WorkId,
  Workpool,
} from "@convex-dev/workpool";
import { v } from "convex/values";
import { getAdapter } from "../adapters/index.js";
import {
  composeForward,
  dataImagesToCid,
  type InlineFile,
  originalFromRow,
} from "../shared/forward.js";
import { htmlToText } from "../shared/htmlToText.js";
import type { OutboundPayload, SendResult, Stream } from "../shared/types.js";
import { signUnsubToken } from "../shared/unsubToken.js";
import { components, internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import {
  type ActionCtx,
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
} from "./_generated/server.js";
import { isCleaned } from "./cleanup.js";
import {
  CREDENTIALS_FAILED,
  cleanError,
  fetchCredentials,
  secretStrings,
} from "./credentials.js";
import { adoptOrphans } from "./events.js";

/** Separate lanes so a newsletter cannot delay a sign-in email. */
const pools: Record<Stream, Workpool> = {
  transactional: new Workpool(components.transactional, { maxParallelism: 4 }),
  bulk: new Workpool(components.bulk, { maxParallelism: 2 }),
};

/** 5 s, 10 s, … 320 s between attempts: a provider outage of ~10 minutes. */
const RETRY = { maxAttempts: 8, initialBackoffMs: 5000, base: 2 };

/**
 * First look of a delivery's watchdog, after the message was queued. The
 * retries take about ten and a half minutes, so a normal run is long over.
 */
const WATCH_AFTER_MS = 60 * 60 * 1000;
/**
 * A finished job whose message is still in flight gets a second look this
 * much later: when `finish` fails inline, Workpool deletes the job and
 * schedules `finish`, so the job reads finished while `finish` is still due.
 */
const CONFIRM_AFTER_MS = 5 * 60 * 1000;

/** Stored when a delivery job ended without settling its message. */
export const STUCK =
  "delivery ended without a recorded outcome; the provider may have accepted this message";

/**
 * Queue the send job on the pool for the message's stream, record its id on
 * the message and schedule its watchdog.
 */
export async function enqueueDelivery(
  ctx: MutationCtx,
  messageId: Id<"messages">,
  stream: Stream,
): Promise<void> {
  const workId: WorkId = await pools[stream].enqueueAction(
    ctx,
    internal.deliver.run,
    { messageId },
    {
      retry: RETRY,
      onComplete: internal.deliver.finish,
      context: { messageId },
    },
  );
  await ctx.db.patch(messageId, { deliveryWorkId: workId });
  await ctx.scheduler.runAfter(WATCH_AFTER_MS, internal.deliver.watch, {
    messageId,
    workId,
  });
}

/**
 * The net under `finish`: a message whose delivery job has ended but which
 * is still `queued` or `sending` (`finish` threw inline and again when
 * rescheduled, or Workpool dead-lettered the job) ends `failed` and
 * ambiguous. It asks Workpool, never the clock, so a message queued behind a
 * long backlog or between retries is left alone. A late `finish` still wins:
 * `recordSent` upgrades a `failed` message with no provider id.
 */
export const watch = internalMutation({
  args: {
    messageId: v.id("messages"),
    workId: vWorkId,
    confirm: v.optional(v.literal(true)),
  },
  returns: v.null(),
  handler: async (ctx, { messageId, workId, confirm }) => {
    const message = await ctx.db.get(messageId);
    if (
      !message ||
      (message.status !== "queued" && message.status !== "sending") ||
      message.providerId !== undefined ||
      message.deliveryWorkId !== workId
    ) {
      return null;
    }
    const { state } = await pools[message.stream].status(ctx, workId);
    if (state !== "finished") {
      await ctx.scheduler.runAfter(WATCH_AFTER_MS, internal.deliver.watch, {
        messageId,
        workId,
      });
      return null;
    }
    if (!confirm) {
      await ctx.scheduler.runAfter(CONFIRM_AFTER_MS, internal.deliver.watch, {
        messageId,
        workId,
        confirm: true,
      });
      return null;
    }
    console.error(
      `[convex-email] message ${messageId}: its delivery job ended without settling it`,
    );
    await ctx.db.patch(messageId, {
      status: "failed",
      deliveryAmbiguous: true,
      error: STUCK,
      updatedAt: Date.now(),
    });
    return null;
  },
});

/** Stored error text is cut to this many characters. */
const MAX_ERROR = 1000;
const capError = (text: string) =>
  text.length > MAX_ERROR ? `${text.slice(0, MAX_ERROR - 1)}…` : text;

/** A failure another attempt cannot fix: recorded at once, never retried. */
class PermanentError extends Error {}

function isUnsubscribeCredentials(
  value: unknown,
): value is { unsubscribeSecret: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { unsubscribeSecret?: unknown }).unsubscribeSecret ===
      "string" &&
    (value as { unsubscribeSecret: string }).unsubscribeSecret !== ""
  );
}

type Loaded = {
  message: Doc<"messages">;
  config: Doc<"config"> | null;
  attachments: Doc<"attachments">[];
  /** The inbound message a forward is of (null when it is gone); else null. */
  original: Doc<"messages"> | null;
};

export const load = internalQuery({
  args: { messageId: v.id("messages") },
  handler: async (ctx, { messageId }): Promise<Loaded | null> => {
    const message = await ctx.db.get(messageId);
    if (!message) return null;
    const config = await ctx.db.query("config").first();
    const attachments = await ctx.db
      .query("attachments")
      .withIndex("by_message", (q) => q.eq("messageId", messageId))
      .collect();
    const original = message.forward
      ? await ctx.db.get(message.forward.of)
      : null;
    return { message, config, attachments, original };
  },
});

/**
 * Record a forward's composed bodies, once. When an earlier attempt already
 * did, the passed files are deleted and this returns false. Otherwise the row
 * takes them, and the note files, now part of the bodies, go.
 */
export const setForwardBodies = internalMutation({
  args: {
    messageId: v.id("messages"),
    textStorageId: v.id("_storage"),
    htmlStorageId: v.optional(v.id("_storage")),
  },
  returns: v.boolean(),
  handler: async (ctx, { messageId, textStorageId, htmlStorageId }) => {
    const message = await ctx.db.get(messageId);
    if (
      !message?.forward ||
      message.textStorageId !== undefined ||
      message.bodiesPurgedAt !== undefined
    ) {
      await ctx.storage.delete(textStorageId);
      if (htmlStorageId !== undefined) await ctx.storage.delete(htmlStorageId);
      return false;
    }
    const { noteTextStorageId, noteHtmlStorageId } = message.forward;
    await ctx.db.patch(messageId, {
      textStorageId,
      htmlStorageId,
      forward: {
        ...message.forward,
        noteTextStorageId: undefined,
        noteHtmlStorageId: undefined,
      },
    });
    for (const id of [noteTextStorageId, noteHtmlStorageId]) {
      if (id !== undefined && (await ctx.db.system.get(id)) !== null) {
        await ctx.storage.delete(id);
      }
    }
    return true;
  },
});

/**
 * Record the text derived from an HTML-only message's body, once. When the
 * row already has text (an earlier attempt stored it) or its bodies were
 * purged, the passed file is deleted and this returns false.
 */
export const setDerivedText = internalMutation({
  args: { messageId: v.id("messages"), textStorageId: v.id("_storage") },
  returns: v.boolean(),
  handler: async (ctx, { messageId, textStorageId }) => {
    const message = await ctx.db.get(messageId);
    if (
      !message ||
      message.textStorageId !== undefined ||
      message.bodiesPurgedAt !== undefined
    ) {
      await ctx.storage.delete(textStorageId);
      return false;
    }
    await ctx.db.patch(messageId, { textStorageId });
    return true;
  },
});

/** `queued` and, on a retry, `sending`: anything later is already settled. */
export const markSending = internalMutation({
  args: { messageId: v.id("messages") },
  handler: async (ctx, { messageId }): Promise<boolean> => {
    const message = await ctx.db.get(messageId);
    if (!message) return false;
    if (message.status !== "queued" && message.status !== "sending") {
      return false;
    }
    if (message.status === "queued") {
      await ctx.db.patch(messageId, {
        status: "sending",
        updatedAt: Date.now(),
      });
    }
    return true;
  },
});

/** An attempt got no definite answer: the provider may have the message. */
export const markAmbiguous = internalMutation({
  args: { messageId: v.id("messages") },
  handler: async (ctx, { messageId }) => {
    const message = await ctx.db.get(messageId);
    if (!message || message.deliveryAmbiguous) return null;
    await ctx.db.patch(messageId, { deliveryAmbiguous: true });
    return null;
  },
});

/** Stored when the provider accepted a message but its result could not be recorded. */
export const RECORD_FAILED =
  "the provider may have accepted this message, but its result could not be recorded";

type Accepted = { providerId: string; rfcMessageId?: string };

/**
 * The one place a provider's acceptance is recorded. Acts on a message still
 * in flight (`queued`, `sending`) and on a `failed` one the provider never
 * acknowledged (no `providerId`): an acceptance that arrives late wins over
 * the failure recorded meanwhile. Returns whether it acted.
 */
async function recordSent(
  ctx: MutationCtx,
  message: Doc<"messages">,
  result: Accepted,
): Promise<boolean> {
  const inFlight = message.status === "queued" || message.status === "sending";
  const unacknowledgedFailure =
    message.status === "failed" && message.providerId === undefined;
  if (!inFlight && !unacknowledgedFailure) return false;
  const patch = {
    status: "sent" as const,
    providerId: result.providerId,
    ...(result.rfcMessageId ? { rfcMessageId: result.rfcMessageId } : {}),
    error: undefined,
    // A failure that turns out to be an acceptance is no longer in doubt.
    ...(unacknowledgedFailure ? { deliveryAmbiguous: undefined } : {}),
    updatedAt: Date.now(),
  };
  await ctx.db.patch(message._id, patch);
  // Events that arrived before the provider id was recorded apply now; they
  // need the message as patched, which carries the provider id.
  await adoptOrphans(ctx, { ...message, ...patch });
  return true;
}

export const record = internalMutation({
  args: {
    messageId: v.id("messages"),
    result: v.union(
      v.object({
        ok: v.literal(true),
        providerId: v.string(),
        rfcMessageId: v.optional(v.string()),
      }),
      v.object({ ok: v.literal(false), error: v.string() }),
    ),
  },
  handler: async (ctx, { messageId, result }) => {
    const message = await ctx.db.get(messageId);
    if (!message) return null;
    if (result.ok) {
      await recordSent(ctx, message, result);
      return null;
    }
    if (message.status !== "sending" && message.status !== "queued") {
      return null;
    }
    await ctx.db.patch(messageId, {
      status: "failed",
      error: capError(result.error),
      updatedAt: Date.now(),
    });
    return null;
  },
});

/**
 * Terminal outcome of the job. A normal run settles the message itself
 * (`record`). On success `run` returns the provider's result whenever the
 * provider accepted, so an acceptance `run` could not record is recorded
 * here; `null` means `run` settled the message itself (or found nothing to
 * do), and it is left alone. A failure catches the runs that ended by
 * throwing, i.e. a retryable failure out of attempts, a credentials failure
 * or a crash.
 */
export const finish = internalMutation({
  args: vOnCompleteArgs(v.object({ messageId: v.id("messages") })),
  handler: async (ctx, { context, result }) => {
    if (result.kind === "success") {
      const accepted: unknown = result.returnValue;
      if (typeof accepted !== "object" || accepted === null) return null;
      const message = await ctx.db.get(context.messageId);
      if (!message) return null;
      const { providerId, rfcMessageId } = accepted as {
        providerId?: unknown;
        rfcMessageId?: unknown;
      };
      if (typeof providerId === "string") {
        await recordSent(ctx, message, {
          providerId,
          ...(typeof rfcMessageId === "string" ? { rfcMessageId } : {}),
        });
        return null;
      }
      // The provider accepted, but there is nothing valid to record: never
      // leave the message `sending`, and never let a plain retry resend it.
      if (message.status !== "sending" && message.status !== "queued") {
        return null;
      }
      console.error(
        `[convex-email] message ${context.messageId}: the provider accepted it but its result could not be recorded`,
      );
      await ctx.db.patch(context.messageId, {
        status: "failed",
        deliveryAmbiguous: true,
        error: RECORD_FAILED,
        updatedAt: Date.now(),
      });
      return null;
    }
    const message = await ctx.db.get(context.messageId);
    if (!message) return null;
    if (message.status !== "sending" && message.status !== "queued") {
      return null;
    }
    // The provider took it; a late failure report must not undo that.
    if (message.providerId !== undefined) return null;
    const thrown = result.kind === "failed" ? result.error : "canceled";
    // The callback's own text is never stored, however it reached us.
    const error = thrown.includes(CREDENTIALS_FAILED)
      ? CREDENTIALS_FAILED
      : cleanError(thrown, []);
    await ctx.db.patch(context.messageId, {
      status: "failed",
      error: capError(error),
      updatedAt: Date.now(),
    });
    return null;
  },
});

async function unsubscribeHeaders(
  ctx: ActionCtx,
  config: Doc<"config">,
  message: Doc<"messages">,
  secrets: string[],
): Promise<{ name: string; value: string }[]> {
  if (!message.unsubscribeHeader) return [];
  // The settings captured at send time; never sent without the header.
  const settings = message.unsubscribe;
  if (!settings || message.category === undefined) {
    throw new PermanentError(
      "unsubscribe settings missing for a message that needs List-Unsubscribe",
    );
  }
  // No provider: the secret must outlive a provider cutover, or links
  // signed before it would stop working.
  const creds = await fetchCredentials(ctx, config, {
    provider: null,
    tenant: message.tenant,
    purpose: "unsubscribe",
  });
  if (!isUnsubscribeCredentials(creds)) {
    throw new PermanentError(
      "unsubscribe credentials missing unsubscribeSecret",
    );
  }
  secrets.push(creds.unsubscribeSecret);
  // `send.enqueue` allows a List-Unsubscribe message only one recipient.
  const address = message.to[0] ?? message.cc[0] ?? message.bcc[0];
  if (address === undefined) return [];
  const token = await signUnsubToken(creds.unsubscribeSecret, {
    tenant: message.tenant,
    address,
    category: message.category,
  });
  const url = new URL(settings.url);
  url.searchParams.set("t", token);
  const mailto = settings.mailto;
  return [
    {
      name: "List-Unsubscribe",
      value: mailto
        ? `<${url.toString()}>, <mailto:${mailto}>`
        : `<${url.toString()}>`,
    },
    { name: "List-Unsubscribe-Post", value: "List-Unsubscribe=One-Click" },
  ];
}

async function readText(ctx: ActionCtx, id: Id<"_storage"> | undefined) {
  if (id === undefined) return undefined;
  const blob = await ctx.storage.get(id);
  if (!blob) throw new Error("message body is missing from storage");
  return await blob.text();
}

/** The text of a stored file, or null when the file is gone. */
async function readBlob(
  ctx: ActionCtx,
  id: Id<"_storage"> | undefined,
): Promise<string | undefined | null> {
  if (id === undefined) return undefined;
  const blob = await ctx.storage.get(id);
  return blob ? await blob.text() : null;
}

/**
 * The inline files a forward carries that HTML can point at by content id:
 * its own attachment rows (the files it actually sends), read on demand.
 */
function inlineFiles(
  ctx: ActionCtx,
  attachments: Doc<"attachments">[],
): InlineFile[] {
  return attachments.flatMap((a) =>
    a.disposition === "inline" && a.contentId
      ? [
          {
            contentId: a.contentId,
            size: a.size,
            read: async () => {
              const blob = await ctx.storage.get(a.storageId);
              return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
            },
          },
        ]
      : [],
  );
}

/**
 * Compose a forward's bodies from the original and the note, once, and store
 * them on the row. A row with bodies already (an earlier attempt, a retry)
 * is left alone. `"purged"`: the original (or one of its body files) is gone,
 * so there is nothing to forward. A missing note file is an empty note: notes
 * are ours, not the original's.
 */
async function ensureForwardBodies(
  ctx: ActionCtx,
  messageId: Id<"messages">,
): Promise<"ok" | "purged"> {
  const loaded: Loaded | null = await ctx.runQuery(internal.deliver.load, {
    messageId,
  });
  if (!loaded) return "ok";
  const { message, original, attachments } = loaded;
  const forward = message.forward;
  if (!forward || message.textStorageId !== undefined) return "ok";
  // Cleanup removed this forward's bodies and note: nothing to compose from.
  if (message.bodiesPurgedAt !== undefined) return "purged";
  if (!original || original.bodiesPurgedAt !== undefined) return "purged";
  const originalText = await readBlob(ctx, original.textStorageId);
  const originalHtml = await readBlob(ctx, original.htmlStorageId);
  if (originalText === null || originalHtml === null) return "purged";
  const noteText = await readBlob(ctx, forward.noteTextStorageId);
  const noteHtml = await readBlob(ctx, forward.noteHtmlStorageId);
  // Only this forward's copy changes: the original's stored HTML is kept as
  // the app renders it. The rewrite only shortens the HTML, so the size
  // `forward.enqueue` checked still bounds it.
  const html =
    originalHtml === undefined
      ? undefined
      : await dataImagesToCid(originalHtml, inlineFiles(ctx, attachments));
  const composed = composeForward({
    note: {
      text: noteText ?? undefined,
      html: noteHtml ?? undefined,
    },
    original: originalFromRow(original),
    text: originalText,
    html,
    omitted: forward.omitted,
  });
  const textStorageId = await ctx.storage.store(
    new Blob([composed.text], { type: "text/plain" }),
  );
  const htmlStorageId =
    composed.html === undefined
      ? undefined
      : await ctx.storage.store(
          new Blob([composed.html], { type: "text/html" }),
        );
  // False when another attempt composed first: it deleted these files.
  try {
    await ctx.runMutation(internal.deliver.setForwardBodies, {
      messageId,
      textStorageId,
      htmlStorageId,
    });
  } catch (e) {
    for (const id of [textStorageId, htmlStorageId]) {
      if (id === undefined) continue;
      try {
        await ctx.storage.delete(id);
      } catch {
        // best effort: the original error matters
      }
    }
    throw e;
  }
  return "ok";
}

/**
 * HTML above this many UTF-8 bytes is sent without a derived text part:
 * `htmlparser2` is quadratic on hostile nesting, and real mail HTML is far
 * smaller (Gmail clips a message at about 102 KB).
 */
export const MAX_DERIVE_HTML_BYTES = 2 * 1024 * 1024;

const utf8Bytes = (s: string) => new TextEncoder().encode(s).byteLength;

/**
 * Plain text for a message the app sent with HTML only, so every provider
 * sends `multipart/alternative` (SES sends single-part HTML otherwise). It is
 * stored on the row, as a text part the app passed would be, so a retry
 * reuses it and the message view shows it. Runs here, in the delivery action,
 * not at enqueue: on hostile HTML the parser could outrun a mutation's time
 * limit. Nothing is derived when the HTML is over `MAX_DERIVE_HTML_BYTES`,
 * when it holds no text, or when the text would take the message over the
 * provider's size limit.
 */
async function deriveText(
  ctx: ActionCtx,
  message: Doc<"messages">,
  html: string,
  attachments: Doc<"attachments">[],
  maxMessageBytes: number,
): Promise<string | undefined> {
  const htmlBytes = utf8Bytes(html);
  if (htmlBytes > MAX_DERIVE_HTML_BYTES) return undefined;
  const text = htmlToText(html);
  if (text === "") return undefined;
  const total =
    htmlBytes + utf8Bytes(text) + attachments.reduce((n, a) => n + a.size, 0);
  if (total > maxMessageBytes) return undefined;
  const textStorageId = await ctx.storage.store(
    new Blob([text], { type: "text/plain" }),
  );
  try {
    // False when an earlier attempt stored it first: same text, file deleted.
    await ctx.runMutation(internal.deliver.setDerivedText, {
      messageId: message._id,
      textStorageId,
    });
  } catch (e) {
    try {
      await ctx.storage.delete(textStorageId);
    } catch {
      // best effort: the original error matters
    }
    throw e;
  }
  return text;
}

/** Compose a forward that is never sent (test mode), so it can be inspected. */
export const composeOnly = internalAction({
  args: { messageId: v.id("messages") },
  returns: v.null(),
  handler: async (ctx, { messageId }) => {
    await ensureForwardBodies(ctx, messageId);
    return null;
  },
});

export const run = internalAction({
  args: { messageId: v.id("messages") },
  handler: async (ctx, { messageId }): Promise<Accepted | null> => {
    const loaded: Loaded | null = await ctx.runQuery(internal.deliver.load, {
      messageId,
    });
    if (!loaded) return null;
    let { message, attachments } = loaded;
    const { config } = loaded;
    const proceed: boolean = await ctx.runMutation(
      internal.deliver.markSending,
      { messageId },
    );
    if (!proceed) return null;

    const fail = async (error: string) => {
      await ctx.runMutation(internal.deliver.record, {
        messageId,
        result: { ok: false, error },
      });
      return null;
    };
    if (!config) return await fail("delivery config missing");
    // Only outbound rows are ever queued, so this is a guard for the types.
    const providerName = message.provider;
    if (providerName === "raw") return await fail("not an outbound message");

    if (message.forward && message.textStorageId === undefined) {
      if ((await ensureForwardBodies(ctx, messageId)) === "purged") {
        return await fail(
          "the forwarded message's body was removed by cleanup",
        );
      }
      // The payload takes the bodies as recorded, whoever composed them.
      const composed: Loaded | null = await ctx.runQuery(
        internal.deliver.load,
        { messageId },
      );
      if (!composed) return null;
      ({ message, attachments } = composed);
    }
    // `cleanup` leaves a message in flight alone and `send.retry` refuses a
    // cleaned one, but an earlier version could queue it: never send a blank.
    if (isCleaned(message)) {
      return await fail("the message's body was removed by cleanup");
    }

    const creds = await fetchCredentials(ctx, config, {
      provider: providerName,
      tenant: message.tenant,
      purpose: "send",
    });
    const provider = (creds as { provider?: unknown } | null)?.provider;
    if (provider !== providerName) {
      // Permanent: another attempt would get the same answer.
      return await fail(
        `credentials provider mismatch: expected ${providerName}`,
      );
    }
    const secrets = secretStrings(creds);

    let headers: { name: string; value: string }[];
    try {
      headers = [
        ...message.headers,
        { name: "Message-ID", value: message.rfcMessageId },
        ...(message.inReplyTo
          ? [{ name: "In-Reply-To", value: message.inReplyTo }]
          : []),
        ...(message.references.length > 0
          ? [{ name: "References", value: message.references.join(" ") }]
          : []),
        ...(await unsubscribeHeaders(ctx, config, message, secrets)),
      ];
    } catch (e) {
      if (e instanceof PermanentError) return await fail(e.message);
      throw e;
    }

    const adapter = getAdapter(providerName);
    const html = await readText(ctx, message.htmlStorageId);
    const text =
      message.textStorageId !== undefined || html === undefined
        ? await readText(ctx, message.textStorageId)
        : await deriveText(
            ctx,
            message,
            html,
            attachments,
            adapter.capabilities.maxMessageBytes,
          );

    const payload: OutboundPayload = {
      from: message.from,
      to: message.to,
      cc: message.cc,
      bcc: message.bcc,
      replyTo: message.replyTo,
      subject: message.subject,
      html,
      text,
      headers,
      attachments: await Promise.all(
        attachments.map(async (a) => {
          const blob = await ctx.storage.get(a.storageId);
          if (!blob) {
            throw new Error(
              `attachment "${a.filename}" is missing from storage`,
            );
          }
          return {
            filename: a.filename,
            contentType: a.contentType,
            content: await blob.arrayBuffer(),
            contentId: a.contentId,
            disposition: a.disposition,
          };
        }),
      ),
      tenant: message.tenant,
      stream: message.stream,
      // `cx_message` is reserved: adapters use it as the idempotency key.
      tags: { ...message.tags, cx_message: messageId },
    };

    let result: SendResult;
    try {
      result = await adapter.send(creds, payload);
    } catch (e) {
      // An exception is a transient fault; Workpool retries it. Nothing says
      // whether the provider got the message, so it counts as ambiguous.
      await ctx.runMutation(internal.deliver.markAmbiguous, { messageId });
      throw new Error(
        cleanError(e instanceof Error ? e.message : String(e), secrets),
      );
    }
    if (!result.ok && result.ambiguous) {
      await ctx.runMutation(internal.deliver.markAmbiguous, { messageId });
    }
    if (!result.ok) {
      const error = cleanError(result.error, secrets);
      // Throwing hands the job back to the Workpool for another attempt.
      if (result.retryable) throw new Error(error);
      return await fail(error);
    }

    // The provider has the message. From here nothing may throw, or Workpool
    // would rerun the action and send it again. A crash between the provider
    // call and `record` remains at-least-once (adapters add idempotency keys).
    // The result goes back to Workpool too: `finish` records it if `record`
    // could not, or marks the message failed and ambiguous.
    const accepted = (): Accepted => ({
      providerId: result.providerId,
      rfcMessageId: result.rfcMessageId,
    });
    const recordArgs = () => ({
      messageId,
      result: { ok: true as const, ...accepted() },
    });
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await ctx.runMutation(internal.deliver.record, recordArgs());
        return accepted();
      } catch {
        // try again
      }
    }
    const { providerId } = accepted();
    console.error(
      "[convex-email] recording a provider acceptance failed; finish will settle it",
      { messageId, providerId },
    );
    return accepted();
  },
});
