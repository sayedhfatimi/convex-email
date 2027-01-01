import { describe, expect, it } from "vitest";
import {
  buildReferences,
  generateMessageId,
  messageIds,
  ownMessageId,
} from "./threading.js";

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

  it("writes the white space of a folded id as a space", () => {
    // Providers refuse a header with a tab in it.
    expect(
      buildReferences({ rfcMessageId: "<b\tc@x>", references: ["<a \td@x>"] }),
    ).toEqual(["<a d@x>", "<b c@x>"]);
  });

  it("leaves out an id that no header may have", () => {
    const odd = ["<a\0b@x>", "<a\x01b@x>", "<a\x1bb@x>", "<a\x7fb@x>", "<é@x>"];
    for (const id of odd) {
      const ok = "<ok@x>";
      expect(buildReferences({ rfcMessageId: ok, references: [id] })).toEqual([
        ok,
      ]);
      expect(buildReferences({ rfcMessageId: id, references: [ok] })).toEqual([
        ok,
      ]);
    }
  });
});

describe("ownMessageId", () => {
  it.each<[string, string, string]>([
    ["an id", "<a@x>", "<a@x>"],
    ["a comment behind it", "<a@x> (added by b@x.io)", "<a@x>"],
    ["an id with a space", "<a b@x> (c)", "<a b@x>"],
    ["two ids", "<a@x> <b@x>", "<a@x> <b@x>"],
    ["one id twice", "<a@x> <a@x>", "<a@x>"],
    ["no angle brackets", '"a b"@x', '<"a b"@x>'],
    ["no angle brackets, and a comment", "a@x (c)", "<a@x>"],
    ["no id", "on Monday", "on Monday"],
    ["nothing", "", ""],
  ])("%s", (_, raw, id) => {
    expect(ownMessageId(raw)).toBe(id);
  });
});

describe("messageIds", () => {
  it.each<[string, string, string[]]>([
    ["one id", "<a@x>", ["<a@x>"]],
    ["several", "<a@x> <b@x>\r\n\t<c@x>", ["<a@x>", "<b@x>", "<c@x>"]],
    ["nothing between them", "<a@x><b@x>,<c@x>", ["<a@x>", "<b@x>", "<c@x>"]],
    ["a comment", "<a@x> (sent on Monday)", ["<a@x>"]],
    ["ids in comments", "(was <b@x> (or <c@x>)) <a@x>", ["<a@x>"]],
    ["an escaped bracket in one", "(a \\) <b@x>) <a@x>", ["<a@x>"]],
    ["words before", "Your message of Monday <a@x>", ["<a@x>"]],
    ["an address in words", "From bob@x.io on Monday <a@x>", ["<a@x>"]],
    ["a quoted name", `"Bob <bob@x.io>" wrote <a@x>`, ["<a@x>"]],
    ["an unclosed comment", "Re :( <a@x> (b) <b@x>", ["<a@x>", "<b@x>"]],
    ["an unclosed quote", `5" nails <a@x>`, ["<a@x>"]],
    ["brackets in an id", `<"a(b"@x>`, [`<"a(b"@x>`]],
    ["an id folded in two", "<abc\r\n def@x>", ["<abc def@x>"]],
    [
      "an id with a space in it",
      "< Bob S.1@x > <b@x>",
      ["<Bob S.1@x>", "<b@x>"],
    ],
    ["one that never ends", "<a@x> <b@x", ["<a@x>", "<b@x>"]],
    ["brackets twice", "<<a@x>>", ["<a@x>"]],
    ["a bare id", "a@x", ["<a@x>"]],
    ["a bare id with a comment", "a@x (Monday)", ["<a@x>"]],
    ["a bare id with no @", "abc123", ["<abc123>"]],
    ["bare ids", "a@x b@x", ["<a@x>", "<b@x>"]],
    ["bare and not", "a@x <b@x>", ["<a@x>", "<b@x>"]],
    ["only words", "Your message of Monday", []],
    ["an address in only words", "Message from bob@x.io of Monday", []],
    ["nothing", " <> ", []],
    ["empty", "", []],
  ])("%s", (_, raw, ids) => {
    expect(messageIds(raw)).toEqual(ids);
  });

  it("takes linear time, whatever it is given", () => {
    const start = performance.now();
    for (const piece of [
      "(",
      ")",
      '"',
      "<",
      ">",
      "\\",
      '("',
      '"(',
      "<(",
      "a ",
    ]) {
      messageIds(piece.repeat(500_000));
    }
    expect(performance.now() - start).toBeLessThan(5000);
  });
});
