import { vWorkId } from "@convex-dev/workpool";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  vAdapterOptions,
  vAddr,
  vDisposition,
  vEventType,
  vInboundFetchRate,
  vInboundNotification,
  vMessageStatus,
  vProviderName,
  vStream,
  vVerdicts,
} from "../shared/validators.js";

export const vSuppressionReason = v.union(
  v.literal("hard_bounce"),
  v.literal("complaint"),
  v.literal("manual"),
);

export const vInboundProvider = v.union(vProviderName, v.literal("raw"));

export const vInboundState = v.union(
  v.literal("received"),
  v.literal("fetched"),
  v.literal("handled"),
  v.literal("unhandled"),
  v.literal("failed"),
);

/** A run that takes a mail in after one that ended with nothing recorded. */
export const vRerun = v.union(v.literal("whole"), v.literal("withoutHtml"));

export default defineSchema({
  /** Singleton: the runtime config last passed by the client. No credentials. */
  config: defineTable({
    providers: v.array(vProviderName),
    sendVia: vProviderName,
    credentialsHandle: v.string(),
    onInboundHandle: v.optional(v.string()),
    onInboundFailedHandle: v.optional(v.string()),
    onEventHandle: v.optional(v.string()),
    onUnsubscribeHandle: v.optional(v.string()),
    testMode: v.boolean(),
    testAllowlist: v.array(v.string()),
    defaultTenant: v.optional(v.string()),
    adapterOptions: vAdapterOptions,
    unsubscribe: v.optional(
      v.object({ url: v.string(), mailto: v.optional(v.string()) }),
    ),
    keepRawMime: v.boolean(),
    messageIdDomain: v.optional(v.string()),
    trustedAuthServIds: v.optional(v.array(v.string())),
    inboundFetchRate: v.optional(vInboundFetchRate),
  }),

  messages: defineTable({
    direction: v.union(v.literal("outbound"), v.literal("inbound")),
    /**
     * Outbound: `config.sendVia` at enqueue time (a later cutover never
     * re-routes it). Inbound: the provider it arrived through, or `raw`.
     */
    provider: vInboundProvider,
    tenant: v.optional(v.string()),
    stream: vStream,
    from: v.string(),
    to: v.array(v.string()),
    cc: v.array(v.string()),
    bcc: v.array(v.string()),
    replyTo: v.array(v.string()),
    subject: v.string(),
    htmlStorageId: v.optional(v.id("_storage")),
    textStorageId: v.optional(v.id("_storage")),
    /** App-supplied extra headers (never Message-ID, threading or unsubscribe). */
    headers: v.array(v.object({ name: v.string(), value: v.string() })),
    rfcMessageId: v.string(),
    inReplyTo: v.optional(v.string()),
    references: v.array(v.string()),
    threadId: v.string(),
    providerId: v.optional(v.string()),
    status: vMessageStatus,
    category: v.optional(v.string()),
    /**
     * True when the delivery worker must add `List-Unsubscribe` and
     * `List-Unsubscribe-Post` (it signs the token, since it holds credentials).
     */
    unsubscribeHeader: v.optional(v.boolean()),
    /**
     * With `unsubscribeHeader`: the unsubscribe url and mailto at send time,
     * so a later config change (another Email instance) never alters them.
     */
    unsubscribe: v.optional(
      v.object({ url: v.string(), mailto: v.optional(v.string()) }),
    ),
    tags: v.record(v.string(), v.string()),
    idempotencyKey: v.optional(v.string()),
    error: v.optional(v.string()),
    /**
     * Outbound only: set when a send may have reached the provider without a
     * recorded acceptance (an exception, a provider 5xx, or RECORD_FAILED).
     * `retrySend` then needs `force`; it is cleared when `retrySend` requeues
     * the message, and when a late recorded acceptance upgrades a `failed`
     * message that had no `providerId` (`recordSent`). It can stay set on a message that later reached `sent`
     * after an earlier ambiguous attempt, meaning a duplicate may exist.
     */
    deliveryAmbiguous: v.optional(v.literal(true)),
    /**
     * Outbound only: the Workpool job of the current delivery attempt. Its
     * watchdog (`deliver.watch`) acts only while this still names its job, so
     * the watchdog of a job that `retrySend` replaced stands down.
     */
    deliveryWorkId: v.optional(v.string()),
    /** Recipients dropped by suppression or an unsubscribe, normalised. */
    suppressedRecipients: v.array(v.string()),
    /**
     * Inbound only: the `inbound` row that created it. A duplicate row may
     * point at this message too, but only this row may purge its bodies.
     */
    inboundId: v.optional(v.id("inbound")),
    /**
     * Inbound only: SPF/DKIM/DMARC and spam/virus verdicts, and who vouched
     * for them (for the first three, when they come from different places).
     */
    verdicts: v.optional(vVerdicts),
    verdictsSource: v.optional(v.string()),
    /** Inbound only: the cleaned HTML still has remote images (marked). */
    hasRemoteImages: v.optional(v.boolean()),
    /** Inbound only: the parsed addresses, exactly as parsed (never re-parsed). */
    addrs: v.optional(
      v.object({ from: vAddr, to: v.array(vAddr), cc: v.array(vAddr) }),
    ),
    /**
     * Inbound only: SHA-256 over subject, bodies and attachments. From 0.3.0
     * on, two more follow, with dots between them: over the attachments' types,
     * and over the headers that are compared. Either can be empty.
     */
    contentHash: v.optional(v.string()),
    /** Inbound only: the stored text was derived from the HTML (set only when true). */
    textFromHtml: v.optional(v.literal(true)),
    /** Inbound only: a field was cut to fit the bounds (set only when true). */
    truncated: v.optional(v.boolean()),
    /**
     * Inbound only: ids it cites were left out of `inReplyTo` or `references`
     * (set only when true, never before 0.3.0).
     */
    citedIdsCut: v.optional(v.literal(true)),
    /**
     * Inbound only: the header block isn't written as the standard says, or a
     * `From` didn't fit whole (set only when true, never before 0.3.0).
     */
    malformedHeaders: v.optional(v.literal(true)),
    /**
     * Inbound only: it arrived with no tenant and took its parent's (the
     * sender was one of that outbound message's recipients).
     */
    tenantAdopted: v.optional(v.literal(true)),
    /**
     * Inbound only: an inbound message that isn't the same mail, or may be a
     * forged copy of it, already used this Message-ID. The same mail that is
     * delivered to another address, or again with better verdicts, is a message
     * of its own too, and doesn't count as one.
     */
    messageIdReused: v.optional(v.boolean()),
    /** Set by `cleanup` once the bodies and attachments have been removed. */
    bodiesPurgedAt: v.optional(v.number()),
    /**
     * Outbound only: set by `cleanup` while it has removed some of the
     * attachments and has the rest, and the bodies, still to remove. Such a
     * message must not be sent. `bodiesPurgedAt` replaces it.
     */
    bodiesPurging: v.optional(v.literal(true)),
    /**
     * Outbound only: a forward of the inbound message `of`. Its bodies are
     * composed at delivery (from the original and the stored note); `omitted`
     * lists the original's files left off to fit the provider's limits, and
     * (`reason: "type"`) those of a type the provider refuses.
     */
    forward: v.optional(
      v.object({
        of: v.id("messages"),
        omitted: v.array(
          v.object({
            filename: v.string(),
            size: v.number(),
            reason: v.optional(v.literal("type")),
          }),
        ),
        noteTextStorageId: v.optional(v.id("_storage")),
        noteHtmlStorageId: v.optional(v.id("_storage")),
      }),
    ),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_status_purged", ["status", "bodiesPurgedAt"])
    .index("by_tenant_rfcMessageId", ["tenant", "rfcMessageId"])
    /** Parent lookup for inbound mail that arrived with no tenant. */
    .index("by_rfcMessageId", ["rfcMessageId"])
    .index("by_provider_providerId", ["provider", "providerId"])
    .index("by_tenant_thread", ["tenant", "threadId"])
    .index("by_tenant_idempotencyKey", ["tenant", "idempotencyKey"])
    .index("by_status_updatedAt", ["status", "updatedAt"]),

  attachments: defineTable({
    /** Unset until a send links it; an attachment links to one message only. */
    messageId: v.optional(v.id("messages")),
    /** The tenant it was stored for; only that tenant's sends may link it. */
    tenant: v.optional(v.string()),
    storageId: v.id("_storage"),
    filename: v.string(),
    contentType: v.string(),
    size: v.number(),
    contentId: v.optional(v.string()),
    disposition: vDisposition,
  })
    .index("by_message", ["messageId"])
    .index("by_storageId", ["storageId"]),

  /** Delivery events from webhooks, kept even when no message matches. */
  events: defineTable({
    /** The webhook route's tenant, which scopes matching and de-duplication. */
    tenant: v.optional(v.string()),
    messageId: v.optional(v.id("messages")),
    provider: vProviderName,
    providerId: v.string(),
    providerEventId: v.string(),
    type: vEventType,
    bounceType: v.optional(
      v.union(v.literal("hard"), v.literal("soft"), v.literal("undetermined")),
    ),
    at: v.number(),
    detail: v.optional(v.string()),
    /** True when no message of ours carries `providerId`. */
    orphan: v.boolean(),
    /**
     * Orphans only: the addresses the event named (empty when the provider
     * didn't name them), kept so it can be applied when a message records
     * `providerId` later. Cleared once it is.
     */
    recipients: v.optional(v.array(v.string())),
    rfcMessageId: v.optional(v.string()),
  })
    .index("by_tenant_provider_eventId", [
      "tenant",
      "provider",
      "providerEventId",
    ])
    .index("by_message", ["messageId"])
    .index("by_provider_providerId_orphan", [
      "provider",
      "providerId",
      "orphan",
    ])
    /**
     * `cleanup`, for `purge` and `orphanedEventsOlderThanMs`: orphans by age
     * (the implicit `_creationTime`).
     */
    .index("by_orphan", ["orphan"]),

  /** Inbound mail, one row per provider notification (or raw hand-in). */
  inbound: defineTable({
    provider: vInboundProvider,
    providerId: v.optional(v.string()),
    tenant: v.optional(v.string()),
    /** `tenant` was adopted from our message the mail answers, not the route's. */
    tenantAdopted: v.optional(v.literal(true)),
    /**
     * What the provider told us: where the content lives, who it was for. Once
     * the message is stored, `recipients` leaves out the addresses that had the
     * same mail in an earlier one.
     */
    notification: v.optional(vInboundNotification),
    source: v.optional(v.string()),
    /** Verdicts the caller handed to `receiveRaw`. */
    verdicts: v.optional(vVerdicts),
    state: vInboundState,
    messageId: v.optional(v.id("messages")),
    rawStorageId: v.optional(v.id("_storage")),
    failure: v.optional(v.string()),
    /** Scheduled fetch re-attempts used so far. */
    attempts: v.optional(v.number()),
    /** Times it was queued to be taken in, from 2 on, until it is stored. */
    tries: v.optional(v.number()),
    /**
     * The run it waits for, while it is `received` or `fetched` (never before
     * 0.3.0).
     */
    run: v.optional(v.object({ workId: vWorkId, rerun: v.optional(vRerun) })),
    /** Files that are stored already for the message that isn't yet. */
    heldFiles: v.optional(v.array(v.id("_storage"))),
    appNote: v.optional(v.string()),
    /**
     * Set by `cleanup` once the message bodies and raw MIME are gone, and by
     * `purge.inbound` on the tombstone it leaves (`appNote: "purged"`).
     */
    purgedAt: v.optional(v.number()),
  })
    .index("by_state_purged", ["state", "purgedAt"])
    /** `cleanup`'s purge: rows in a state by age (the implicit `_creationTime`). */
    .index("by_state", ["state"])
    .index("by_tenant_provider_providerId", [
      "tenant",
      "provider",
      "providerId",
    ])
    /** `accept`: a no-tenant redelivery of mail that adopted a tenant. */
    .index("by_provider_providerId_tenantAdopted", [
      "provider",
      "providerId",
      "tenantAdopted",
    ])
    .index("by_tenant_state", ["tenant", "state"])
    /** `purge.inbound`: every row that points at a message. */
    .index("by_messageId", ["messageId"]),

  suppressions: defineTable({
    tenant: v.optional(v.string()),
    address: v.string(),
    reason: vSuppressionReason,
    sourceMessageId: v.optional(v.id("messages")),
    createdAt: v.number(),
  }).index("by_tenant_address", ["tenant", "address"]),

  /**
   * One GCRA "theoretical arrival time" per budget, keyed by provider name:
   * the earliest a fetch could start if the budget had no burst left.
   */
  rateLimits: defineTable({ key: v.string(), tat: v.number() }).index(
    "by_key",
    ["key"],
  ),

  unsubscribes: defineTable({
    tenant: v.optional(v.string()),
    address: v.string(),
    category: v.string(),
    createdAt: v.number(),
  }).index("by_tenant_address_category", ["tenant", "address", "category"]),
});
