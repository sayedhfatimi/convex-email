import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseMime } from "./mime";

function fixture(name: string): ArrayBuffer {
  const buf = readFileSync(
    new URL(`../../test/fixtures/${name}`, import.meta.url),
  );
  return buf.buffer.slice(
    buf.byteOffset,
    buf.byteOffset + buf.byteLength,
  ) as ArrayBuffer;
}

describe("parseMime", () => {
  it("parses a simple message", async () => {
    const m = await parseMime(fixture("simple.eml"));
    expect(m.subject).toBe("Simple probe");
    expect(m.from).toEqual({ address: "sender@example.com", name: "Sender" });
    expect(m.to).toEqual([
      { address: "recipient@example.com", name: "Recipient" },
    ]);
    expect(m.text?.trim()).toBe("Hello from the probe.");
    expect(m.messageId).toBe("<probe-1@example.com>");
    expect(m.date).toBe(Date.UTC(2026, 11, 3, 6, 0, 0));
    expect(m.references).toEqual([]);
    expect(m.attachments).toEqual([]);
    expect(m.headers.some((h) => h.name.toLowerCase() === "subject")).toBe(
      true,
    );
  });

  it("leaves date unset when there is no Date header", async () => {
    const raw =
      "From: a@x.example\r\nTo: b@y.example\r\nSubject: no date\r\nMessage-ID: <1@x.example>\r\n\r\nhello\r\n";
    const bytes = new TextEncoder().encode(raw);
    const buf = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    const m = await parseMime(buf);
    expect(m.date).toBeUndefined();
    expect(m.subject).toBe("no date");
    expect(m.text?.trim()).toBe("hello");
  });

  it("parses In-Reply-To and References", async () => {
    const m = await parseMime(fixture("reply.eml"));
    expect(m.inReplyTo).toBe("<a1@example.com>");
    expect(m.references).toEqual(["<root@example.com>", "<a1@example.com>"]);
  });

  it("parses an attachment with decoded size", async () => {
    const m = await parseMime(fixture("multipart-attachment.eml"));
    expect(m.attachments).toHaveLength(1);
    const a = m.attachments[0];
    expect(a?.filename).toBe("report.pdf");
    expect(a?.contentType).toBe("application/pdf");
    expect(a?.disposition).toBe("attachment");
    expect(a?.size).toBe("%PDF-1.4 hello report".length);
    expect(a?.content.byteLength).toBe(a?.size);
    expect(a?.content).toBeInstanceOf(ArrayBuffer);
  });

  it("decodes RFC 2047 subject and filename", async () => {
    const m = await parseMime(fixture("non-ascii.eml"));
    expect(m.subject).toBe("Grüße");
    expect(m.attachments[0]?.filename).toBe("résumé.pdf");
  });

  it("flattens group recipients and strips cid brackets", async () => {
    const m = await parseMime(fixture("inline-group.eml"));
    expect(m.to.map((a) => a.address)).toEqual([
      "g1@x.com",
      "g2@x.com",
      "h@x.com",
    ]);
    expect(m.attachments[0]?.contentId).toBe("logo@example.com");
    expect(m.attachments[0]?.disposition).toBe("inline");
  });
});
