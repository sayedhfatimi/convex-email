import type { Infer } from "convex/values";
import { vRuntimeConfig } from "../shared/validators.js";
import type { Doc } from "./_generated/dataModel.js";
import {
  internalMutation,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server.js";

type ConfigFields = Infer<typeof vRuntimeConfig>;

export async function getConfig(
  ctx: Pick<QueryCtx, "db">,
): Promise<Doc<"config"> | null> {
  return await ctx.db.query("config").first();
}

/** Key-order-independent form, since stored documents reorder keys. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, val) =>
    val && typeof val === "object" && !Array.isArray(val)
      ? Object.fromEntries(
          Object.entries(val as Record<string, unknown>)
            .filter(([, x]) => x !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : val,
  );
}

/** Writes the singleton only when it differs from what is stored. */
export async function upsertConfig(
  ctx: MutationCtx,
  config: ConfigFields,
): Promise<void> {
  const existing = await getConfig(ctx);
  if (!existing) {
    await ctx.db.insert("config", config);
    return;
  }
  const { _id, _creationTime, ...stored } = existing;
  if (canonical(stored) === canonical(config)) return;
  await ctx.db.replace(_id, config);
}

export const upsert = internalMutation({
  args: { config: vRuntimeConfig },
  handler: async (ctx, { config }) => {
    await upsertConfig(ctx, config);
    return null;
  },
});
