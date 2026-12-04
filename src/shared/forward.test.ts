import { describe, expect, it } from "vitest";
import {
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
