import {
  createFunctionHandle,
  type FunctionReference,
  type FunctionReturnType,
  type GenericActionCtx,
  type GenericDataModel,
  type GenericMutationCtx,
  type GenericQueryCtx,
  httpActionGeneric,
  type PaginationOptions,
  type PublicHttpAction,
} from "convex/server";
import { getConvexSize } from "convex/values";
import type { ComponentApi } from "../component/_generated/component.js";
import { fetchRateError } from "../shared/fetchRate.js";
import type {
  CredentialPurpose,
  EventForApp,
  InboundFailedForApp,
  InboundForApp,
  MessageStatus,
  ProviderName,
  ResendCredentials,
  RuntimeConfig,
  SesCredentials,
  Stream,
  UnsubscribeCredentials,
  UnsubscribeForApp,
} from "../shared/types.js";

export { readMessageIds } from "../shared/mailIds.js";
export { isRefusedFile } from "../shared/refusedFiles.js";
export type {
  CredentialPurpose,
  EventForApp,
  EventType,
  FetchRate,
  InboundFailedForApp,
  InboundForApp,
  MessageStatus,
  ProviderName,
  ResendCredentials,
  SesCredentials,
  Stream,
  UnsubscribeCredentials,
  UnsubscribeForApp,
} from "../shared/types.js";
export {
  vCredentialPurpose,
  vEventForApp,
  vInboundFailedForApp,
  vInboundForApp,
  vProviderName,
  vUnsubscribeForApp,
} from "../shared/validators.js";

/** The most that Convex passes to a function: a list with its arguments in it. */
const MAX_ARGUMENTS = 16 * 1024 * 1024;

export type MessageId = string;
export type AttachmentId = string;
export type InboundId = string;

type Verdict = NonNullable<InboundForApp["verdicts"]["spf"]>;
type ScanVerdict = NonNullable<InboundForApp["verdicts"]["spam"]>;
export type Verdicts = {
  spf?: Verdict;
  dkim?: Verdict;
  dmarc?: Verdict;
  spam?: ScanVerdict;
  virus?: ScanVerdict;
};

export type MessageView = NonNullable<
  FunctionReturnType<ComponentApi["queries"]["get"]>
>;
export type InboundView = FunctionReturnType<
  ComponentApi["inbound"]["listUnhandled"]
>[number];

export type SendInput = {
  from: string;
  to: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  replyTo?: string | string[];
  subject: string;
  html?: string;
  text?: string;
  attachments?: AttachmentId[];
  /** A component message id or an RFC Message-ID. */
  inReplyTo?: string;
  /** Unsubscribe category; adds List-Unsubscribe headers. */
  category?: string;
  tenant?: string;
  stream?: Stream;
  tags?: Record<string, string>;
  headers?: { name: string; value: string }[];
  idempotencyKey?: string;
};

export type ForwardInput = {
  /** The component message id of an inbound message. */
  inbound: MessageId;
  from: string;
  to: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  /**
   * Defaults to the original's Reply-To, else its From; invalid addresses
   * are dropped, and it is left unset when none is valid.
   */
  replyTo?: string | string[];
  /** Defaults to "Fwd: " + the original subject. */
  subject?: string;
  /** Your own words, placed above the forwarded message. */
  note?: { text?: string; html?: string };
  /**
   * Defaults to true; files past the provider's limits, or of a type it
   * refuses, are left off and listed in the body.
   */
  attachments?: boolean;
  /** Unsubscribe category; adds List-Unsubscribe headers. */
  category?: string;
  tags?: Record<string, string>;
  tenant?: string;
  idempotencyKey?: string;
  stream?: Stream;
};

