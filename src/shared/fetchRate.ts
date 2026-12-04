import type { FetchRate } from "./types.js";

/**
 * The field of `rate` that is out of range, or `null` when it is valid:
 * `perSecond` must be a finite number above 0, `burst` (default 1) a whole
 * number of at least 1.
 */
export function fetchRateError(rate: FetchRate): "perSecond" | "burst" | null {
  if (!(Number.isFinite(rate.perSecond) && rate.perSecond > 0)) {
    return "perSecond";
  }
  const burst = rate.burst ?? 1;
  if (!(Number.isInteger(burst) && burst >= 1)) return "burst";
  return null;
}
