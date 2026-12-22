import { Workpool } from "@convex-dev/workpool";
import type { FunctionReference } from "convex/server";
import { v } from "convex/values";
import { normalizeAddress } from "../shared/address.js";
import type {
  EventForApp,
  MessageStatus,
  NormalizedEvent,
} from "../shared/types.js";
import { vNormalizedEvent, vProviderName } from "../shared/validators.js";
import { components } from "./_generated/api.js";
import type { Doc } from "./_generated/dataModel.js";
import { internalMutation, type MutationCtx } from "./_generated/server.js";
import { getConfig } from "./config.js";

/** Its own lane: a slow or failing app handler never delays a send. */
const callbacks = new Workpool(components.callbacks, { maxParallelism: 5 });

/**
 * A status only ever moves to a higher rank, so out-of-order delivery of
 * events cannot undo a later state. `received` (inbound), `test` and `suppressed` never meet a
 * provider event.
 */
const RANK: Record<MessageStatus, number> = {
  received: -1,
  test: -1,
  suppressed: -1,
  queued: 0,
  sending: 1,
  sent: 2,
  delivery_delayed: 3,
  delivered: 4,
  bounced: 5,
  failed: 5,
  rejected: 5,
  complained: 6,
};

function suppressionReason(
  event: NormalizedEvent,
): "hard_bounce" | "complaint" | null {
  if (event.type === "complained") return "complaint";
  if (event.type === "bounced" && event.bounceType === "hard") {
    return "hard_bounce";
  }
  return null;
}

/**
 * The message's addresses an event is for, normalised; `undefined` when the
 * provider doesn't say which of several recipients it was. Both `onEvent`'s
 * `recipients` and suppression use this, so they always agree.
 *
 * - Named by the provider: those named that the message went to (a webhook
 *   cannot name others), or none when it named only others.
 * - Not named (or nothing named): a single-recipient message's address.
 * - Otherwise: no answer.
 */
export function attributedRecipients(
  message: Pick<Doc<"messages">, "to" | "cc" | "bcc">,
  event: Pick<NormalizedEvent, "recipients" | "recipientsNamed">,
): string[] | undefined {
  const own = new Set(
    [...message.to, ...message.cc, ...message.bcc]
      .map(normalizeAddress)
      .filter((a) => a !== ""),
  );
  const listed = event.recipients.map(normalizeAddress).filter((a) => a !== "");
  if (event.recipientsNamed && listed.length > 0) {
    const named = new Set(listed.filter((a) => own.has(a)));
    return named.size > 0 ? [...named] : undefined;
  }
  return own.size === 1 ? [...own] : undefined;
}

async function suppress(
  ctx: MutationCtx,
  message: Doc<"messages">,
  addresses: string[],
  reason: "hard_bounce" | "complaint",
): Promise<void> {
  for (const address of addresses) {
    const existing = await ctx.db
      .query("suppressions")
      .withIndex("by_tenant_address", (q) =>
        q.eq("tenant", message.tenant).eq("address", address),
      )
      .first();
    if (existing) continue;
    await ctx.db.insert("suppressions", {
      tenant: message.tenant,
      address,
      reason,
      sourceMessageId: message._id,
      createdAt: Date.now(),
    });
  }
}

/**
 * Apply an event to the message it matched: the Message-ID, the status (by
 * rank), suppression and the app's `onEvent`. The caller stores the event row.
 */
export async function applyMatched(
  ctx: MutationCtx,
  config: Doc<"config"> | null,
  message: Doc<"messages">,
  event: NormalizedEvent,
): Promise<void> {
  const patch: Partial<Doc<"messages">> = {};
  if (
    event.rfcMessageId &&
    event.rfcMessageId !== message.rfcMessageId &&
    // Never trade a real Message-ID (has "@") for a bare provider id.
    !(
      event.rfcMessageId.includes("@") === false &&
      message.rfcMessageId?.includes("@")
    )
  ) {
    // SES's Send event names the Message-ID it actually used.
    patch.rfcMessageId = event.rfcMessageId;
  }
  if (RANK[event.type] > RANK[message.status]) patch.status = event.type;
  if (Object.keys(patch).length > 0) {
    await ctx.db.patch(message._id, { ...patch, updatedAt: Date.now() });
  }

  const recipients = attributedRecipients(message, event);
  const reason = suppressionReason(event);
  // Unattributed (several recipients, none named): nothing is suppressed,
  // rather than every address of the message.
  if (reason && recipients) await suppress(ctx, message, recipients, reason);

  if (config?.onEventHandle) {
    const forApp: EventForApp = {
      messageId: message._id,
      type: event.type,
      bounceType: event.bounceType,
      at: event.at,
      tags: message.tags,
      ...(recipients ? { recipients } : {}),
    };
    // The app's handler arrives as a function handle string, which
    // Workpool accepts in place of a reference.
    const handler = config.onEventHandle as unknown as FunctionReference<
      "mutation",
      "internal",
      EventForApp,
      unknown
    >;
    await callbacks.enqueueMutation(ctx, handler, forApp);
  }
}