export type EmailOptions = {
  /** Every provider this deployment talks to. */
  providers: ProviderName[];
  /**
   * The provider that sends new mail. Receiving doesn't depend on it: send on
   * one provider while the other receives, or change it to move sending.
   */
  sendVia: ProviderName;
  /** App function returning the credentials for `{ provider, tenant, purpose }`. */
  credentials: FunctionReference<
    "action",
    "internal",
    {
      provider: ProviderName | null;
      tenant: string | null;
      purpose: CredentialPurpose;
    },
    ResendCredentials | SesCredentials | UnsubscribeCredentials
  >;
  onInbound?: FunctionReference<
    "mutation",
    "internal",
    InboundForApp,
    { handled: boolean; note?: string }
  >;
  /**
   * Called when an inbound mail ends `failed`: it couldn't be taken in, and
   * isn't tried again by itself. Runs in the transaction that ends it, so each
   * time it does is told once. If it throws, the mail is `failed` all the same.
   */
  onInboundFailed?: FunctionReference<
    "mutation",
    "internal",
    InboundFailedForApp,
    null
  >;
  onEvent?: FunctionReference<"mutation", "internal", EventForApp, null>;
  /**
   * Called, through a queue, when a recipient's one-click unsubscribe stores a
   * new opt-out. Not called for `unsubscribes.set`, for a repeat POST, or for
   * opt-outs stored before it was configured.
   */
  onUnsubscribe?: FunctionReference<
    "mutation",
    "internal",
    UnsubscribeForApp,
    null
  >;
  /** Default `true`: only allowlisted recipients are really sent to. */
  testMode?: boolean;
  testAllowlist?: string[];
  /** Default tenant for calls that do not pass one. */
  tenant?: string;
  resend?: { ownDomains: string[] };
  unsubscribe?: { url: string; mailto?: string };
  keepRawMime?: boolean;
  messageIdDomain?: string;
  /** `Authentication-Results` authserv-ids to trust for inbound verdicts. */
  trustedAuthServIds?: string[];
  /**
   * How fast inbound mail is fetched from each provider; `false` turns the
   * limit off. Defaults: Resend `{ perSecond: 1 }`, SES none. Fetches past
   * the budget wait for their slot; none are dropped.
   */
  inboundFetchRate?: RuntimeConfig["inboundFetchRate"];
};

type QueryCtx = Pick<GenericQueryCtx<GenericDataModel>, "runQuery">;
type MutationCtx = Pick<
  GenericMutationCtx<GenericDataModel>,
  "runQuery" | "runMutation"
>;
type ActionCtx = Pick<
  GenericActionCtx<GenericDataModel>,
  "runQuery" | "runMutation" | "runAction"
>;
// Convex types `runQuery` and `runMutation` differently in an action context,
// so each method accepts either kind; the calls themselves are identical.
type RunQueryCtx = QueryCtx | MutationCtx | ActionCtx;
type RunMutationCtx = MutationCtx | ActionCtx;
type RunActionCtx = ActionCtx;

const asQuery = (ctx: RunQueryCtx) => ctx as QueryCtx;
const asMutation = (ctx: RunMutationCtx) => ctx as MutationCtx;

const TENANT = /^[A-Za-z0-9._~-]{1,128}$/;
const MAX_TOKEN = 2048;
const TEXT = { "content-type": "text/plain; charset=utf-8" };

const plain = (status: number, body: string, extra?: HeadersInit) =>
  new Response(body, { status, headers: { ...TEXT, ...extra } });

export class Email {
  constructor(
    public component: ComponentApi,
    public options: EmailOptions,
  ) {
    if (!options.providers.includes(options.sendVia)) {
      throw new Error(
        `sendVia "${options.sendVia}" is not among the configured providers`,
      );
    }
    if (
      options.providers.includes("resend") &&
      options.onInbound &&
      ownDomains(options).length === 0
    ) {
      throw new Error(
        'resend.ownDomains is required when "resend" is a provider and onInbound is set: without it every Resend inbound message is ignored',
      );
    }
    for (const [provider, rate] of Object.entries(
      options.inboundFetchRate ?? {},
    )) {
      // Past the types (plain JS), an unknown key would fail every call.
      if (provider !== "resend" && provider !== "ses") {
        throw new Error(
          `inboundFetchRate: unknown provider "${provider}" (expected "resend" or "ses")`,
        );
      }
      if (rate === false || rate === undefined) continue;
      const field = fetchRateError(rate);
      if (field === "perSecond") {
        throw new Error(
          `inboundFetchRate.${provider}.perSecond must be a finite number above 0`,
        );
      }
      if (field === "burst") {
        throw new Error(
          `inboundFetchRate.${provider}.burst must be a whole number of at least 1`,
        );
      }
    }
  }

