import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import { normalizeAddress } from "../shared/address.js";
import { mutation, type QueryCtx, query } from "./_generated/server.js";
import { vSuppressionReason } from "./schema.js";

export async function isSuppressed(
  ctx: Pick<QueryCtx, "db">,
  tenant: string | undefined,
  address: string,
): Promise<boolean> {
  const row = await ctx.db
    .query("suppressions")
    .withIndex("by_tenant_address", (q) =>
      q.eq("tenant", tenant).eq("address", normalizeAddress(address)),
    )
    .first();
  return row !== null;
}

export async function isUnsubscribed(
  ctx: Pick<QueryCtx, "db">,
  tenant: string | undefined,
  address: string,
  category: string,
): Promise<boolean> {
  const row = await ctx.db
    .query("unsubscribes")
    .withIndex("by_tenant_address_category", (q) =>
      q
        .eq("tenant", tenant)
        .eq("address", normalizeAddress(address))
        .eq("category", category),
    )
    .first();
  return row !== null;
}

export const list = query({
  args: {
    tenant: v.optional(v.string()),
    paginationOpts: paginationOptsValidator,
  },
  returns: v.object({
    page: v.array(
      v.object({
        tenant: v.optional(v.string()),
        address: v.string(),
        reason: vSuppressionReason,
        createdAt: v.number(),
      }),
    ),
    isDone: v.boolean(),
    continueCursor: v.string(),
    splitCursor: v.optional(v.union(v.string(), v.null())),
    pageStatus: v.optional(
      v.union(
        v.literal("SplitRecommended"),
        v.literal("SplitRequired"),
        v.null(),
      ),
    ),
  }),
  handler: async (ctx, { tenant, paginationOpts }) => {
    const result = await ctx.db
      .query("suppressions")
      .withIndex("by_tenant_address", (q) => q.eq("tenant", tenant))
      .paginate(paginationOpts);
    return {
      ...result,
      page: result.page.map((r) => ({
        tenant: r.tenant,
        address: r.address,
        reason: r.reason,
        createdAt: r.createdAt,
      })),
    };
  },
});

/** Idempotent: an existing row (any reason) is left as it is. */
export const add = mutation({
  args: {
    tenant: v.optional(v.string()),
    address: v.string(),
    reason: v.literal("manual"),
  },
  returns: v.null(),
  handler: async (ctx, { tenant, address, reason }) => {
    if (await isSuppressed(ctx, tenant, address)) return null;
    await ctx.db.insert("suppressions", {
      tenant,
      address: normalizeAddress(address),
      reason,
      createdAt: Date.now(),
    });
    return null;
  },
});

export const remove = mutation({
  args: { tenant: v.optional(v.string()), address: v.string() },
  returns: v.null(),
  handler: async (ctx, { tenant, address }) => {
    const rows = await ctx.db
      .query("suppressions")
      .withIndex("by_tenant_address", (q) =>
        q.eq("tenant", tenant).eq("address", normalizeAddress(address)),
      )
      .collect();
    for (const row of rows) await ctx.db.delete(row._id);
    return null;
  },
});
