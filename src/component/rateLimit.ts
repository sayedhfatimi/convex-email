import { fetchRateError } from "../shared/fetchRate.js";
import type { ProviderName } from "../shared/types.js";
import type { Doc } from "./_generated/dataModel.js";
import type { MutationCtx } from "./_generated/server.js";

type Rate = { perSecond: number; burst: number };

/**
 * Resend: a fetch is 1 + attachments API calls against a team limit shared
 * with sends. SES: a fetch is one S3 GET, so no limit.
 */
const DEFAULTS: Record<ProviderName, Rate | null> = {
  resend: { perSecond: 1, burst: 1 },
  ses: null,
};

/**
 * GCRA: the slot a request may start at, no earlier than `earliest`, and the
 * key's new theoretical arrival time. Up to `burst` slots start together, the
 * rest `1000 / perSecond` ms apart. An idle key (`tat` past or unset) starts
 * at once.
 *
 * A future `earliest` (a retry's wait) that falls after every slot already
 * given out finds the budget idle: it starts then and leaves `tat` where it
 * is (or `now`, if that is later), since one stored time cannot hold a gap
 * and moving it would make fresh requests wait behind the retry.
 */
export function nextSlot(
  tat: number | undefined,
  earliest: number,
  rate: Rate,
  now: number,
): { start: number; tat: number } {
  if (earliest > now && earliest >= (tat ?? Number.NEGATIVE_INFINITY)) {
    return { start: earliest, tat: Math.max(tat ?? now, now) };
  }
  const interval = 1000 / rate.perSecond;
  const tolerance = interval * (rate.burst - 1);
  const t = Math.max(tat ?? earliest, earliest);
  return { start: Math.max(earliest, t - tolerance), tat: t + interval };
}

/**
 * The fetch budget for a provider, or `null` for none. A stored value the
 * client would have refused falls back to the default.
 */
export function fetchRate(
  config: Pick<Doc<"config">, "inboundFetchRate"> | null,
  provider: ProviderName,
): Rate | null {
  const stored = config?.inboundFetchRate?.[provider];
  if (stored === false) return null;
  if (stored === undefined) return DEFAULTS[provider];
  if (fetchRateError(stored) !== null) return DEFAULTS[provider];
  return { perSecond: stored.perSecond, burst: stored.burst ?? 1 };
}

/** Takes the next slot from `key`'s budget and returns when it starts. */
export async function reserve(
  ctx: MutationCtx,
  key: string,
  rate: Rate,
  earliest: number,
  now: number,
): Promise<number> {
  // Every limited enqueue (accept, automatic retries, `retryInbound`) reads
  // and writes this one document per provider, so they serialize on it:
  // Convex retries the OCC conflicts, and a webhook that still fails is
  // retried by the provider.
  const row = await ctx.db
    .query("rateLimits")
    .withIndex("by_key", (q) => q.eq("key", key))
    .unique();
  const slot = nextSlot(row?.tat, earliest, rate, now);
  if (row) await ctx.db.patch(row._id, { tat: slot.tat });
  else await ctx.db.insert("rateLimits", { key, tat: slot.tat });
  return slot.start;
}
