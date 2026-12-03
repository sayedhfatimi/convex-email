import { v } from "convex/values";
import { getAdapter } from "../adapters/index.js";
import type { ParsedWebhook, VerifyResult } from "../shared/types.js";
import {
  vProviderName,
  vRuntimeConfig,
  vWebhookRequest,
} from "../shared/validators.js";
import { internal } from "./_generated/api.js";
import { action } from "./_generated/server.js";
import { fetchCredentials } from "./credentials.js";

type Reply = { status: number; body: string };

/** Fixed bodies: nothing from a credential, an adapter or the payload. */
const VERIFICATION_ERROR: Reply = { status: 500, body: "verification error" };
const PARSE_ERROR: Reply = { status: 500, body: "webhook parse error" };

export const ingest = action({
  args: {
    config: vRuntimeConfig,
    provider: vProviderName,
    request: vWebhookRequest,
  },
  returns: v.object({ status: v.number(), body: v.string() }),
  handler: async (ctx, { config, provider, request }): Promise<Reply> => {
    // The route's tenant, else the app's default (config, not payload).
    const tenant = request.tenant ?? config.defaultTenant;

    let verified: VerifyResult;
    let adapter: ReturnType<typeof getAdapter>;
    try {
      adapter = getAdapter(provider);
      // The tenant is the route's, never the payload's: the payload is not
      // trusted until it has been verified with this tenant's secret.
      const creds = await fetchCredentials(ctx, config, {
        provider,
        tenant,
        purpose: "verifyWebhook",
      });
      if ((creds as { provider?: unknown } | null)?.provider !== provider) {
        throw new Error("credentials provider mismatch");
      }
      verified = await adapter.verifyWebhook(creds, request);
    } catch {
      return VERIFICATION_ERROR;
    }
    if (!verified.ok) {
      // An adapter's status is not trusted beyond the two it may return.
      const status = verified.status === 401 ? 401 : 400;
      return { status, body: "rejected" };
    }
    if ("handled" in verified) return { status: verified.status, body: "ok" };

    let parsed: ParsedWebhook;
    try {
      parsed = adapter.parseWebhook(
        verified.payload,
        verified.deliveryId,
        config.adapterOptions,
      );
    } catch {
      return PARSE_ERROR;
    }

    // Stored only now: a request that failed verification or parsing never
    // writes the caller-supplied config.
    await ctx.runMutation(internal.config.upsert, { config });

    if (parsed.events.length > 0) {
      await ctx.runMutation(internal.events.apply, {
        provider,
        tenant,
        events: parsed.events,
      });
    }
    for (const notification of parsed.inbound) {
      await ctx.runMutation(internal.inbound.accept, {
        provider,
        tenant,
        notification,
      });
    }
    return { status: 200, body: "ok" };
  },
});
