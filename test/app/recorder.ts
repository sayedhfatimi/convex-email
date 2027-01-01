import { componentsGeneric, internalMutationGeneric } from "convex/server";
import {
  vEventForApp,
  vInboundFailedForApp,
  vInboundForApp,
  vUnsubscribeForApp,
} from "../../src/shared/validators.js";
import {
  received,
  receivedFailures,
  receivedInbound,
  receivedUnsubscribe,
  script,
} from "./script.js";

/** Stands in for the app's `onEvent` handler. */
export const record = internalMutationGeneric({
  args: vEventForApp,
  handler: async (_ctx, args) => {
    received.push(args);
    return null;
  },
});

/** Stands in for the app's `onInbound` handler; its answer comes from `script`. */
export const inbound = internalMutationGeneric({
  args: vInboundForApp,
  handler: async (_ctx, args) => {
    receivedInbound.push(args);
    return script.onInbound(args);
  },
});

/** Stands in for the app's `onInboundFailed` handler. */
export const inboundFailed = internalMutationGeneric({
  args: vInboundFailedForApp,
  handler: async (ctx, args) => {
    receivedFailures.push(args);
    await script.onInboundFailed(args, ctx);
    return null;
  },
});

/**
 * An `onInbound` handler that purges the message it was handed. It answers
 * `handled: false`, so a `handlerDone` that patched a purged row would show.
 */
export const inboundThenPurge = internalMutationGeneric({
  args: vInboundForApp,
  handler: async (ctx, args) => {
    // The test app has no generated component bindings.
    const components = componentsGeneric() as unknown as {
      email: { purge: { inbound: never } };
    };
    await ctx.runMutation(components.email.purge.inbound, {
      id: args.messageId,
      tenant: args.tenant,
    } as never);
    return { handled: false };
  },
});

/** Stands in for the app's `onUnsubscribe` handler. */
export const unsubscribed = internalMutationGeneric({
  args: vUnsubscribeForApp,
  handler: async (_ctx, args) => {
    receivedUnsubscribe.push(args);
    script.onUnsubscribe(args);
    return null;
  },
});
