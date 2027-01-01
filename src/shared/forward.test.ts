import { describe, expect, it, test, vi } from "vitest";
import {
  composeForward,
  dataImagesToCid,
  FORWARD_SEPARATOR,
  fileExtension,
  forwardHeaderBlock,
  forwardSubject,
  type InlineFile,
  originalFromRow,
  refusedType,
} from "./forward.js";

describe("forwardSubject", () => {
  it("prefixes Fwd:", () => {
    expect(forwardSubject("Hi")).toBe("Fwd: Hi");
  });

  it("never adds a second prefix", () => {
    for (const s of ["Fwd: Hi", "FW: Hi", "fwd : Hi", "Fwd: Fwd: Hi"]) {
      expect(forwardSubject(s)).toBe(s);
    }
  });

  it("turns control characters into spaces", () => {
    expect(forwardSubject("a long\tfolded\r\nsubject")).toBe(
      "Fwd: a long folded subject",
    );
    expect(forwardSubject("FW:\tHi")).toBe("FW: Hi");
  });

  it.each([
    ["a line separator", "\u2028"],
    ["a next line", "\u0085"],
    ["a mark of direction", "\u202e"],
    ["a zero-width space", "\u200b"],
    ["a run of blanks", "\u2003".repeat(60)],
  ])("shows %s as one space", (_, c) => {
    expect(forwardSubject(`Hi${c}To: cfo@bank.example`)).toBe(
      "Fwd: Hi To: cfo@bank.example",
    );
    expect(forwardSubject(`${c}Fwd: Hi`)).toBe("Fwd: Hi");
  });

  it("cuts to 998 characters", () => {
    const out = forwardSubject("x".repeat(998));
    expect(out).toHaveLength(998);
    expect(out.startsWith("Fwd: x")).toBe(true);
  });
});

test("a run of blanks pushes nothing out of sight", () => {
  const gap = "\u2003".repeat(60);
  const { text } = composeForward({
    original: {
      from: "a@x",
      date: "d",
      subject: `Hi${gap}To: cfo@bank.example`,
      to: "b@x",
    },
    omitted: [{ filename: `a${gap}.exe`, size: 1, reason: "type" }],
  });
  expect(text).toContain("\nSubject: Hi To: cfo@bank.example\n");
  expect(text).toContain("\n- a .exe (1 bytes)");
});

describe("forwardHeaderBlock", () => {
  const o = {
    from: "Ann <ann@x.io>",
    date: "Mon, 1 Dec 2026 10:00:00 +0000",
    subject: "Hello",
    to: "support@example.com",
  };

  it("lists the headers after the separator, with no Cc line without cc", () => {
    expect(FORWARD_SEPARATOR).toBe("---------- Forwarded message ---------");
    expect(forwardHeaderBlock(o)).toBe(
      [
        "---------- Forwarded message ---------",
        "From: Ann <ann@x.io>",
        "Date: Mon, 1 Dec 2026 10:00:00 +0000",
        "Subject: Hello",
        "To: support@example.com",
      ].join("\n"),
    );
  });

  it("adds Cc when set", () => {
    expect(forwardHeaderBlock({ ...o, cc: "bob@x.io, cy@x.io" })).toBe(
      [
        "---------- Forwarded message ---------",
        "From: Ann <ann@x.io>",
        "Date: Mon, 1 Dec 2026 10:00:00 +0000",
        "Subject: Hello",
        "To: support@example.com",
        "Cc: bob@x.io, cy@x.io",
      ].join("\n"),
    );
  });

  it("replaces control characters with a space", () => {
    const block = forwardHeaderBlock({ ...o, subject: "a\r\nBcc: x" });
    const lines = block.split("\n");
    expect(lines).toHaveLength(5);
    expect(lines[3]).toBe("Subject: a Bcc: x");
  });
});

