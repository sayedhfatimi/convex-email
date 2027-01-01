import { describe, expect, it } from "vitest";
import { idsForApp, readIds, readMessageIds } from "./mailIds.js";
import { bracketed, idsInHeader } from "./threading.js";

const header = (name: string, value: string) => ({ name, value });
const own = (value: string) =>
  readMessageIds([header("Message-ID", value)]).mailId;
const cited = (value: string, name = "References") =>
  readMessageIds([header(name, value)]).citedIds;

describe("readMessageIds", () => {
  it.each<[string, string]>([
    ["as the standard says", "<ab@x.io>"],
    ["without angle brackets", "ab@x.io"],
    ["with only the first", "<ab@x.io"],
    ["with only the last", "ab@x.io>"],
    ["with one on the wrong side", ">ab@x.io"],
    ["with two of each", "<<ab@x.io>>"],
    ["with space inside the brackets", "< ab@x.io >"],
    ["with space around them", "  <ab@x.io>\t"],
    ["folded", "<a\r\n b@x.io>"],
    ["folded with a tab", "\r\n\t<ab@\r\n\tx.io>"],
    ["with a comment", "<ab@x.io> (added by postmaster@relay.io)"],
    ["with a comment before", "(from <c@d.io>) <ab@x.io>"],
    ["folded, with a comment", "<a\r\n b@x.io> (c)"],
    ["with a comment inside the brackets", "<ab@x.io (on Monday)>"],
    ["without brackets, with a comment", "ab@x.io (on Monday)"],
    ["without brackets, after a comment", "(Monday) ab@x.io"],
    ["without brackets, with a comma", "ab@x.io,"],
    ["in an encoded word", "=?utf-8?Q?=3Cab=40x.io=3E?="],
    ["in one of base64", "=?UTF-8?B?PGFiQHguaW8+?="],
    ["in two", "=?utf-8?Q?=3Cab?=\r\n =?utf-8?Q?=40x.io=3E?="],
    ["with an encoded word inside", "<=?us-ascii?Q?ab=40x.io?=>"],
    ["in one without brackets", "=?utf-8?Q?ab=40x.io?="],
    ["in one with a comment", "=?utf-8?Q?=3Cab=40x.io=3E?= (on Monday)"],
  ])("gives one string for an id written %s", (_, written) => {
    expect(own(written)).toBe("<ab@x.io>");
    expect(cited(written)).toEqual(["<ab@x.io>"]);
    expect(cited(written, "In-Reply-To")).toEqual(["<ab@x.io>"]);
  });

  it.each<[string, string, string]>([
    ["a quoted part", '<"a b"@x>', '<"ab"@x>'],
    ["a bracket in quotes", '<"a(b"@x>', '<"a(b"@x>'],
    ["a space", "<Bob Smith.1@pc>", "<BobSmith.1@pc>"],
    ["a comma", "<a,b@x>", "<a,b@x>"],
    ["letters of other alphabets", "<é@x>", "<é@x>"],
    ["an address of digits", "<a@[192.0.2.1]>", "<a@[192.0.2.1]>"],
    ["no @", "<abc123>", "<abc123>"],
    ["capitals", "<Ab@X>", "<Ab@X>"],
  ])("leaves an id with %s whole", (_, written, id) => {
    expect(own(written)).toBe(id);
    expect(cited(written)).toEqual([id]);
  });

  it.each([
    ["a quoted part without brackets", '"a"@x.io'],
    ["a quoted part with a space", '"a b"@x.io'],
    ["a quoted part after words", '"Bob" "a"@x.io'],
    ["a bracket in quotes", '"<a@x>"@y'],
    ["a bracket in the middle", "a>b@c.io"],
    ["a bracket in the middle, in quotes", '"a>b"@c.io'],
    ["itself behind it", "<a@x.io> <a@x.io>"],
    ["a bare one behind it", "a@x.io <a@x.io>"],
  ])("gives one string for an id with %s", (_, written) => {
    const id = own(written);
    expect(id).toBeDefined();
    expect(cited(written)).toEqual([id]);
    expect(cited(written, "In-Reply-To")).toEqual([id]);
  });

  it("gives one string for an id however it is written and wherever it is", () => {
    const pieces = [
      "<",
      ">",
      '"',
      "(",
      ")",
      "@",
      ".",
      ",",
      " ",
      "a",
      "b",
      "\\",
    ];
    let x = 11;
    const next = (below: number) => {
      x = (x * 48271) % 2147483647;
      return x % below;
    };
    let same = 0;
    // Gathered, not expected one by one: 80,000 calls of expect take seconds.
    const differ: string[] = [];
    for (let i = 0; i < 40_000; i++) {
      let value = "";
      for (let n = next(9); n >= 0; n--) value += pieces[next(pieces.length)];
      const refs = cited(value) ?? [];
      // In-Reply-To is stored as one string, and read again.
      const replied = cited(value, "In-Reply-To") ?? [];
      if (replied.join("\n") !== refs.join("\n")) differ.push(value);
      if (refs.length === 1) {
        if (own(value) !== refs[0]) differ.push(value);
        same++;
      }
    }
    expect(differ).toEqual([]);
    expect(same).toBeGreaterThan(4_000);
  });

  it("reads every In-Reply-To and References, when there are several", () => {
    expect(
      readMessageIds([
        header("References", "<a@x>"),
        header("In-Reply-To", "<b@x>"),
        header("references", '<c@x> "'),
        header("References", '" <d@x>'),
        header("in-reply-to", "=?utf-8?Q?=3Ce=40x=3E?= (on Monday)"),
      ]),
    ).toEqual({ citedIds: ["<e@x>", "<b@x>", "<d@x>", "<c@x>", "<a@x>"] });
  });

  it("names the nearest first, each once", () => {
    expect(
      readMessageIds([
        header("references", "<a@x> <b@x> <c d@x> <b@x>"),
        header("IN-REPLY-TO", "<cd@x> <e@x>"),
      ]),
    ).toEqual({ citedIds: ["<e@x>", "<cd@x>", "<b@x>", "<a@x>"] });
  });

  it("says nothing where there is nothing to say", () => {
    expect(readMessageIds([])).toEqual({});
    expect(
      readMessageIds([
        header("Message-ID", "<>"),
        header("In-Reply-To", "Your message of Monday"),
        header("References", " "),
      ]),
    ).toEqual({});
  });

  it("takes nobody in the mail for an id", () => {
    const people = [
      header("From", "Eve <eve@x.io>"),
      header("To", "Bob <Bob@x.io>"),
      header("Cc", "=?utf-8?Q?J=C3=BCrgen?= <j@x.io>"),
      header("Reply-To", "list@x.io"),
    ];
    for (const who of ["eve@x.io", "bob@x.io", "j@x.io", "LIST@x.io"]) {
      const value = `<q@x> from <${who}>`;
      expect(
        readMessageIds([...people, header("In-Reply-To", value)]).citedIds,
      ).toEqual(["<q@x>"]);
    }
  });

  it("keeps the last 10, and the first and the last 49, and says that it left some out", () => {
    const ids = (n: number, of: string) =>
      Array.from({ length: n }, (_, i) => `<${of}${i}@x>`);
    const read = (answered: number, refs: number) =>
      readMessageIds([
        header("In-Reply-To", ids(answered, "a").join(" ")),
        header("References", ids(refs, "r").join(" ")),
      ]);
    expect(read(10, 50).citedIds).toHaveLength(60);
    expect(read(10, 50).citedIdsCut).toBeUndefined();
    expect(read(11, 50).citedIdsCut).toBe(true);
    expect(read(10, 51).citedIdsCut).toBe(true);
    expect(read(10, 51).citedIds).toEqual([
      ...ids(10, "a").reverse(),
      ...ids(51, "r").slice(2).reverse(),
      "<r0@x>",
    ]);
    const references = ids(200, "r");
    // As they were written.
    expect(readIds({ references, people: [] }).references).toEqual([
      "<r0@x>",
      ...references.slice(-49),
    ]);
  });

  it("leaves out an id that is too long, and says so for a cited one", () => {
    const long = `<${"a".repeat(600)}@x>`;
    expect(own(long)).toBeUndefined();
    expect(readMessageIds([header("References", `<a@x> ${long}`)])).toEqual({
      citedIds: ["<a@x>"],
      citedIdsCut: true,
    });
  });

  it("measures an id without the white space that a server put in it", () => {
    // 512 bytes with the brackets, the most that is kept.
    const id = `<${"a".repeat(250)}${"b".repeat(258)}@x>`;
    expect(id).toHaveLength(512);
    for (const fold of ["\r\n ", "\r\n\t", " ".repeat(3000)]) {
      const folded = `<${"a".repeat(250)}${fold}${"b".repeat(258)}@x>`;
      expect(own(folded)).toBe(id);
      const found = { citedIds: [id] };
      expect(readMessageIds([header("References", folded)])).toEqual(found);
      expect(readMessageIds([header("In-Reply-To", folded)])).toEqual(found);
      // What is stored is never longer than that.
      const stored = readIds({
        messageId: folded,
        references: [folded],
        people: [],
      });
      expect(stored).toMatchObject({ rfcMessageId: id, references: [id] });
    }
    expect(own(id.replace("@", "b\r\n @"))).toBeUndefined();
  });

  it("makes up no id where a stored header was cut", () => {
    const some = Array.from({ length: 30 }, (_, i) => `<${i}@x>`);
    for (const end of [
      `<${"a".repeat(9000)}@x>`,
      `<b@x.io> ${"<c@x> ".repeat(2000)}`,
    ]) {
      const value = `${some.join(" ")} ${end}`.slice(0, 8190);
      const read = readMessageIds([header("References", value)]);
      expect(read.citedIdsCut).toBe(true);
      for (const id of read.citedIds ?? []) {
        expect([...some, "<b@x.io>", "<c@x>"]).toContain(id);
      }
    }
    // Cut in the middle of an id.
    const cut = `${"<b@x> ".repeat(1364)}<abc@x`;
    expect(cut).toHaveLength(8190);
    expect(cited(cut)).toEqual(["<b@x>"]);
  });

  it("says the same as the component, which reads the mail itself", () => {
    const people = [{ address: "bob@x.io" }];
    for (const messageId of [
      "<a@x>",
      "a@x (c)",
      "<a b@x> (c)",
      "<a@x> <b@x>",
    ]) {
      for (const value of ["<c d@x> e@x", "<q@x> from Bob <bob@x.io>", "x"]) {
        const stored = readIds({
          messageId,
          inReplyTo: value,
          references: idsInHeader(value),
          people,
        });
        expect(idsForApp(stored)).toEqual(
          readMessageIds([
            header("From", "Bob <bob@x.io>"),
            header("Message-ID", messageId),
            header("In-Reply-To", value),
            header("References", value),
          ]),
        );
        expect(stored.rfcMessageId).toBe(bracketed(stored.rfcMessageId ?? ""));
      }
    }
  });

  it("takes linear time, whatever it is given", () => {
    const start = performance.now();
    for (const piece of [
      "(",
      '"',
      "<",
      ">",
      "<a@x>",
      "<(",
      " ",
      "\r\n ",
      "a ",
      "=?",
      "=?utf-8?Q?",
      "=?utf-8?Q?=3C?= ",
      "=?utf-8?B?/w==?= ",
    ]) {
      const value = piece.repeat(50_000);
      for (const name of ["Message-ID", "In-Reply-To", "References"]) {
        readMessageIds([header(name, value)]);
      }
    }
    expect(performance.now() - start).toBeLessThan(4000);
  });
});
