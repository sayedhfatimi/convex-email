import { internalMutationGeneric } from "convex/server";
import { v } from "convex/values";
import { vInboundForApp } from "../../src/shared/validators.js";
import { received, receivedInbound, script } from "./script.js";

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