  /** The per-call config the component stores; it never carries credentials. */
  private async config(): Promise<RuntimeConfig> {
    // Handles are created on each call: they need a live function context.
    const h = (ref: FunctionReference<"action" | "mutation", "internal">) =>
      createFunctionHandle(ref as never) as Promise<string>;
    const o = this.options;
    return {
      providers: o.providers,
      sendVia: o.sendVia,
      credentialsHandle: await h(o.credentials),
      onInboundHandle: o.onInbound ? await h(o.onInbound) : undefined,
      onInboundFailedHandle: o.onInboundFailed
        ? await h(o.onInboundFailed)
        : undefined,
      onEventHandle: o.onEvent ? await h(o.onEvent) : undefined,
      onUnsubscribeHandle: o.onUnsubscribe
        ? await h(o.onUnsubscribe)
        : undefined,
      testMode: o.testMode ?? true,
      testAllowlist: o.testAllowlist ?? [],
      defaultTenant: o.tenant,
      adapterOptions: o.resend
        ? { resend: { ...o.resend, ownDomains: ownDomains(o) } }
        : {},
      unsubscribe: o.unsubscribe,
      keepRawMime: o.keepRawMime ?? false,
      messageIdDomain: o.messageIdDomain,
      trustedAuthServIds: o.trustedAuthServIds,
      inboundFetchRate: o.inboundFetchRate,
    };
  }

  /** Queue a message. Returns at once; delivery happens in the background. */
  async send(ctx: RunMutationCtx, msg: SendInput): Promise<MessageId> {
    const { messageId } = await asMutation(ctx).runMutation(
      this.component.send.enqueue,
      {
        config: await this.config(),
        message: msg,
      },
    );
    return messageId;
  }

  /**
   * Queue a forward of an inbound message (the inline-forward style).
   * Returns at once; delivery happens in the background.
   *
   * The body is composed at delivery: the optional `note`, then a "Forwarded
   * message" block (From/Date/Subject/To/Cc), then the original body. The
   * original's attachments are included by default (`attachments: false`
   * leaves them off); files that would push the message past the provider's
   * size limits, or of a type it refuses (by extension, such as `.exe`), are
   * left off and listed in the body. The default subject is
   * "Fwd: " plus the original subject, and the default Reply-To is the
   * original's Reply-To, else its From (invalid addresses are dropped; unset
   * when none is valid).
   *
   * Throws for a non-inbound message, a message from another tenant, a
   * message whose body `cleanup` already removed, or an original too large
   * for the provider's message limit even before attachments.
   *
   * The component cannot authorize the caller: the app must. Derive who may
   * forward, and to which address, from `ctx.auth` in the calling mutation,
   * and never trust ids from args blindly.
   */
  async forward(ctx: RunMutationCtx, f: ForwardInput): Promise<MessageId> {
    const { messageId } = await asMutation(ctx).runMutation(
      this.component.forward.enqueue,
      {
        config: await this.config(),
        forward: f,
      },
    );
    return messageId;
  }

  /**
   * Queue a `failed` message again (delivery gave up after its retries).
   * Throws for any other status, or when the provider accepted the message
   * and reported the failure afterwards. When an attempt got no answer from
   * the provider (a network error or timeout) the message may already have
   * been delivered: that is refused unless `force` is set. A message whose
   * body or files `cleanup` has removed, even in part, is always refused:
   * send it again as a new message. Suppression and
   * unsubscribes are checked again, and test mode is applied again from the
   * stored config. Returns `queued`, `suppressed` when no To recipient
   * remains, or `test` when test mode is on and a recipient is not in the
   * allowlist (nothing is sent). A retry that queues clears `deliveryAmbiguous`.
   */
  async retrySend(
    ctx: RunMutationCtx,
    id: MessageId,
    opts: { force?: boolean } = {},
  ): Promise<"queued" | "suppressed" | "test"> {
    return await asMutation(ctx).runMutation(this.component.send.retry, {
      messageId: id,
      ...(opts.force ? { force: true } : {}),
    });
  }

  async storeAttachment(
    ctx: RunMutationCtx,
    a: {
      bytes: ArrayBuffer;
      filename: string;
      contentType: string;
      contentId?: string;
      disposition?: "attachment" | "inline";
      tenant?: string;
    },
  ): Promise<AttachmentId> {
    return await asMutation(ctx).runMutation(this.component.attachments.store, {
      ...a,
      tenant: a.tenant ?? this.options.tenant,
    });
  }

  async attachmentUploadUrl(ctx: RunMutationCtx): Promise<string> {
    return await asMutation(ctx).runMutation(
      this.component.attachments.uploadUrl,
      {},
    );
  }

  async registerUpload(
    ctx: RunMutationCtx,
    a: {
      storageId: string;
      filename: string;
      contentType: string;
      tenant?: string;
    },
  ): Promise<AttachmentId> {
    return await asMutation(ctx).runMutation(
      this.component.attachments.register,
      {
        ...a,
        tenant: a.tenant ?? this.options.tenant,
      },
    );
  }

