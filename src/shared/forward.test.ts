import { describe, expect, it } from "vitest";
import {
  composeForward,
  FORWARD_SEPARATOR,
  forwardHeaderBlock,
  forwardSubject,
  originalFromRow,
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
      "Fwd: a long folded  subject",
    );
    expect(forwardSubject("FW:\tHi")).toBe("FW: Hi");
  });

  it("cuts to 998 characters", () => {
    const out = forwardSubject("x".repeat(998));
    expect(out).toHaveLength(998);
    expect(out.startsWith("Fwd: x")).toBe(true);
  });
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
    expect(lines[3]).toBe("Subject: a  Bcc: x");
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
    expect(r.text).toContain("- a  From: evil@x.io .txt (2 bytes)");
    expect(r.text).not.toMatch(/\r|\nFrom: evil/);
    expect(r.html).toContain("<li>a  From: evil@x.io .txt (2 bytes)</li>");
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
});