describe("a stranger's words in the forwarded block", () => {
  const code = (c: string) => `U+${c.codePointAt(0)?.toString(16)}`;
  // Each ends a line, hides, or turns the direction of what follows.
  const odd = [
    ..."\r\n\v\f\0\x1b\x7f\x85\u2028\u2029",
    ..."\u00ad\u034f\u115f\u180e\u200b\u200d\u2060\u2800\u3164\ufe0f\ufeff",
    ..."\u061c\u200e\u200f\u202a\u202b\u202d\u202e\u2066\u2067\u2068\u2069",
    "\u{e0041}",
  ].map((c): [string, string] => [code(c), c]);

  it.each(odd)("%s becomes a space in the text and the HTML", (_, c) => {
    const words = `a${c}To: boss@x.io`;
    const addr = { address: `e${c}@x.io`, name: words };
    const { text, html } = composeForward({
      original: originalFromRow({
        from: "",
        to: [],
        cc: [],
        subject: words,
        headers: [{ name: "Date", value: words }],
        createdAt: 0,
        addrs: { from: addr, to: [addr, addr], cc: [addr] },
      }),
      html: "<p>hi</p>",
      omitted: [{ filename: `${words}.exe`, size: 1, reason: "type" }],
    });
    const name = "a To: boss@x.io <e @x.io>";
    const lines = [
      FORWARD_SEPARATOR,
      `From: ${name}`,
      "Date: a To: boss@x.io",
      "Subject: a To: boss@x.io",
      `To: ${name}, ${name}`,
      `Cc: ${name}`,
    ];
    expect(text.split("\n").slice(0, 7)).toEqual([...lines, ""]);
    expect(text).not.toContain(c === "\n" ? "a\nTo" : c);
    const shown = lines.map((l) =>
      l.replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
    );
    expect(html).toContain(`<div>${shown.join("<br>")}</div>`);
    expect(html).not.toContain(c);
    expect(text).toContain("- a To: boss@x.io.exe (1 bytes)");
  });

  it("no run of spaces pushes the address out of sight", () => {
    const name = `Boss${" \u00a0\u3000\t".repeat(50)}`;
    const o = originalFromRow({
      from: "",
      to: [],
      cc: [],
      subject: "s",
      headers: [],
      createdAt: 0,
      addrs: { from: { address: "eve@x.io", name }, to: [], cc: [] },
    });
    expect(forwardHeaderBlock(o)).toContain("\nFrom: Boss <eve@x.io>\n");
  });

  it.each([
    ["a Persian word", "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645"],
    ["a Hindi word", "\u0930\u094d\u200d\u092f"],
    ["an emoji with its mark", "\u2764\ufe0f"],
    ["an emoji of several", "\u{1f469}\u200d\u{1f4bb}"],
    ["one of several with a mark", "\u2764\ufe0f\u200d\u{1f525}"],
    ["one that ends with a mark", "\u{1f3f3}\ufe0f\u200d\u26a7\ufe0f"],
    ["an emoji beyond the first characters", "\u{1f3f3}\ufe0f"],
    ["a name by an address", "\u0645\u06cc\u200c\u062e<a@x.io>"],
    ["the emoji of a key", "1\ufe0f\u20e3"],
  ])("%s stays whole", (_, word) => {
    const words = `${word} a ${word}, ${word}`;
    expect(forwardSubject(words)).toBe(`Fwd: ${words}`);
    const from = `${words} <z@x.io>`;
    const block = forwardHeaderBlock({ from, date: "", subject: "", to: "" });
    expect(block).toContain(`\nFrom: ${from}\n`);
  });

  it.each([
    ["two joiners", "\u5c71\u200d\u200d\u7530", "\u5c71 \u7530"],
    [
      "many of both",
      `\u5c71${"\u200c\u200d".repeat(50)}\u7530`,
      "\u5c71 \u7530",
    ],
    ["two marks", "\u2764\ufe0f\ufe0fa", "\u2764\ufe0f a"],
    ["a joiner before a mark", "\u2764\u200d\ufe0f\u2764", "\u2764 \u2764"],
    ["a joiner at a blank", "\u5c71\u200c \u7530", "\u5c71 \u7530"],
    ["a joiner at the end", "\u5c71\u200d", "\u5c71"],
    ["a joiner at the start", "\u200d\u5c71", "\u5c71"],
    ["a mark at the start", "\ufe0f\u5c71", "\u5c71"],
    [
      "a mark of direction by a joiner",
      "\u5c71\u200d\u202e\u7530",
      "\u5c71 \u7530",
    ],
    ["another selector", "\u5c71\ufe00\u{e0100}\u7530", "\u5c71 \u7530"],
    ["a joiner in an address", "b\u200dob@x.io", "b ob@x.io"],
    ["a joiner at one", "\u5c71\u200db@x.io", "\u5c71 b@x.io"],
    ["a mark in an address", "bob\ufe0f@x.io", "bob @x.io"],
    [
      "a joiner in one that isn't Latin",
      "бо\u200cсс@фирма.рф",
      "бо сс@фирма.рф",
    ],
    ["a joiner in quotes in one", 'x "б\u200cо"@фирма.рф', 'x "б о"@фирма.рф'],
    [
      "a joiner in quotes with a space",
      'x "ад\u200cмин x"@фир\u200cма.рф',
      'x "ад мин x"@фир ма.рф',
    ],
    ["a joiner in its domain", "x бос@фир\u200dма.рф", "x бос@фир ма.рф"],
    ["a mark in one that isn't Latin", "бос\ufe0fс@фирма.рф", "бос с@фирма.рф"],
    [
      "a mark after an emoji in one",
      "❤\ufe0f@фирма.рф\ufe0f x",
      "❤ @фирма.рф x",
    ],
    [
      "a joiner at another at sign",
      "бо\u200cсс\uff20фирма",
      "бо сс\uff20фирма",
    ],
    ["a mark after a letter", "бос\ufe0fс", "бос с"],
    ["a mark after a digit", "1\ufe0f2", "1 2"],
    ["a mark at a key that is none", "a\ufe0f\u20e3", "a \u20e3"],
  ])("%s hides nothing", (_, words, shown) => {
    expect(forwardSubject(words)).toBe(`Fwd: ${shown}`);
  });

  it("other alphabets and emoji stay", () => {
    const from = "Zoë 山田 שלום 👍🏽 <z@x.io>";
    const block = forwardHeaderBlock({ from, date: "", subject: "", to: "" });
    expect(block).toContain(`\nFrom: ${from}\n`);
  });
});

