import { componentsGeneric, internalMutationGeneric } from "convex/server";
import { v } from "convex/values";
import {
  vInboundForApp,
  vUnsubscribeForApp,
} from "../../src/shared/validators.js";
import {
  received,
  receivedInbound,
  receivedUnsubscribe,
  script,
} from "./script.js";

/** Stands in for the app's `onEvent` handler. */
export const record = internalMutationGeneric({
  args: {
    messageId: v.string(),
    type: v.string(),
    bounceType: v.optional(v.string()),
    at: v.number(),
    tags: v.record(v.string(), v.string()),
  },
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