  async status(ctx: RunQueryCtx, id: MessageId): Promise<MessageStatus | null> {
    return await asQuery(ctx).runQuery(this.component.queries.status, {
      messageId: id,
    });
  }

  async get(ctx: RunQueryCtx, id: MessageId): Promise<MessageView | null> {
    return await asQuery(ctx).runQuery(this.component.queries.get, {
      messageId: id,
    });
  }

  /**
   * The text and HTML of a stored message (read it when an inbound message
   * arrived `bodyByReference`). An action context is needed: only actions
   * can read file storage.
   */
  async inboundBody(
    ctx: RunActionCtx,
    id: MessageId,
  ): Promise<{ text?: string; html?: string }> {
    return await ctx.runAction(this.component.queries.body, {
      messageId: id,
    });
  }

  async attachmentUrl(
    ctx: RunQueryCtx,
    id: AttachmentId,
  ): Promise<string | null> {
    return await asQuery(ctx).runQuery(this.component.queries.attachmentUrl, {
      attachmentId: id,
    });
  }

  /**
   * Hand in a raw RFC 822 message the app already holds, of a little less than
   * 16 MiB: Convex passes no more to a function, with the other arguments.
   */
  async receiveRaw(
    ctx: RunActionCtx,
    a: {
      mime: ArrayBuffer;
      tenant?: string;
      source: string;
      verdicts?: Verdicts;
    },
  ): Promise<InboundId> {
    const args = { config: await this.config(), ...a };
    const { mime, ...others } = args;
    const max =
      MAX_ARGUMENTS - getConvexSize([{ ...others, mime: new ArrayBuffer(0) }]);
    if (mime.byteLength > max) {
      throw new Error(
        `receiveRaw can take ${max} bytes of mail here, as Convex passes 16 MiB with the other arguments; this one is ${mime.byteLength} bytes`,
      );
    }
    return await ctx.runAction(this.component.inbound.receiveRaw, args);
  }

  /**
   * An HTTP action for a provider's webhook. With `tenantPathPrefix` (the
   * route's own `pathPrefix`, e.g. "/email/webhook/ses/") exactly one segment
   * after the prefix is the tenant; anything else is a 400.
   */
  webhookHandler(
    provider: ProviderName,
    opts: { tenantPathPrefix?: string } = {},
  ): PublicHttpAction {
    const prefix = opts.tenantPathPrefix;
    if (
      prefix !== undefined &&
      !(prefix.startsWith("/") && prefix.endsWith("/"))
    ) {
      throw new Error("tenantPathPrefix must start and end with /");
    }
    return httpActionGeneric(async (ctx, request) => {
      let tenant: string | undefined;
      if (prefix !== undefined) {
        const tenantFromRequest = tenantAfterPrefix(
          new URL(request.url).pathname,
          prefix,
        );
        if (tenantFromRequest === null) return plain(400, "invalid tenant");
        tenant = tenantFromRequest;
      }
      return await this.handleWebhook(ctx, request, provider, { tenant });
    });
  }

  /**
   * Handle one provider webhook request: what `webhookHandler` does after it
   * has resolved the tenant. Call it from your own `httpAction` to filter or
   * route requests first. A body can be read only once, so read it for your
   * own check from `request.clone()`.
   */
  async handleWebhook(
    ctx: RunActionCtx,
    request: Request,
    provider: ProviderName,
    opts: { tenant?: string } = {},
  ): Promise<Response> {
    try {
      const headers: Record<string, string> = {};
      request.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      const body = await request.text();
      const reply = await ctx.runAction(this.component.webhooks.ingest, {
        config: await this.config(),
        provider,
        request: { headers, body, tenant: opts.tenant },
      });
      return plain(reply.status, reply.body);
    } catch {
      // Nothing from the failure leaves: it may name a credential.
      return plain(500, "webhook error");
    }
  }