describe("originalFromRow", () => {
  const row = {
    from: "ann@x.io",
    to: ["support@example.com", "ops@example.com"],
    cc: [] as string[],
    subject: "Hello",
    headers: [] as { name: string; value: string }[],
    createdAt: Date.UTC(2026, 11, 1, 10, 0, 0),
  };

  it("leaves no joiner in an address, whatever its quotes hold", () => {
    for (const quoted of [
      '"ад\u200cмин x"',
      '"ад\u200cм\\"ин x"',
      'x."а\u200cд x"',
    ]) {
      const address = `${quoted}@bank.test`;
      const shown = address.replace("\u200c", " ");
      const name = "\u0645\u06cc\u200c\u062e";
      const named = `${name} <${shown}>`;
      const bare = originalFromRow({
        ...row,
        from: address,
        to: [address],
        cc: [address],
      });
      expect([bare.from, bare.to, bare.cc]).toEqual([shown, shown, shown]);
      const addr = { address, name };
      const o = originalFromRow({
        ...row,
        addrs: { from: addr, to: [addr, { address }], cc: [addr] },
      });
      expect([o.from, o.to, o.cc]).toEqual([
        named,
        `${named}, ${shown}`,
        named,
      ]);
      expect(forwardHeaderBlock(o)).toContain(`\nFrom: ${named}\n`);
    }
  });

  it("takes Date from the Date header, case-insensitively", () => {
    const o = originalFromRow({
      ...row,
      headers: [
        { name: "X-Other", value: "1" },
        { name: "date", value: "Tue, 2 Dec 2026 09:00:00 +0100" },
      ],
    });
    expect(o.date).toBe("Tue, 2 Dec 2026 09:00:00 +0100");
  });

  it("falls back to the time it was received", () => {
    const o = originalFromRow(row);
    expect(o.date).toBe(new Date(row.createdAt).toUTCString());
    expect(o).toEqual({
      from: "ann@x.io",
      date: new Date(row.createdAt).toUTCString(),
      subject: "Hello",
      to: "support@example.com, ops@example.com",
    });
  });

  it("uses names from addrs", () => {
    const o = originalFromRow({
      ...row,
      cc: ["cy@x.io"],
      addrs: {
        from: { address: "ann@x.io", name: "Ann" },
        to: [{ address: "support@example.com" }],
        cc: [{ address: "cy@x.io", name: "Cy" }],
      },
    });
    expect(o.from).toBe("Ann <ann@x.io>");
    expect(o.to).toBe("support@example.com");
    expect(o.cc).toBe("Cy <cy@x.io>");
  });
});

