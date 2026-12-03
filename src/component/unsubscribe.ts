import { Workpool } from "@convex-dev/workpool";
import type { FunctionReference } from "convex/server";
import { v } from "convex/values";
import { normalizeAddress } from "../shared/address.js";
import type { UnsubscribeForApp } from "../shared/types.js";
import { peekUnsubTenant, verifyUnsubToken } from "../shared/unsubToken.js";
import { vRuntimeConfig } from "../shared/validators.js";
import { components, internal } from "./_generated/api.js";
import type { Doc } from "./_generated/dataModel.js";
import {
  action,
  internalMutation,
  type MutationCtx,
  mutation,
  query,
} from "./_generated/server.js";
import { getConfig } from "./config.js";
import { fetchCredentials } from "./credentials.js";

/** A separate `Workpool` object on the same `callbacks` queue as `onEvent` and `onInbound`. */
const callbacks = new Workpool(components.callbacks, { maxParallelism: 5 });

const FAILED = { ok: false } as const;

type Result = { ok: boolean; address?: string; category?: string };

async function findUnsubscribe(
  ctx: Pick<MutationCtx, "db">,
  tenant: string | undefined,
  address: string,
  category: string,
) {
  return await ctx.db
    .query("unsubscribes")
    .withIndex("by_tenant_address_category", (q) =>
      q.eq("tenant", tenant).eq("address", address).eq("category", category),
    )
    .collect();
}

async function setUnsubscribed(
  ctx: MutationCtx,
  tenant: string | undefined,
  rawAddress: string,
  category: string,
  unsubscribed: boolean,
): Promise<Doc<"unsubscribes"> | null> {
  const address = normalizeAddress(rawAddress);
  const rows = await findUnsubscribe(ctx, tenant, address, category);
  if (!unsubscribed) {
    for (const row of rows) await ctx.db.delete(row._id);
    return null;
  }
  if (rows.length > 0) return null;
  const id = await ctx.db.insert("unsubscribes", {
    tenant,
    address,
    category,
    createdAt: Date.now(),
  });
  return await ctx.db.get(id);
}

export const record = internalMutation({
  args: {
    tenant: v.optional(v.string()),
    address: v.string(),
    category: v.string(),
  },
  handler: async (ctx, { tenant, address, category }) => {
    const row = await setUnsubscribed(ctx, tenant, address, category, true);
    if (!row) return null;
    // Only a new row calls the hook, and only here: `set` is the app's own call.
    const handle = (await getConfig(ctx))?.onUnsubscribeHandle;
    if (handle) {
      const forApp: UnsubscribeForApp = {
        ...(row.tenant === undefined ? {} : { tenant: row.tenant }),
        address: row.address,
        category: row.category,
        at: row.createdAt,
      };
      // The app's handler arrives as a function handle string, which
      // Workpool accepts in place of a reference.
      const handler = handle as unknown as FunctionReference<
        "mutation",
        "internal",
        UnsubscribeForApp,
        unknown
      >;
      await callbacks.enqueueMutation(ctx, handler, forApp);
    }
    return null;
  },
});

/**
 * One-click unsubscribe. The token's tenant claim only picks the secret; the
 * result and anything stored come from the verified payload. A failure is
 * always the bare `{ ok: false }`.
 */
export const handle = action({
  args: {
    config: vRuntimeConfig,
    method: v.union(v.literal("GET"), v.literal("POST")),
    token: v.string(),
  },
  returns: v.object({
    ok: v.boolean(),
    address: v.optional(v.string()),
    category: v.optional(v.string()),
  }),
  handler: async (ctx, { config, method, token }): Promise<Result> => {
    const claimed = peekUnsubTenant(token);
    if (claimed === null) return FAILED;
    let secret: string;
    try {
      // The same `provider: null` call that signed the link.
      const creds = await fetchCredentials(ctx, config, {
        provider: null,
        tenant: claimed,
        purpose: "unsubscribe",
      });
      const s = (creds as { unsubscribeSecret?: unknown } | null)
        ?.unsubscribeSecret;
      if (typeof s !== "string" || s === "") return FAILED;
      secret = s;
    } catch {
      return FAILED;
    }
    const payload = await verifyUnsubToken(secret, token);
    if (!payload) return FAILED;
    // Stored only once the token verifies, never for a forged request.
    await ctx.runMutation(internal.config.upsert, { config });
    const address = normalizeAddress(payload.address);
    if (method === "POST") {
      await ctx.runMutation(internal.unsubscribe.record, {
        tenant: payload.tenant,
        address,
        category: payload.category,
      });
    }
    return { ok: true, address, category: payload.category };
  },
});

export const list = query({
  args: { tenant: v.optional(v.string()), address: v.string() },
  returns: v.array(
    v.object({
      tenant: v.optional(v.string()),
      address: v.string(),
      category: v.string(),
      createdAt: v.number(),
    }),
  ),
  handler: async (ctx, { tenant, address }) => {
    const rows = await ctx.db
      .query("unsubscribes")
      .withIndex("by_tenant_address_category", (q) =>
        q.eq("tenant", tenant).eq("address", normalizeAddress(address)),
      )
      .collect();
    return rows.map((r) => ({
      tenant: r.tenant,
      address: r.address,
      category: r.category,
      createdAt: r.createdAt,
    }));
  },
});

export const set = mutation({
  args: {
    tenant: v.optional(v.string()),
    address: v.string(),
    category: v.string(),
    unsubscribed: v.boolean(),
  },
  returns: v.null(),
  handler: async (ctx, { tenant, address, category, unsubscribed }) => {
    await setUnsubscribed(ctx, tenant, address, category, unsubscribed);
    return null;
  },
});
