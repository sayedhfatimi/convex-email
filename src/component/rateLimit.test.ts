import { describe, expect, test } from "vitest";
import type { FetchRate } from "../shared/types.js";
import type { Doc } from "./_generated/dataModel.js";
import { fetchRate, nextSlot } from "./rateLimit.js";

/** Feeds each returned `tat` back in, as `reserve` does, and lists the starts. */
const starts = (
  rate: { perSecond: number; burst: number },
  earliest: number[],
  tat?: number,
) => {
  const out: number[] = [];
  let current = tat;
  for (const e of earliest) {
    const slot = nextSlot(current, e, rate, e);
    out.push(slot.start);
    current = slot.tat;
  }
  return out;
};

const config = (inboundFetchRate?: Doc<"config">["inboundFetchRate"]) => ({
  inboundFetchRate,
});

describe("nextSlot", () => {
  test("burst 1 at one a second spaces each slot a second apart", () => {
    expect(starts({ perSecond: 1, burst: 1 }, [0, 0, 0])).toEqual([
      0, 1000, 2000,
    ]);
  });

  test("burst 2 lets two through at once, then spaces the rest", () => {
    expect(starts({ perSecond: 1, burst: 2 }, [0, 0, 0])).toEqual([0, 0, 1000]);
  });

  test("a higher rate spaces slots more closely", () => {
    expect(starts({ perSecond: 4, burst: 1 }, [0, 0, 0])).toEqual([
      0, 250, 500,
    ]);
  });

  test("an idle key starts at once", () => {
    const slot = nextSlot(5000, 10_000, { perSecond: 1, burst: 1 }, 10_000);
    expect(slot).toEqual({ start: 10_000, tat: 11_000 });
  });

  test("an earliest time in the future is never started before", () => {
    const rate = { perSecond: 1, burst: 3 };
    // A key with slots reserved up to 3000, and a retry 30 s out.
    expect(nextSlot(3000, 30_000, rate, 0).start).toBe(30_000);
    // A retry wait shorter than the queue ahead of it waits for the queue.
    expect(nextSlot(10_000, 500, { perSecond: 1, burst: 1 }, 0).start).toBe(
      10_000,
    );
    expect(nextSlot(undefined, 30_000, rate, 0).start).toBe(30_000);
  });

  test("a retry into idle time does not move the budget forward", () => {
    const rate = { perSecond: 1, burst: 1 };
    // Slots given out up to 1000; a retry 600 s out finds the budget idle.
    const retry = nextSlot(1000, 600_000, rate, 0);
    expect(retry).toEqual({ start: 600_000, tat: 1000 });
    // A fresh request now is not held behind the retry.
    expect(nextSlot(retry.tat, 0, rate, 0)).toEqual({ start: 1000, tat: 2000 });
    // On an idle or unused key, tat is no earlier than now and starts now.
    const idle = nextSlot(undefined, 600_000, rate, 5000);
    expect(idle).toEqual({ start: 600_000, tat: 5000 });
    expect(nextSlot(idle.tat, 5000, rate, 5000).start).toBe(5000);
    expect(nextSlot(200, 600_000, rate, 5000).tat).toBe(5000);
  });
});

describe("fetchRate", () => {
  test("defaults: Resend once a second, SES unlimited", () => {
    expect(fetchRate(null, "resend")).toEqual({ perSecond: 1, burst: 1 });
    expect(fetchRate(null, "ses")).toBeNull();
    expect(fetchRate(config(), "resend")).toEqual({ perSecond: 1, burst: 1 });
    expect(fetchRate(config({}), "ses")).toBeNull();
  });

  test("false turns the limit off", () => {
    expect(fetchRate(config({ resend: false }), "resend")).toBeNull();
    expect(fetchRate(config({ ses: false }), "ses")).toBeNull();
  });

  test("a configured rate is used, burst defaulting to 1", () => {
    expect(fetchRate(config({ resend: { perSecond: 5 } }), "resend")).toEqual({
      perSecond: 5,
      burst: 1,
    });
    expect(
      fetchRate(config({ ses: { perSecond: 10, burst: 5 } }), "ses"),
    ).toEqual({ perSecond: 10, burst: 5 });
  });

  test("an invalid stored rate falls back to the default", () => {
    const bad: FetchRate[] = [
      { perSecond: 0 },
      { perSecond: -1 },
      { perSecond: Number.NaN },
      { perSecond: Number.POSITIVE_INFINITY },
      { perSecond: 1, burst: 1.5 },
      { perSecond: 1, burst: 0 },
    ];
    for (const rate of bad) {
      expect(fetchRate(config({ resend: rate }), "resend")).toEqual({
        perSecond: 1,
        burst: 1,
      });
      expect(fetchRate(config({ ses: rate }), "ses")).toBeNull();
    }
  });
});
