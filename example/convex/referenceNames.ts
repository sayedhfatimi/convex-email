import type {
  GenericActionCtx,
  GenericDataModel,
  GenericMutationCtx,
  GenericQueryCtx,
  PublicHttpAction,
} from "convex/server";
import type { Email, EmailOptions } from "../../src/client/index.js";

/**
 * The public names the API reference must document. `reference.test.ts` checks
 * each has a heading in `docs/reference/`; the assertions at the bottom make
 * `tsc` fail when one of these lists drifts from the class or the options type.
 * This file holds only constants and types, no Convex functions.
 */

/** Every key of `Email`, including the public `component` and `options`. */
export const EMAIL_MEMBERS = [
  "component",
  "options",
  "send",
  "forward",
  "retrySend",
  "storeAttachment",
  "attachmentUploadUrl",
  "registerUpload",
  "status",
  "get",
  "inboundBody",
  "attachmentUrl",
  "receiveRaw",
  "webhookHandler",
  "handleWebhook",
  "unsubscribeHandler",
  "suppressions",
  "unsubscribes",
  "listUnhandled",
  "retryInbound",
  "purgeInbound",
  "purgeMessage",
  "cleanup",
] as const;

/** Every key of `Email["suppressions"]`. */
export const SUPPRESSIONS_MEMBERS = ["list", "add", "remove"] as const;

/** Every key of `Email["unsubscribes"]`. */
export const UNSUBSCRIBES_MEMBERS = ["list", "set"] as const;

/** Every key of `EmailOptions`. */
export const OPTIONS = [
  "providers",
  "sendVia",
  "credentials",
  "onInbound",
  "onInboundFailed",
  "onEvent",
  "onUnsubscribe",
  "testMode",
  "testAllowlist",
  "tenant",
  "resend",
  "unsubscribe",
  "keepRawMime",
  "messageIdDomain",
  "trustedAuthServIds",
  "inboundFetchRate",
] as const;

/**
 * Which `ctx` each method of `Email` accepts, worded as the overview's table
 * in `docs/reference/README.md` words it. `reference.test.ts` checks the table
 * matches this; the assertions at the bottom make `tsc` fail when a label no
 * longer matches the method's real first parameter, or a method is missing.
 */
export const CONTEXTS = {
  send: "mutation or action",
  forward: "mutation or action",
  retrySend: "mutation or action",
  storeAttachment: "mutation or action",
  attachmentUploadUrl: "mutation or action",
  registerUpload: "mutation or action",
  status: "query, mutation or action",
  get: "query, mutation or action",
  inboundBody: "action only",
  attachmentUrl: "query, mutation or action",
  receiveRaw: "action only",
  webhookHandler: "none: returns an HTTP action",
  handleWebhook: "action only",
  unsubscribeHandler: "none: returns an HTTP action",
  "suppressions.list": "query, mutation or action",
  "suppressions.add": "mutation or action",
  "suppressions.remove": "mutation or action",
  "unsubscribes.list": "query, mutation or action",
  "unsubscribes.set": "mutation or action",
  listUnhandled: "query, mutation or action",
  retryInbound: "action only",
  purgeInbound: "mutation or action",
  purgeMessage: "mutation or action",
  cleanup: "mutation or action",
} as const;

export type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
export type Expect<T extends true> = T;

export type _members = Expect<
  Equals<keyof Email, (typeof EMAIL_MEMBERS)[number]>
>;
export type _suppressions = Expect<
  Equals<keyof Email["suppressions"], (typeof SUPPRESSIONS_MEMBERS)[number]>
>;
export type _unsubscribes = Expect<
  Equals<keyof Email["unsubscribes"], (typeof UNSUBSCRIBES_MEMBERS)[number]>
>;
export type _options = Expect<
  Equals<keyof EmailOptions, (typeof OPTIONS)[number]>
>;

/** Every callable member of `Email`, with the grouped ones as `group.member`. */
type CallableMember =
  | Exclude<
      keyof Email,
      "component" | "options" | "suppressions" | "unsubscribes"
    >
  | `suppressions.${keyof Email["suppressions"]}`
  | `unsubscribes.${keyof Email["unsubscribes"]}`;

/** The method a `CONTEXTS` key names. */
type MethodAt<K extends string> = K extends `${infer G}.${infer M}`
  ? G extends "suppressions" | "unsubscribes"
    ? M extends keyof Email[G]
      ? Email[G][M]
      : never
    : never
  : K extends keyof Email
    ? Email[K]
    : never;

/** Whether `F`'s first parameter accepts a real Convex context `C`. */
type Accepts<F, C> = F extends (ctx: infer P, ...rest: never[]) => unknown
  ? [C] extends [P]
    ? true
    : false
  : false;

type Q = GenericQueryCtx<GenericDataModel>;
type M = GenericMutationCtx<GenericDataModel>;
type A = GenericActionCtx<GenericDataModel>;

/** The table's wording for what `F` accepts; `never` for any other mix. */
type ContextLabel<F> = [Accepts<F, Q>, Accepts<F, M>, Accepts<F, A>] extends [
  true,
  true,
  true,
]
  ? "query, mutation or action"
  : [Accepts<F, Q>, Accepts<F, M>, Accepts<F, A>] extends [false, true, true]
    ? "mutation or action"
    : [Accepts<F, Q>, Accepts<F, M>, Accepts<F, A>] extends [false, false, true]
      ? "action only"
      : [Accepts<F, Q>, Accepts<F, M>, Accepts<F, A>] extends [
            false,
            false,
            false,
          ]
        ? F extends (...args: never[]) => PublicHttpAction
          ? "none: returns an HTTP action"
          : never
        : never;

export type _contextKeys = Expect<
  Equals<keyof typeof CONTEXTS, CallableMember>
>;
export type _contexts = Expect<
  Equals<
    typeof CONTEXTS,
    { readonly [K in keyof typeof CONTEXTS]: ContextLabel<MethodAt<K>> }
  >
>;
