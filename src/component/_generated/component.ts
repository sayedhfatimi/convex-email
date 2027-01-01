/* eslint-disable */
/**
 * Generated `ComponentApi` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type { FunctionReference } from "convex/server";

/**
 * A utility for referencing a Convex component's exposed API.
 *
 * Useful when expecting a parameter like `components.myComponent`.
 * Usage:
 * ```ts
 * async function myFunction(ctx: QueryCtx, component: ComponentApi) {
 *   return ctx.runQuery(component.someFile.someQuery, { ...args });
 * }
 * ```
 */
export type ComponentApi<Name extends string | undefined = string | undefined> =
  {
    attachments: {
      register: FunctionReference<
        "mutation",
        "internal",
        {
          contentId?: string;
          contentType?: string;
          disposition?: "attachment" | "inline";
          filename: string;
          storageId: string;
          tenant?: string;
        },
        string,
        Name
      >;
      store: FunctionReference<
        "mutation",
        "internal",
        {
          bytes: ArrayBuffer;
          contentId?: string;
          contentType: string;
          disposition?: "attachment" | "inline";
          filename: string;
          tenant?: string;
        },
        string,
        Name
      >;
      uploadUrl: FunctionReference<"mutation", "internal", {}, string, Name>;
    };
    cleanup: {
      run: FunctionReference<
        "mutation",
        "internal",
        {
          olderThanMs: number;
          orphanedEventsOlderThanMs?: number;
          purge?: boolean;
        },
        { more: boolean; removed: number },
        Name
      >;
    };
    forward: {
      enqueue: FunctionReference<
        "mutation",
        "internal",
        {
          config: {
            adapterOptions: { resend?: { ownDomains: Array<string> } };
            credentialsHandle: string;
            defaultTenant?: string;
            inboundFetchRate?: {
              resend?: { burst?: number; perSecond: number } | false;
              ses?: { burst?: number; perSecond: number } | false;
            };
            keepRawMime: boolean;
            messageIdDomain?: string;
            onEventHandle?: string;
            onInboundFailedHandle?: string;
            onInboundHandle?: string;
            onUnsubscribeHandle?: string;
            providers: Array<"resend" | "ses">;
            sendVia: "resend" | "ses";
            testAllowlist: Array<string>;
            testMode: boolean;
            trustedAuthServIds?: Array<string>;
            unsubscribe?: { mailto?: string; url: string };
          };
          forward: {
            attachments?: boolean;
            bcc?: string | Array<string>;
            category?: string;
            cc?: string | Array<string>;
            from: string;
            idempotencyKey?: string;
            inbound: string;
            note?: { html?: string; text?: string };
            replyTo?: string | Array<string>;
            stream?: "transactional" | "bulk";
            subject?: string;
            tags?: Record<string, string>;
            tenant?: string;
            to: string | Array<string>;
          };
        },
        {
          deduplicated: boolean;
          messageId: string;
          status:
            | "received"
            | "queued"
            | "test"
            | "suppressed"
            | "sending"
            | "sent"
            | "delivery_delayed"
            | "delivered"
            | "bounced"
            | "complained"
            | "failed"
            | "rejected";
        },
        Name
      >;
    };
    inbound: {
      listUnhandled: FunctionReference<
        "query",
        "internal",
        {
          after?: { id: string; receivedAt: number };
          limit: number;
          tenant?: string;
        },
        Array<{
          appNote?: string;
          failure?: string;
          from?: string;
          id: string;
          messageId?: string;
          provider: "resend" | "ses" | "raw";
          providerId?: string;
          receivedAt: number;
          source?: string;
          state: "received" | "fetched" | "handled" | "unhandled" | "failed";
          subject?: string;
          tenant?: string;
        }>,
        Name
      >;
      receiveRaw: FunctionReference<
        "action",
        "internal",
        {
          config: {
            adapterOptions: { resend?: { ownDomains: Array<string> } };
            credentialsHandle: string;
            defaultTenant?: string;
            inboundFetchRate?: {
              resend?: { burst?: number; perSecond: number } | false;
              ses?: { burst?: number; perSecond: number } | false;
            };
            keepRawMime: boolean;
            messageIdDomain?: string;
            onEventHandle?: string;
            onInboundFailedHandle?: string;
            onInboundHandle?: string;
            onUnsubscribeHandle?: string;
            providers: Array<"resend" | "ses">;
            sendVia: "resend" | "ses";
            testAllowlist: Array<string>;
            testMode: boolean;
            trustedAuthServIds?: Array<string>;
            unsubscribe?: { mailto?: string; url: string };
          };
          mime: ArrayBuffer;
          source: string;
          tenant?: string;
          verdicts?: {
            dkim?:
              | "pass"
              | "fail"
              | "softfail"
              | "neutral"
              | "none"
              | "temperror"
              | "permerror";
            dmarc?:
              | "pass"
              | "fail"
              | "softfail"
              | "neutral"
              | "none"
              | "temperror"
              | "permerror";
            spam?: "pass" | "fail" | "gray" | "processing_failed";
            spf?:
              | "pass"
              | "fail"
              | "softfail"
              | "neutral"
              | "none"
              | "temperror"
              | "permerror";
            virus?: "pass" | "fail" | "gray" | "processing_failed";
          };
        },
        string,
        Name
      >;
      retry: FunctionReference<
        "action",
        "internal",
        { id: string },
        {
          acted: boolean;
          state: "received" | "fetched" | "handled" | "unhandled" | "failed";
        },
        Name
      >;
    };
    purge: {
      inbound: FunctionReference<
        "mutation",
        "internal",
        { id: string; tenant?: string },
        { purged: boolean },
        Name
      >;
      message: FunctionReference<
        "mutation",
        "internal",
        { id: string; tenant?: string },
        { purged: boolean; reason?: "in_flight" },
        Name
      >;
    };
    queries: {
      attachmentUrl: FunctionReference<
        "query",
        "internal",
        { attachmentId: string },
        string | null,
        Name
      >;
      body: FunctionReference<
        "action",
        "internal",
        { messageId: string },
        { html?: string; text?: string },
        Name
      >;
      get: FunctionReference<
        "query",
        "internal",
        { messageId: string },
        {
          attachments: Array<{
            contentId?: string;
            contentType: string;
            disposition: "attachment" | "inline";
            filename: string;
            id: string;
            size: number;
          }>;
          bcc: Array<string>;
          bodiesPurged: boolean;
          category?: string;
          cc: Array<string>;
          createdAt: number;
          deliveryAmbiguous: boolean;
          direction: "outbound" | "inbound";
          error?: string;
          events: Array<{
            at: number;
            bounceType?: "hard" | "soft" | "undetermined";
            detail?: string;
            type:
              | "sent"
              | "delivered"
              | "delivery_delayed"
              | "bounced"
              | "complained"
              | "failed"
              | "rejected";
          }>;
          forwardOf?: string;
          from: string;
          htmlUrl: string | null;
          id: string;
          inReplyTo?: string;
          malformedHeaders?: true;
          provider: "resend" | "ses" | "raw";
          replyTo: Array<string>;
          rfcMessageId: string;
          status:
            | "received"
            | "queued"
            | "test"
            | "suppressed"
            | "sending"
            | "sent"
            | "delivery_delayed"
            | "delivered"
            | "bounced"
            | "complained"
            | "failed"
            | "rejected";
          stream: "transactional" | "bulk";
          subject: string;
          suppressedRecipients: Array<string>;
          tags: Record<string, string>;
          tenant?: string;
          tenantAdopted: boolean;
          textFromHtml: boolean;
          textUrl: string | null;
          threadId: string;
          to: Array<string>;
          truncated: boolean;
          updatedAt: number;
          verdicts?: {
            dkim?:
              | "pass"
              | "fail"
              | "softfail"
              | "neutral"
              | "none"
              | "temperror"
              | "permerror";
            dmarc?:
              | "pass"
              | "fail"
              | "softfail"
              | "neutral"
              | "none"
              | "temperror"
              | "permerror";
            spam?: "pass" | "fail" | "gray" | "processing_failed";
            spf?:
              | "pass"
              | "fail"
              | "softfail"
              | "neutral"
              | "none"
              | "temperror"
              | "permerror";
            virus?: "pass" | "fail" | "gray" | "processing_failed";
          };
        } | null,
        Name
      >;
      status: FunctionReference<
        "query",
        "internal",
        { messageId: string },
        | "received"
        | "queued"
        | "test"
        | "suppressed"
        | "sending"
        | "sent"
        | "delivery_delayed"
        | "delivered"
        | "bounced"
        | "complained"
        | "failed"
        | "rejected"
        | null,
        Name
      >;
    };
    send: {
      enqueue: FunctionReference<
        "mutation",
        "internal",
        {
          config: {
            adapterOptions: { resend?: { ownDomains: Array<string> } };
            credentialsHandle: string;
            defaultTenant?: string;
            inboundFetchRate?: {
              resend?: { burst?: number; perSecond: number } | false;
              ses?: { burst?: number; perSecond: number } | false;
            };
            keepRawMime: boolean;
            messageIdDomain?: string;
            onEventHandle?: string;
            onInboundFailedHandle?: string;
            onInboundHandle?: string;
            onUnsubscribeHandle?: string;
            providers: Array<"resend" | "ses">;
            sendVia: "resend" | "ses";
            testAllowlist: Array<string>;
            testMode: boolean;
            trustedAuthServIds?: Array<string>;
            unsubscribe?: { mailto?: string; url: string };
          };
          message: {
            attachments?: Array<string>;
            bcc?: string | Array<string>;
            category?: string;
            cc?: string | Array<string>;
            from: string;
            headers?: Array<{ name: string; value: string }>;
            html?: string;
            idempotencyKey?: string;
            inReplyTo?: string | string;
            replyTo?: string | Array<string>;
            stream?: "transactional" | "bulk";
            subject: string;
            tags?: Record<string, string>;
            tenant?: string;
            text?: string;
            to: string | Array<string>;
          };
        },
        {
          deduplicated: boolean;
          messageId: string;
          status:
            | "received"
            | "queued"
            | "test"
            | "suppressed"
            | "sending"
            | "sent"
            | "delivery_delayed"
            | "delivered"
            | "bounced"
            | "complained"
            | "failed"
            | "rejected";
        },
        Name
      >;
      retry: FunctionReference<
        "mutation",
        "internal",
        { force?: boolean; messageId: string },
        "queued" | "suppressed" | "test",
        Name
      >;
    };
    status: {
      ping: FunctionReference<"query", "internal", {}, "ok", Name>;
    };
    suppression: {
      add: FunctionReference<
        "mutation",
        "internal",
        { address: string; reason: "manual"; tenant?: string },
        null,
        Name
      >;
      list: FunctionReference<
        "query",
        "internal",
        {
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
          tenant?: string;
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{
            address: string;
            createdAt: number;
            reason: "hard_bounce" | "complaint" | "manual";
            tenant?: string;
          }>;
          pageStatus?: "SplitRecommended" | "SplitRequired" | null;
          splitCursor?: string | null;
        },
        Name
      >;
      remove: FunctionReference<
        "mutation",
        "internal",
        { address: string; tenant?: string },
        null,
        Name
      >;
    };
    unsubscribe: {
      handle: FunctionReference<
        "action",
        "internal",
        {
          config: {
            adapterOptions: { resend?: { ownDomains: Array<string> } };
            credentialsHandle: string;
            defaultTenant?: string;
            inboundFetchRate?: {
              resend?: { burst?: number; perSecond: number } | false;
              ses?: { burst?: number; perSecond: number } | false;
            };
            keepRawMime: boolean;
            messageIdDomain?: string;
            onEventHandle?: string;
            onInboundFailedHandle?: string;
            onInboundHandle?: string;
            onUnsubscribeHandle?: string;
            providers: Array<"resend" | "ses">;
            sendVia: "resend" | "ses";
            testAllowlist: Array<string>;
            testMode: boolean;
            trustedAuthServIds?: Array<string>;
            unsubscribe?: { mailto?: string; url: string };
          };
          method: "GET" | "POST";
          token: string;
        },
        { address?: string; category?: string; ok: boolean },
        Name
      >;
      list: FunctionReference<
        "query",
        "internal",
        { address: string; tenant?: string },
        Array<{
          address: string;
          category: string;
          createdAt: number;
          tenant?: string;
        }>,
        Name
      >;
      set: FunctionReference<
        "mutation",
        "internal",
        {
          address: string;
          category: string;
          tenant?: string;
          unsubscribed: boolean;
        },
        null,
        Name
      >;
    };
    webhooks: {
      ingest: FunctionReference<
        "action",
        "internal",
        {
          config: {
            adapterOptions: { resend?: { ownDomains: Array<string> } };
            credentialsHandle: string;
            defaultTenant?: string;
            inboundFetchRate?: {
              resend?: { burst?: number; perSecond: number } | false;
              ses?: { burst?: number; perSecond: number } | false;
            };
            keepRawMime: boolean;
            messageIdDomain?: string;
            onEventHandle?: string;
            onInboundFailedHandle?: string;
            onInboundHandle?: string;
            onUnsubscribeHandle?: string;
            providers: Array<"resend" | "ses">;
            sendVia: "resend" | "ses";
            testAllowlist: Array<string>;
            testMode: boolean;
            trustedAuthServIds?: Array<string>;
            unsubscribe?: { mailto?: string; url: string };
          };
          provider: "resend" | "ses";
          request: {
            body: string;
            headers: Record<string, string>;
            tenant?: string;
          };
        },
        { body: string; status: number },
        Name
      >;
    };
  };
