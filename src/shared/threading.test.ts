import { describe, expect, it } from "vitest";
import { buildReferences, generateMessageId } from "./threading.js";

describe("generateMessageId", () => {
  it("has the expected shape and is unique", () => {
    const a = generateMessageId("example.com");
    expect(a).toMatch(/^<[0-9a-f]{32}@example\.com>$/);
    expect(generateMessageId("example.com")).not.toBe(a);
  });
});

describe("buildReferences", () => {
  it("appends the parent id", () => {
    expect(
      buildReferences({
        rfcMessageId: "<c@x>",
        references: ["<a@x>", "<b@x>"],
      }),
    ).toEqual(["<a@x>", "<b@x>", "<c@x>"]);
  });
  it("caps to the last 20, parent last", () => {
    const references = Array.from({ length: 25 }, (_, i) => `<r${i}@x>`);
    const out = buildReferences({ rfcMessageId: "<p@x>", references });
    expect(out).toHaveLength(20);
    expect(out.at(-1)).toBe("<p@x>");
    expect(out[0]).toBe("<r6@x>");
  });
  it("keeps the parent last when it also appears early", () => {
    const refs = [
      "<p@x>",
      ...Array.from({ length: 24 }, (_, i) => `<r${i}@x>`),
    ];
    const out = buildReferences({ rfcMessageId: "<p@x>", references: refs });
    expect(out).toHaveLength(20);
    expect(out.at(-1)).toBe("<p@x>");
    expect(out.filter((id) => id === "<p@x>")).toHaveLength(1);
  });
  it("de-duplicates", () => {
    expect(
      buildReferences({
        rfcMessageId: "<b@x>",
        references: ["<a@x>", "<b@x>"],
      }),
    ).toEqual(["<a@x>", "<b@x>"]);
  });
});
