import type {
  FunctionArgs,
  FunctionReference,
  FunctionReturnType,
  PaginationOptions,
  PublicHttpAction,
} from "convex/server";
import type * as client from "../../src/client/index.js";
import type {
  AttachmentId,
  CredentialPurpose,
  Email,
  EmailOptions,
  EventForApp,
  FetchRate,
  ForwardInput,
  InboundFailedForApp,
  InboundForApp,
  InboundId,
  InboundView,
  MessageId,
  MessageStatus,
  MessageView,
  ProviderName,
  ResendCredentials,
  SendInput,
  SesCredentials,
  UnsubscribeCredentials,
  UnsubscribeForApp,
  Verdicts,
} from "../../src/client/index.js";
import type { ComponentApi } from "../../src/component/_generated/component.js";
import type { ActionCtx, MutationCtx, QueryCtx } from "./_generated/server";
import type { EMAIL_MEMBERS, Equals, Expect } from "./referenceNames";

/**
 * The documented signatures. Each member is copied verbatim into
 * `docs/reference/`, and the assertions at the bottom make `tsc` fail when a
 * member drifts from the real `Email` class. This file holds only types, no
 * Convex functions.
 */

// biome-ignore format: documented signatures are copied verbatim into docs/reference
interface EmailMethods {
  send(ctx: MutationCtx | ActionCtx, msg: SendInput): Promise<MessageId>;
  forward(ctx: MutationCtx | ActionCtx, f: ForwardInput): Promise<MessageId>;
  retrySend(ctx: MutationCtx | ActionCtx, id: MessageId, opts?: { force?: boolean }): Promise<"queued" | "suppressed" | "test">;
  storeAttachment(ctx: MutationCtx | ActionCtx, a: { bytes: ArrayBuffer; filename: string; contentType: string; contentId?: string; disposition?: "attachment" | "inline"; tenant?: string }): Promise<AttachmentId>;
  attachmentUploadUrl(ctx: MutationCtx | ActionCtx): Promise<string>;
  registerUpload(ctx: MutationCtx | ActionCtx, a: { storageId: string; filename: string; contentType: string; tenant?: string }): Promise<AttachmentId>;
  status(ctx: QueryCtx | MutationCtx | ActionCtx, id: MessageId): Promise<MessageStatus | null>;
  get(ctx: QueryCtx | MutationCtx | ActionCtx, id: MessageId): Promise<MessageView | null>;
  inboundBody(ctx: ActionCtx, id: MessageId): Promise<{ text?: string; html?: string }>;
  attachmentUrl(ctx: QueryCtx | MutationCtx | ActionCtx, id: AttachmentId): Promise<string | null>;
  receiveRaw(ctx: ActionCtx, a: { mime: ArrayBuffer; tenant?: string; source: string; verdicts?: Verdicts }): Promise<InboundId>;
  webhookHandler(provider: ProviderName, opts?: { tenantPathPrefix?: string }): PublicHttpAction;
  handleWebhook(ctx: ActionCtx, request: Request, provider: ProviderName, opts?: { tenant?: string }): Promise<Response>;
  unsubscribeHandler(opts?: { redirectTo?: string }): PublicHttpAction;
  listUnhandled(ctx: QueryCtx | MutationCtx | ActionCtx, a: { tenant?: string; limit: number; after?: { receivedAt: number; id: InboundId } }): Promise<InboundView[]>;
  retryInbound(ctx: ActionCtx, id: InboundId): Promise<{ acted: boolean; state: InboundView["state"] }>;
  purgeInbound(ctx: MutationCtx | ActionCtx, a: { id: MessageId | InboundId; tenant?: string }): Promise<{ purged: boolean }>;
  purgeMessage(ctx: MutationCtx | ActionCtx, a: { id: MessageId | InboundId; tenant?: string }): Promise<{ purged: boolean; reason?: "in_flight" }>;
  cleanup(ctx: MutationCtx | ActionCtx, a: { olderThanMs: number; purge?: boolean; orphanedEventsOlderThanMs?: number }): Promise<{ removed: number; more: boolean }>;
}

// biome-ignore format: documented signatures are copied verbatim into docs/reference
interface SuppressionsMethods {
  list(ctx: QueryCtx | MutationCtx | ActionCtx, a: { tenant?: string; paginationOpts: PaginationOptions }): Promise<FunctionReturnType<ComponentApi["suppression"]["list"]>>;
  add(ctx: MutationCtx | ActionCtx, a: { tenant?: string; address: string }): Promise<void>;
  remove(ctx: MutationCtx | ActionCtx, a: { tenant?: string; address: string }): Promise<void>;
}

// biome-ignore format: documented signatures are copied verbatim into docs/reference
interface UnsubscribesMethods {
  list(ctx: QueryCtx | MutationCtx | ActionCtx, a: { tenant?: string; address: string }): Promise<FunctionReturnType<ComponentApi["unsubscribe"]["list"]>>;
  set(ctx: MutationCtx | ActionCtx, a: { tenant?: string; address: string; category: string; unsubscribed: boolean }): Promise<void>;
}

