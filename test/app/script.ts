import type { GenericDataModel, GenericMutationCtx } from "convex/server";

/**
 * What the test app's `credentials` callback does on its next calls. Module
 * state, set by a test; the callback and the test share one module instance.
 */
export type CredentialsCall = {
  provider: string | null;
  tenant: string | null;
  purpose: string;
};

export const script: {
  calls: CredentialsCall[];
  respond: (call: CredentialsCall) => unknown;
  /** What the app's `onInbound` handler returns (or throws) for a message. */
  onInbound: (message: unknown) => unknown;
  /** What the app's `onInboundFailed` handler does (it may throw). */
  onInboundFailed: (
    mail: unknown,
    ctx: GenericMutationCtx<GenericDataModel>,
  ) => unknown;
  /** What the app's `onUnsubscribe` handler does (it may throw) for an opt-out. */
  onUnsubscribe: (opt: unknown) => void;
} = {
  calls: [],
  onInbound: () => ({ handled: true }),
  onInboundFailed: () => undefined,
  onUnsubscribe: () => undefined,
  respond: () => {
    throw new Error("credentials script not set");
  },
};

export function resetScript() {
  received.length = 0;
  receivedInbound.length = 0;
  receivedFailures.length = 0;
  receivedUnsubscribe.length = 0;
  script.onInbound = () => ({ handled: true });
  script.onInboundFailed = () => undefined;
  script.onUnsubscribe = () => undefined;
  script.calls = [];
  script.respond = () => {
    throw new Error("credentials script not set");
  };
}

/** Delivery events the test app's `onEvent` handler has received. */
export const received: unknown[] = [];

/** Inbound messages the test app's `onInbound` handler has received. */
export const receivedInbound: unknown[] = [];

/** What the test app's `onInboundFailed` handler has received. */
export const receivedFailures: unknown[] = [];

/** Opt-outs the test app's `onUnsubscribe` handler has received. */
export const receivedUnsubscribe: unknown[] = [];
