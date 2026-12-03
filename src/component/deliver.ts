import { vOnCompleteArgs, Workpool } from "@convex-dev/workpool";
import { v } from "convex/values";
import { getAdapter } from "../adapters/index.js";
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
import {
  CREDENTIALS_FAILED,
  cleanError,
  fetchCredentials,
  redact,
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

/** Queue the send job on the pool for the message's stream. */
export async function enqueueDelivery(
  ctx: MutationCtx,
  messageId: Id<"messages">,
  stream: Stream,
): Promise<void> {
  await pools[stream].enqueueAction(
    ctx,
    internal.deliver.run,
    { messageId },
    {
      retry: RETRY,
      onComplete: internal.deliver.finish,
      context: { messageId },
    },
  );
}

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
    return { message, config, attachments };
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
  await ctx.db.patch(message._id, {
    status: "sent",
    providerId: result.providerId,
    ...(result.rfcMessageId ? { rfcMessageId: result.rfcMessageId } : {}),
    error: undefined,
    // A failure that turns out to be an acceptance is no longer in doubt.
    ...(unacknowledgedFailure ? { deliveryAmbiguous: undefined } : {}),
    updatedAt: Date.now(),
  });
  // Events that arrived before the provider id was recorded apply now; they
  // need the message as patched, which carries the provider id.
  const patched = await ctx.db.get(message._id);
  if (patched) await adoptOrphans(ctx, patched);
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

export const run = internalAction({
  args: { messageId: v.id("messages") },
  handler: async (ctx, { messageId }): Promise<Accepted | null> => {
    const loaded: Loaded | null = await ctx.runQuery(internal.deliver.load, {
      messageId,
    });
    if (!loaded) return null;
    const { message, config, attachments } = loaded;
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

    const payload: OutboundPayload = {
      from: message.from,
      to: message.to,
      cc: message.cc,
      bcc: message.bcc,
      replyTo: message.replyTo,
      subject: message.subject,
      html: await readText(ctx, message.htmlStorageId),
      text: await readText(ctx, message.textStorageId),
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
      result = await getAdapter(providerName).send(creds, payload);
    } catch (e) {
      // An exception is a transient fault; Workpool retries it. Nothing says
      // whether the provider got the message, so it counts as ambiguous.
      await ctx.runMutation(internal.deliver.markAmbiguous, { messageId });
      throw new Error(
        redact(e instanceof Error ? e.message : String(e), secrets),
      );
    }
    if (!result.ok && result.ambiguous) {
      await ctx.runMutation(internal.deliver.markAmbiguous, { messageId });
    }
    if (!result.ok) {
      const error = redact(result.error, secrets);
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
