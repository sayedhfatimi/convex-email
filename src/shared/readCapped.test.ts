import { describe, expect, it } from "vitest";
import { BlobWriter } from "./blobWriter";
import { readCapped, readCappedBlob } from "./readCapped";

function bytes(n: number, fill: number): Uint8Array<ArrayBuffer> {
  return new Uint8Array(n).fill(fill);
}

/** A stream that enqueues the chunks one per pull, then closes. */
function stream(chunks: Uint8Array[], onCancel?: () => void) {
  let i = 0;
  const state = { pulls: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      state.pulls++;
      const next = chunks[i++];
      if (next) controller.enqueue(next);
      else controller.close();
    },
    cancel() {
      state.cancelled = true;
      onCancel?.();
    },
  });
  return { body, state };
}

const three = () => [bytes(3, 1), bytes(4, 2), bytes(5, 3)];
const joined = () => Uint8Array.from([1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 3]);

function respond(
  chunks: Uint8Array[],
  contentLength?: string,
  onCancel?: () => void,
) {
  const { body, state } = stream(chunks, onCancel);
  const headers: Record<string, string> = {};
  if (contentLength !== undefined) headers["content-length"] = contentLength;
  return { res: new Response(body, { headers }), state };
}

describe("readCapped", () => {
  it("reads a body without a declared length", async () => {
    const { res } = respond(three());
    const out = await readCapped(res, 100);
    expect(out?.byteLength).toBe(12);
    expect(new Uint8Array(out as ArrayBuffer)).toEqual(joined());
  });

  it("reads a body whose declared length is exact", async () => {
    const { res } = respond(three(), "12");
    const out = await readCapped(res, 100);
    expect(out?.byteLength).toBe(12);
    expect(new Uint8Array(out as ArrayBuffer)).toEqual(joined());
  });

  it("a body shorter than declared returns what arrived", async () => {
    const { res } = respond(three(), "20");
    const out = await readCapped(res, 100);
    expect(out?.byteLength).toBe(12);
    expect(new Uint8Array(out as ArrayBuffer)).toEqual(joined());
  });

  it("a body longer than declared is still read whole within the cap", async () => {
    const { res } = respond(three(), "5");
    const out = await readCapped(res, 100);
    expect(out?.byteLength).toBe(12);
    expect(new Uint8Array(out as ArrayBuffer)).toEqual(joined());
  });

  it("a body longer than declared and over the cap is null and cancelled", async () => {
    const { res, state } = respond(three(), "5");
    expect(await readCapped(res, 10)).toBeNull();
    expect(state.cancelled).toBe(true);
  });

  it("a declared length over the cap is null without reading", async () => {
    const { res, state } = respond(three(), "101");
    expect(await readCapped(res, 100)).toBeNull();
    expect(state.cancelled).toBe(true);
    expect(state.pulls).toBeLessThanOrEqual(1);
  });

  it("a declared length over the cap is null even when the cancel throws", async () => {
    const { res } = respond(three(), "101", () => {
      throw new Error("boom");
    });
    expect(await readCapped(res, 100)).toBeNull();
  });

  it("a declared length beyond the safe integer range is null without reading", async () => {
    const { res, state } = respond(three(), "99999999999999999999");
    expect(await readCapped(res, 100)).toBeNull();
    expect(state.cancelled).toBe(true);
    expect(state.pulls).toBeLessThanOrEqual(1);
  });

  it("a stream that passes the cap is null and cancelled", async () => {
    const { res, state } = respond(three());
    expect(await readCapped(res, 10)).toBeNull();
    expect(state.cancelled).toBe(true);
  });

  it("a cancel that throws still yields null", async () => {
    const { res } = respond([bytes(12, 1)], undefined, () => {
      throw new Error("boom");
    });
    expect(await readCapped(res, 4)).toBeNull();
  });

  it("a non-decimal Content-Length is ignored", async () => {
    for (const value of ["1e9", "0x10"]) {
      const { res } = respond(three(), value);
      const out = await readCapped(res, 100);
      expect(out?.byteLength).toBe(12);
    }
  });

  it("a response without a body reads as empty", async () => {
    const out = await readCapped(new Response(null), 100);
    expect(out?.byteLength).toBe(0);
  });
});

describe("readCappedBlob", () => {
  it("gives the body with its type", async () => {
    const { res } = respond(three(), "12");
    const file = await readCappedBlob(res, 12, "image/png");
    expect(file?.type).toBe("image/png");
    expect(new Uint8Array((await file?.arrayBuffer()) as ArrayBuffer)).toEqual(
      joined(),
    );
  });

  it.each([
    ["declared", "13"],
    ["sent", undefined],
  ])("gives null for more than the limit, as %s", async (_, length) => {
    const { res, state } = respond(three(), length);
    expect(await readCappedBlob(res, 11, "image/png")).toBeNull();
    expect(state.cancelled).toBe(true);
  });

  it("an empty body is an empty file", async () => {
    const file = await readCappedBlob(new Response(null), 10, "a/b");
    expect(file?.size).toBe(0);
  });
});

describe("BlobWriter", () => {
  it("keeps all bytes in order, past what it holds at once", async () => {
    const file = new BlobWriter();
    for (let i = 1; i <= 7; i++) file.add(bytes(400_000, i), bytes(1, 0));
    const all = new Uint8Array(await file.toBlob("a/b").arrayBuffer());
    expect(all.length).toBe(7 * 400_001);
    const seen = [1, 2, 3, 4, 5, 6, 7].map((i) => [
      all[(i - 1) * 400_001],
      all[i * 400_001 - 2],
      all[i * 400_001 - 1],
    ]);
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7].map((i) => [i, i, 0]));
  });
});
