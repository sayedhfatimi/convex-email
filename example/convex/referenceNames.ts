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