/** The type of the `credentials` option; formatted, because it is copied as it stands. */
type CredentialsOption = FunctionReference<
  "action",
  "internal",
  {
    provider: ProviderName | null;
    tenant: string | null;
    purpose: CredentialPurpose;
  },
  ResendCredentials | SesCredentials | UnsubscribeCredentials
>;

// biome-ignore format: documented signatures are copied verbatim into docs/reference
interface HookOptions {
  credentials: CredentialsOption;
  onInbound?: FunctionReference<"mutation", "internal", InboundForApp, { handled: boolean; note?: string }>;
  onInboundFailed?: FunctionReference<"mutation", "internal", InboundFailedForApp, null>;
  onEvent?: FunctionReference<"mutation", "internal", EventForApp, null>;
  onUnsubscribe?: FunctionReference<"mutation", "internal", UnsubscribeForApp, null>;
}

// biome-ignore format: documented signatures are copied verbatim into docs/reference
interface EmailConstructor {
  new (component: ComponentApi, options: EmailOptions): Email;
}

/** The `inboundFetchRate` option written out, because `RuntimeConfig` is not exported. */
// biome-ignore format: documented signatures are copied verbatim into docs/reference
interface InboundFetchRateOption {
  inboundFetchRate?: { resend?: FetchRate | false; ses?: FetchRate | false };
}

// biome-ignore format: documented signatures are copied verbatim into docs/reference
interface Functions {
  readMessageIds(headers: { name: string; value: string }[]): { mailId?: string; citedIds?: string[]; citedIdsCut?: true };
  isRefusedFile(filename: string, provider: ProviderName): boolean;
}

type Rest<F> = F extends (ctx: never, ...rest: infer R) => unknown ? R : never;
type Ret<F> = F extends (...args: never[]) => infer R ? R : never;
type HasCtx<F> = Parameters<
  F extends (...a: never[]) => unknown ? F : never
>[0];

/** Members whose first parameter is not a ctx: the two HTTP handler factories. */
type CtxFree = "webhookHandler" | "unsubscribeHandler";

/** Parameters after `ctx` and the return type match `Actual[K]`; each documented ctx kind is accepted. */
type Matches<Doc, Actual> = {
  [K in keyof Doc & keyof Actual]: K extends CtxFree
    ? Equals<
        Parameters<Doc[K] & ((...a: never[]) => unknown)>,
        Parameters<Actual[K] & ((...a: never[]) => unknown)>
      > extends true
      ? Equals<Ret<Doc[K]>, Ret<Actual[K]>>
      : false
    : Equals<Rest<Doc[K]>, Rest<Actual[K]>> extends true
      ? Equals<Ret<Doc[K]>, Ret<Actual[K]>> extends true
        ? HasCtx<Doc[K]> extends HasCtx<Actual[K]>
          ? true
          : false
        : false
      : false;
};
type AllTrue<T> = T[keyof T] extends true ? true : false;

export type _emailKeys = Expect<
  Equals<
    keyof EmailMethods,
    Exclude<
      (typeof EMAIL_MEMBERS)[number],
      "component" | "options" | "suppressions" | "unsubscribes"
    >
  >
>;
export type _suppressionsKeys = Expect<
  Equals<keyof SuppressionsMethods, keyof Email["suppressions"]>
>;
export type _unsubscribesKeys = Expect<
  Equals<keyof UnsubscribesMethods, keyof Email["unsubscribes"]>
>;
export type _email = Expect<AllTrue<Matches<EmailMethods, Email>>>;
export type _suppressions = Expect<
  AllTrue<Matches<SuppressionsMethods, Email["suppressions"]>>
>;
export type _unsubscribes = Expect<
  AllTrue<Matches<UnsubscribesMethods, Email["unsubscribes"]>>
>;
export type _constructor = Expect<
  Equals<
    ConstructorParameters<EmailConstructor>,
    ConstructorParameters<typeof Email>
  >
>;
export type _hookOptions = Expect<
  Equals<
    HookOptions,
    Pick<
      EmailOptions,
      | "credentials"
      | "onInbound"
      | "onInboundFailed"
      | "onEvent"
      | "onUnsubscribe"
    >
  >
>;
export type _inboundFetchRate = Expect<
  Equals<
    InboundFetchRateOption["inboundFetchRate"],
    EmailOptions["inboundFetchRate"]
  >
>;
export type _functions = Expect<
  AllTrue<{
    [K in keyof Functions]: Equals<
      [Parameters<Functions[K]>, ReturnType<Functions[K]>],
      [Parameters<(typeof client)[K]>, ReturnType<(typeof client)[K]>]
    >;
  }>
>;
/**
 * The client spreads its args into the component call, so a stale generated
 * API that lacks `after` would still compile there; this fails `tsc` instead.
 */
export type _listUnhandledAfter = Expect<
  Equals<
    FunctionArgs<ComponentApi["inbound"]["listUnhandled"]>["after"],
    { id: string; receivedAt: number } | undefined
  >
>;