  /**
   * An HTTP action for the unsubscribe link. POST (RFC 8058 one-click) records
   * the unsubscribe; GET only checks the link, then redirects to
   * `redirectTo?ok=1&category=…` (or `ok=0`) when set.
   */
  unsubscribeHandler(opts: { redirectTo?: string } = {}): PublicHttpAction {
    return httpActionGeneric(async (ctx, request) => {
      const method = request.method;
      if (method !== "GET" && method !== "POST") {
        return plain(405, "method not allowed", { allow: "GET, POST" });
      }
      let token = new URL(request.url).searchParams.get("t");
      if (token === null && method === "POST") {
        const type = request.headers.get("content-type") ?? "";
        if (
          type.toLowerCase().startsWith("application/x-www-form-urlencoded")
        ) {
          const text = await request.text();
          if (text.length <= MAX_TOKEN * 2) {
            token = new URLSearchParams(text).get("t");
          }
        }
      }
      let result: { ok: boolean; category?: string } = { ok: false };
      if (token !== null && token !== "" && token.length <= MAX_TOKEN) {
        try {
          result = await ctx.runAction(this.component.unsubscribe.handle, {
            config: await this.config(),
            method,
            token,
          });
        } catch {
          result = { ok: false };
        }
      }
      if (method === "POST") {
        return plain(result.ok ? 200 : 400, result.ok ? "ok" : "invalid link");
      }
      // GET never records. The app's page (or ours) POSTs the token back.
      if (opts.redirectTo !== undefined) {
        const [base, hash] = splitHash(opts.redirectTo);
        const query =
          result.ok && token !== null
            ? `ok=1&category=${encodeURIComponent(result.category ?? "")}&t=${encodeURIComponent(token)}`
            : "ok=0";
        const sep = base.includes("?") ? "&" : "?";
        return new Response(null, {
          status: 302,
          headers: {
            location: `${base}${sep}${query}${hash}`,
            "referrer-policy": "no-referrer",
            "cache-control": "no-store",
          },
        });
      }
      if (!result.ok || token === null) return plain(400, "invalid link");
      return new Response(confirmPage(new URL(request.url).pathname, token), {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "referrer-policy": "no-referrer",
          "cache-control": "no-store",
        },
      });
    });
  }

  suppressions = {
    list: async (
      ctx: RunQueryCtx,
      a: { tenant?: string; paginationOpts: PaginationOptions },
    ) =>
      await asQuery(ctx).runQuery(this.component.suppression.list, {
        ...a,
        tenant: a.tenant ?? this.options.tenant,
      }),
    add: async (
      ctx: RunMutationCtx,
      a: { tenant?: string; address: string },
    ): Promise<void> => {
      await asMutation(ctx).runMutation(this.component.suppression.add, {
        ...a,
        tenant: a.tenant ?? this.options.tenant,
        reason: "manual",
      });
    },
    remove: async (
      ctx: RunMutationCtx,
      a: { tenant?: string; address: string },
    ): Promise<void> => {
      await asMutation(ctx).runMutation(this.component.suppression.remove, {
        ...a,
        tenant: a.tenant ?? this.options.tenant,
      });
    },
  };

  unsubscribes = {
    list: async (ctx: RunQueryCtx, a: { tenant?: string; address: string }) =>
      await asQuery(ctx).runQuery(this.component.unsubscribe.list, {
        ...a,
        tenant: a.tenant ?? this.options.tenant,
      }),
    set: async (
      ctx: RunMutationCtx,
      a: {
        tenant?: string;
        address: string;
        category: string;
        unsubscribed: boolean;
      },
    ): Promise<void> => {
      await asMutation(ctx).runMutation(this.component.unsubscribe.set, {
        ...a,
        tenant: a.tenant ?? this.options.tenant,
      });
    },
  };

  async listUnhandled(
    ctx: RunQueryCtx,
    a: {
      tenant?: string;
      limit: number;
      after?: { receivedAt: number; id: InboundId };
    },
  ): Promise<InboundView[]> {
    return await asQuery(ctx).runQuery(this.component.inbound.listUnhandled, {
      ...a,
      tenant: a.tenant ?? this.options.tenant,
    });
  }

  /**
   * Try an inbound message again. `acted: false` means nothing was done
   * (the row was not `failed` or `unhandled`); `state` is the row's state.
   */
  async retryInbound(
    ctx: RunActionCtx,
    id: InboundId,
  ): Promise<{ acted: boolean; state: InboundView["state"] }> {
    return await ctx.runAction(this.component.inbound.retry, { id });
  }

  /**
   * Remove one inbound message now, by its message id or its inbound row id
   * (`listUnhandled`'s `id`). The message goes with its attachments and
   * stored bodies (a file a forward shares stays), and its inbound rows
   * become tombstones: `handled`, `appNote: "purged"`, keeping only the
   * provider, provider id and the tenant the notification came with, so a
   * redelivery of the same notification stays a no-op. `cleanup({ purge:
   * true })` deletes them later. A forward of it that has not been composed
   * yet fails. The provider's own copy is untouched (the SES object in your
   * S3 bucket, Resend's stored email), and a forward of it, sent or not,
   * keeps its own copy (subject, its default Reply-To, which is the
   * original's Reply-To, else its From, and its attachment files; once
   * composed, also its body: the note, then the original's
   * From/Date/Subject/To/Cc block and its full body) until `cleanup` removes
   * it.
   * `purged: false` covers every case with nothing to purge: unknown,
   * malformed, already purged, outbound, or another tenant's. The component
   * cannot tell who is asking: authorize the caller before calling this.
   */
  async purgeInbound(
    ctx: RunMutationCtx,
    a: { id: MessageId | InboundId; tenant?: string },
  ): Promise<{ purged: boolean }> {
    return await asMutation(ctx).runMutation(this.component.purge.inbound, {
      id: a.id,
      tenant: a.tenant ?? this.options.tenant,
    });
  }

  /**
   * Remove any one stored message now, sent or received. A sent message goes
   * with its events, attachments and stored bodies (a file another message
   * uses stays), once it is in a final status: while it is `queued` or
   * `sending` nothing changes and the answer is `{ purged: false, reason:
   * "in_flight" }`. A received message's id, or its inbound row's id, does
   * exactly what `purgeInbound` does.
   * `purged: false` with no `reason` covers every case with nothing to purge:
   * unknown, malformed, already purged, or another tenant's. It throws, with
   * nothing deleted, for a message with more than 1000 attachments or events.
   * `sent` is final too, so a message can go before its provider reports a
   * bounce. A hard bounce or complaint that arrives after the purge adds no
   * suppression, and the next send to that address goes out: if you rely on
   * suppression, wait for `delivered` or a few days.
   * The component cannot tell who is asking: authorize the caller before
   * calling this.
   */
  async purgeMessage(
    ctx: RunMutationCtx,
    a: { id: MessageId | InboundId; tenant?: string },
  ): Promise<{ purged: boolean; reason?: "in_flight" }> {
    return await asMutation(ctx).runMutation(this.component.purge.message, {
      id: a.id,
      tenant: a.tenant ?? this.options.tenant,
    });
  }

  /**
   * Remove bodies and attachment files older than `olderThanMs`, keeping
   * message rows and events. With `purge: true`, also delete the rows:
   * outbound messages in a final status not updated since the cut-off (with
   * their events), handled inbound mail, and orphan events; never `queued`
   * or `sending` messages, unhandled or failed inbound mail, suppressions or
   * unsubscribes. With `orphanedEventsOlderThanMs`, orphan events (delivery
   * events that match no message) older than that go too, whatever the other
   * two say; use a day or more, because an event that arrives before its send
   * is recorded waits as an orphan. Global. Each call removes at most 200
   * messages, fewer with attachments or, with `purge`, events, a little of
   * each kind in turn: call it again while `more`, from an action and never
   * in a loop inside one mutation.
   */
  async cleanup(
    ctx: RunMutationCtx,
    a: {
      olderThanMs: number;
      purge?: boolean;
      orphanedEventsOlderThanMs?: number;
    },
  ): Promise<{ removed: number; more: boolean }> {
    return await asMutation(ctx).runMutation(this.component.cleanup.run, a);
  }
}

/** `" @Mail.Example.com "` and `"mail.example.com"` name the same domain. */
function ownDomains(options: EmailOptions): string[] {
  return (options.resend?.ownDomains ?? []).flatMap((d) => {
    const domain = d.trim().replace(/^@/, "").trim().toLowerCase();
    return domain ? [domain] : [];
  });
}

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ] as string,
  );

/** One confirm button; the form posts the token back to this route. */
function confirmPage(action: string, token: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Unsubscribe</title></head><body><form method="post" action="${escapeHtml(action)}"><input type="hidden" name="t" value="${escapeHtml(token)}"><button type="submit">Confirm unsubscribe</button></form></body></html>`;
}

/** The one tenant segment after `prefix`, or null when the path is not that. */
function tenantAfterPrefix(pathname: string, prefix: string): string | null {
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length);
  if (rest === "" || rest.includes("/")) return null;
  let tenant: string;
  try {
    tenant = decodeURIComponent(rest);
  } catch {
    return null;
  }
  return TENANT.test(tenant) ? tenant : null;
}

function splitHash(url: string): [string, string] {
  const i = url.indexOf("#");
  return i === -1 ? [url, ""] : [url.slice(0, i), url.slice(i)];
}