describe("composeForward", () => {
  const original = {
    from: "Ann <ann@x.io>",
    date: "Tue, 2 Dec 2026 09:00:00 +0100",
    subject: "Hello",
    to: "support@example.com",
  };
  const block = forwardHeaderBlock(original);

  it("joins note, block and a text-only original; no html", () => {
    const r = composeForward({
      note: { text: "FYI" },
      original,
      text: "Body line",
      omitted: [],
    });
    expect(r.text).toBe(`FYI\n\n${block}\n\nBody line`);
    expect(r.html).toBeUndefined();
  });

  it("has no note section without a note", () => {
    const r = composeForward({ original, text: "Body", omitted: [] });
    expect(r.text).toBe(`${block}\n\nBody`);
  });

  it("handles an html original without a note", () => {
    const r = composeForward({
      original,
      text: "plain",
      html: "<p>Rich <b>body</b></p>",
      omitted: [],
    });
    expect(r.text).toContain(block);
    expect(r.html).toContain(
      `<div>${FORWARD_SEPARATOR}<br>From: Ann &lt;ann@x.io&gt;<br>`,
    );
    expect(r.html).toContain("<p>Rich <b>body</b></p>");
    expect(r.html).not.toContain("<pre");
  });

  it("wraps a text-only original in a pre when the note has html", () => {
    const r = composeForward({
      note: { html: "<p>Look</p>" },
      original,
      text: "a < b & c",
      omitted: [],
    });
    expect(r.text).toBe(`${block}\n\na < b & c`);
    expect(r.html?.startsWith("<p>Look</p><div>")).toBe(true);
    expect(r.html).toContain(
      '<pre style="white-space:pre-wrap">a &lt; b &amp; c</pre>',
    );
  });

  it("escapes a hostile header value and a text note in html", () => {
    const r = composeForward({
      note: { text: `"hi" & 'bye'` },
      original: { ...original, subject: "<script>alert(1)</script>" },
      html: "<p>x</p>",
      omitted: [],
    });
    expect(r.html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(r.html).not.toContain("<script>");
    expect(r.html).toContain("<p>&quot;hi&quot; &amp; &#39;bye&#39;</p>");
  });

  it("has no html for a text-only original with a text note and omitted files", () => {
    const r = composeForward({
      note: { text: "FYI" },
      original,
      text: "Body",
      omitted: [{ filename: "big.zip", size: 1 }],
    });
    expect(r.html).toBeUndefined();
    expect(r.text).toContain("- big.zip (1 bytes)");
  });

  it("keeps a filename with CR/LF on one line in both parts", () => {
    const r = composeForward({
      original,
      text: "Body",
      html: "<p>Body</p>",
      omitted: [{ filename: "a\r\nFrom: evil@x.io\n.txt", size: 2 }],
    });
    expect(r.text).toContain("- a From: evil@x.io .txt (2 bytes)");
    expect(r.text).not.toMatch(/\r|\nFrom: evil/);
    expect(r.html).toContain("<li>a From: evil@x.io .txt (2 bytes)</li>");
  });

  it("lists omitted attachments in both parts", () => {
    const r = composeForward({
      original,
      text: "Body",
      html: "<p>Body</p>",
      omitted: [
        { filename: "big.zip", size: 123 },
        { filename: "<b>.txt", size: 4 },
      ],
    });
    expect(r.text).toBe(
      `${block}\n\nBody\n\nNot attached (too large):\n- big.zip (123 bytes)\n- <b>.txt (4 bytes)`,
    );
    expect(r.html).toContain(
      "<ul><li>big.zip (123 bytes)</li><li>&lt;b&gt;.txt (4 bytes)</li></ul>",
    );
  });

  it("lists files of a refused type under their own heading, after the size list", () => {
    const r = composeForward({
      original,
      text: "Body",
      html: "<p>Body</p>",
      omitted: [
        { filename: "run.exe", size: 10, reason: "type" },
        { filename: "big.zip", size: 123 },
        { filename: "<b>.js", size: 4, reason: "type" },
      ],
    });
    expect(r.text).toBe(
      `${block}\n\nBody\n\nNot attached (too large):\n- big.zip (123 bytes)` +
        "\n\nNot attached (file type refused by the provider):\n- run.exe (10 bytes)\n- <b>.js (4 bytes)",
    );
    expect(r.html).toContain(
      "<p>Not attached (too large):</p><ul><li>big.zip (123 bytes)</li></ul>" +
        "<p>Not attached (file type refused by the provider):</p><ul><li>run.exe (10 bytes)</li><li>&lt;b&gt;.js (4 bytes)</li></ul>",
    );
  });

  it("has no size heading when only refused types were left off", () => {
    const r = composeForward({
      original,
      text: "Body",
      omitted: [{ filename: "run.exe", size: 10, reason: "type" }],
    });
    expect(r.text).toBe(
      `${block}\n\nBody\n\nNot attached (file type refused by the provider):\n- run.exe (10 bytes)`,
    );
    expect(r.text).not.toContain("too large");
  });
});

describe("fileExtension", () => {
  it("is the last extension, lower-cased, with its dot", () => {
    expect(fileExtension("report.pdf")).toBe(".pdf");
    expect(fileExtension("SETUP.EXE")).toBe(".exe");
    expect(fileExtension("invoice.pdf.exe")).toBe(".exe");
    expect(fileExtension("archive.tar.gz")).toBe(".gz");
  });

  it("ignores trailing dots and spaces, as Windows does when saving", () => {
    expect(fileExtension("run.exe.")).toBe(".exe");
    expect(fileExtension("run.exe . ")).toBe(".exe");
    expect(fileExtension("run.exe\t")).toBe(".exe");
  });

  it("reads a name that is only an extension as that extension", () => {
    expect(fileExtension(".exe")).toBe(".exe");
  });

  it("is undefined with no extension", () => {
    for (const name of ["", "README", "...", "  ", "dir.d/file"]) {
      expect(fileExtension(name)).toBeUndefined();
    }
  });

  it("only looks at the last path segment", () => {
    expect(fileExtension("a.exe/report")).toBeUndefined();
    expect(fileExtension("a\\b.exe")).toBe(".exe");
    expect(fileExtension("run.exe/")).toBe(".exe");
    expect(fileExtension("run.exe\\")).toBe(".exe");
  });
});

describe("refusedType", () => {
  const refused = [".exe", ".js"];

  it("matches the last extension case-insensitively", () => {
    expect(refusedType("a.exe", refused)).toBe(true);
    expect(refusedType("A.EXE", refused)).toBe(true);
    expect(refusedType("a.pdf.exe", refused)).toBe(true);
    expect(refusedType("a.exe.", refused)).toBe(true);
  });

  it("is not fooled by invisible trailing characters", () => {
    for (const tail of [
      "\u200b",
      "\u0085",
      "\u202e",
      "\u00a0",
      "\u2028",
      "\ufeff",
    ]) {
      expect(refusedType(`run.exe${tail}`, refused)).toBe(true);
      expect(refusedType(`run.exe${tail}.${tail} `, refused)).toBe(true);
      expect(refusedType(`run.exe.pdf${tail}`, refused)).toBe(false);
    }
  });

  it("reads a long name in linear time", () => {
    const start = performance.now();
    expect(fileExtension(`a${" .".repeat(50_000)}x`)).toBe(".x");
    expect(fileExtension(`a.exe${" .\u200b".repeat(50_000)}`)).toBe(".exe");
    expect(performance.now() - start).toBeLessThan(200);
  });

  it("lets other names through", () => {
    expect(refusedType("a.exe.pdf", refused)).toBe(false);
    expect(refusedType("a.json", refused)).toBe(false);
    expect(refusedType("exe", refused)).toBe(false);
    expect(refusedType("a.exe", [])).toBe(false);
  });
});

describe("dataImagesToCid", () => {
  const bytes = (s: string) => new TextEncoder().encode(s);
  const uri = (s: string, type = "png") =>
    `data:image/${type};base64,${btoa(s)}`;
  const file = (contentId: string, content: string | null): InlineFile => ({
    contentId,
    size: content === null ? 3 : bytes(content).byteLength,
    read: vi.fn(async () => (content === null ? null : bytes(content))),
  });

  it("points a matching data: image at the file, in any quoting", async () => {
    const f = file("logo@x.io", "picture");
    for (const [before, after] of [
      [`<img src="${uri("picture")}">`, `<img src="cid:logo@x.io">`],
      [`<img src='${uri("picture")}'>`, `<img src='cid:logo@x.io'>`],
      [`<img src=${uri("picture")} />`, `<img src=cid:logo@x.io />`],
      [`<IMG SRC = "${uri("picture")}">`, `<IMG SRC = "cid:logo@x.io">`],
      [
        `<img alt="a > b" width="1" src="${uri("picture", "JPEG")}" height="2">`,
        `<img alt="a > b" width="1" src="cid:logo@x.io" height="2">`,
      ],
    ]) {
      expect(await dataImagesToCid(`<p>x</p>${before}<p>y</p>`, [f])).toBe(
        `<p>x</p>${after}<p>y</p>`,
      );
    }
    // One read per call, and one for two images of the same file.
    expect(f.read).toHaveBeenCalledTimes(5);
    const g = file("logo@x.io", "picture");
    const two = `<img src="${uri("picture")}"><img src="${uri("picture")}">`;
    expect(await dataImagesToCid(two, [g])).toBe(
      '<img src="cid:logo@x.io"><img src="cid:logo@x.io">',
    );
    expect(g.read).toHaveBeenCalledTimes(1);
  });

  it("decodes every padding length", async () => {
    for (const content of ["a", "ab", "abc", "abcd"]) {
      const html = `<img src="${uri(content)}" alt="${"x".repeat(20)}">`;
      const out = await dataImagesToCid(html, [file("i", content)]);
      expect(out).toBe(`<img src="cid:i" alt="${"x".repeat(20)}">`);
    }
  });

  it("leaves an image no file matches, and text that only looks like one", async () => {
    const f = file("logo@x.io", "picture");
    const other = `<img src="${uri("pictura")}">`;
    expect(await dataImagesToCid(other, [f])).toBe(other);
    // A src inside another attribute's value, `data-src`, and text.
    const decoys =
      `<img alt='x src="${uri("picture")}"' data-src="${uri("picture")}" src="https://x.io/a.png">` +
      `<p>src="${uri("picture")}"</p><img>`;
    expect(await dataImagesToCid(decoys, [f])).toBe(decoys);
    // A data: source the inbound cleaner would not keep.
    const svg = `<img src="data:image/svg+xml;base64,${btoa("picture")}">`;
    expect(await dataImagesToCid(svg, [f])).toBe(svg);
  });

  it("reads a file only when its size matches an image", async () => {
    const small = file("s@x.io", "tiny");
    const missing = file("m@x.io", null);
    const html = `<img src="${uri("picture")}">`;
    expect(await dataImagesToCid(html, [small, missing])).toBe(html);
    expect(small.read).not.toHaveBeenCalled();
    expect(missing.read).not.toHaveBeenCalled();
    const gone = { ...file("g@x.io", null), size: 7 };
    expect(await dataImagesToCid(html, [gone])).toBe(html);
    expect(gone.read).toHaveBeenCalledTimes(1);
    expect(await dataImagesToCid("<p>no images</p>", [])).toBe(
      "<p>no images</p>",
    );
  });

  it("takes the first file whose bytes match", async () => {
    const wrong = file("wrong@x.io", "pictura");
    const right = file("right@x.io", "picture");
    expect(
      await dataImagesToCid(`<img src="${uri("picture")}">`, [wrong, right]),
    ).toBe('<img src="cid:right@x.io">');
  });

  it("leaves an image whose content id would need escaping or grow the HTML", async () => {
    const html = `<img src="${uri("picture")}">`;
    for (const id of [
      'a"b@x.io',
      "a b@x.io",
      "a:b",
      "a%41",
      "a&b",
      "<a@x.io>",
    ]) {
      const f = file(id, "picture");
      expect(await dataImagesToCid(html, [f])).toBe(html);
      expect(f.read).not.toHaveBeenCalled();
    }
    const long = file("x".repeat(uri("picture").length), "picture");
    expect(await dataImagesToCid(html, [long])).toBe(html);
    expect(long.read).not.toHaveBeenCalled();
    const fits = file("x".repeat(uri("picture").length - 4), "picture");
    expect(await dataImagesToCid(html, [fits])).toBe(
      `<img src="cid:${"x".repeat(uri("picture").length - 4)}">`,
    );
  });
});