/** Orphans adopted per recorded send; more than this for one id is not a real case. */
const MAX_ADOPT = 100;

/**
 * Apply the events that arrived before this message's provider id was
 * recorded (stored as orphans). Takes the message as it is after the id was
 * recorded. Only orphans from an account-level route or the message's own
 * tenant's route are adopted, the same rule `apply` matches by.
 */
export async function adoptOrphans(
  ctx: MutationCtx,
  message: Doc<"messages">,
): Promise<void> {
  const { provider, providerId } = message;
  if (provider === "raw" || providerId === undefined) return;
  const orphans = await ctx.db
    .query("events")
    .withIndex("by_provider_providerId_orphan", (q) =>
      q
        .eq("provider", provider)
        .eq("providerId", providerId)
        .eq("orphan", true),
    )
    .take(MAX_ADOPT);
  if (orphans.length === 0) return;
  const config = await getConfig(ctx);
  for (const orphan of orphans) {
    if (orphan.tenant !== undefined && orphan.tenant !== message.tenant) {
      continue;
    }
    await ctx.db.patch(orphan._id, {
      messageId: message._id,
      orphan: false,
      recipients: undefined,
      rfcMessageId: undefined,
    });
    // The previous event may have moved the status.
    const current = await ctx.db.get(message._id);
    if (!current) return;
    await applyMatched(ctx, config, current, {
      providerId: orphan.providerId,
      providerEventId: orphan.providerEventId,
      type: orphan.type,
      bounceType: orphan.bounceType,
      at: orphan.at,
      detail: orphan.detail,
      recipients: orphan.recipients ?? [],
      // An orphan keeps only the addresses its event named (none when the
      // provider didn't name them), so a non-empty list was named. Rows
      // stored by 0.1.x are read the same way, as that version applied them.
      recipientsNamed: (orphan.recipients?.length ?? 0) > 0,
      rfcMessageId: orphan.rfcMessageId,
    });
  }
}

export const apply = internalMutation({
  args: {
    provider: vProviderName,
    /** The tenant whose credentials verified the request; unset: account-level. */
    tenant: v.optional(v.string()),
    events: v.array(vNormalizedEvent),
  },
  handler: async (ctx, { provider, tenant, events }) => {
    const config = await getConfig(ctx);
    for (const event of events) {
      const seen = await ctx.db
        .query("events")
        .withIndex("by_tenant_provider_eventId", (q) =>
          q
            .eq("tenant", tenant)
            .eq("provider", provider)
            .eq("providerEventId", event.providerEventId),
        )
        .first();
      if (seen) continue;

      // A tenant's route may only touch that tenant's messages, and a
      // colliding provider id in another tenant must not hide its own.
      let message: Doc<"messages"> | null = null;
      for await (const candidate of ctx.db
        .query("messages")
        .withIndex("by_provider_providerId", (q) =>
          q.eq("provider", provider).eq("providerId", event.providerId),
        )) {
        if (tenant === undefined || candidate.tenant === tenant) {
          message = candidate;
          break;
        }
      }
      const row = {
        tenant,
        provider,
        providerId: event.providerId,
        providerEventId: event.providerEventId,
        type: event.type,
        bounceType: event.bounceType,
        at: event.at,
        detail: event.detail,
      };
      if (!message) {
        // Possibly early: the send may not have recorded its provider id
        // yet. Keep what `adoptOrphans` needs to apply it when it does.
        await ctx.db.insert("events", {
          ...row,
          orphan: true,
          // Only named addresses: an unnamed list is just the message's
          // recipients, which the attribution rule never uses. Keeping no
          // flag of its own leaves the schema one that 0.1.x can load.
          recipients: event.recipientsNamed ? event.recipients : [],
          rfcMessageId: event.rfcMessageId,
        });
        continue;
      }
      await ctx.db.insert("events", {
        ...row,
        messageId: message._id,
        orphan: false,
      });
      await applyMatched(ctx, config, message, event);
    }
    return null;
  },
});
