import { actionGeneric, componentsGeneric } from "convex/server";
import { v } from "convex/values";

/** Stands in for the app's webhook route: hands the request to the component. */
export const hit = actionGeneric({
  args: { config: v.any(), provider: v.string(), request: v.any() },
  handler: async (ctx, args) => {
    const components = componentsGeneric() as unknown as {
      email: { webhooks: { ingest: never } };
    };
    return await ctx.runAction(components.email.webhooks.ingest, args as never);
  },
});
