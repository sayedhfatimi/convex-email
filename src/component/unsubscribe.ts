import { v } from "convex/values";
import { normalizeAddress } from "../shared/address.js";
import { peekUnsubTenant, verifyUnsubToken } from "../shared/unsubToken.js";
import { vRuntimeConfig } from "../shared/validators.js";
import { internal } from "./_generated/api.js";
import {
  action,
  internalMutation,
  type MutationCtx,
  mutation,
  query,
} from "./_generated/server.js";
import { fetchCredentials } from "./credentials.js";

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
): Promise<void> {
  const address = normalizeAddress(rawAddress);
  const rows = await findUnsubscribe(ctx, tenant, address, category);
  if (!unsubscribed) {
    for (const row of rows) await ctx.db.delete(row._id);
    return;
  }
  if (rows.length > 0) return;
  await ctx.db.insert("unsubscribes", {
    tenant,
    address,
    category,
    createdAt: Date.now(),
  });
}

export const record = internalMutation({
  args: {
    tenant: v.optional(v.string()),
    address: v.string(),
    category: v.string(),
  },
  handler: async (ctx, { tenant, address, category }) => {
    await setUnsubscribed(ctx, tenant, address, category, true);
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
