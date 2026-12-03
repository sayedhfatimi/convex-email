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

async function suppress(
  ctx: MutationCtx,
  message: Doc<"messages">,
  event: NormalizedEvent,
  reason: "hard_bounce" | "complaint",
): Promise<void> {
  // Only addresses the message went to: a webhook cannot suppress others.
  const own = new Set(
    [...message.to, ...message.cc, ...message.bcc].map(normalizeAddress),
  );
  const named = event.recipients.map(normalizeAddress);
  const addresses = new Set(
    (named.length > 0 ? named.filter((a) => own.has(a)) : [...own]).filter(
      (a) => a !== "",
    ),
  );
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
        await ctx.db.insert("events", { ...row, orphan: true });
        continue;
      }
      await ctx.db.insert("events", {
        ...row,
        messageId: message._id,
        orphan: false,
      });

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

      const reason = suppressionReason(event);
      if (reason) await suppress(ctx, message, event, reason);

      if (config?.onEventHandle) {
        const forApp: EventForApp = {
          messageId: message._id,
          type: event.type,
          bounceType: event.bounceType,
          at: event.at,
          tags: message.tags,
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
    return null;
  },
});
