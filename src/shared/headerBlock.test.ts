import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it, test } from "vitest";
import { hasMalformedHeaders } from "./headerBlock";
import { parseMime } from "./mime";

/** One byte for each character, so a test can write any byte. */
const bytes = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const utf8 = (s: string) => new TextEncoder().encode(s);
const malformed = (s: string) => hasMalformedHeaders(bytes(s));

const ANN = "From: ann@example.test\r\n";
const EVE = "From: eve@evil.test\r\n";
const BODY = "\r\nhello\r\n";

describe("hasMalformedHeaders", () => {
  test.each([
    ["a lone CR in a header", `X-A: a\r${EVE}${ANN}${BODY}`],
    ["a lone CR at the end of a line", `X-A: a\r\r\n${ANN}${BODY}`],
    ["a lone CR as the empty line", `${ANN}\r${EVE}${BODY}`],
    ["a lone CR as the last byte", "From: ann@example.test\r"],
    ["every line ending in a lone CR", "From: ann@example.test\r\rhello\r"],
    ["one lone LF among CRLFs", `X-A: a\n${ANN}${BODY}`],
    ["one CRLF among lone LFs", "X-A: a\r\nFrom: ann@example.test\n\nhello\n"],
    ["a lone LF as the empty line after CRLFs", `${ANN}\n${EVE}${BODY}`],
    ["a CRLF as the empty line after LFs", "From: ann@example.test\n\r\nhi\n"],
    ["a NUL in a header", `X-A: a\0b\r\n${ANN}${BODY}`],
    ["a NUL as the last byte", "From: ann@example.test\0"],
    ["a line that is no header", `${ANN}junk\r\n${EVE}${BODY}`],
    ["a last line that is no header", `${ANN}junk`],
    ["a no-break space before the colon", `${ANN}From\xa0: eve@evil.test\r\n`],
    ["a space before the colon", `From : eve@evil.test\r\n${ANN}${BODY}`],
    ["a tab before the colon", `From\t: eve@evil.test\r\n${ANN}${BODY}`],
    ["a header with no name", `: eve@evil.test\r\n${ANN}${BODY}`],
    ["a byte order mark", `\xef\xbb\xbf${EVE}${ANN}${BODY}`],
    ["an 8-bit name", `X-\xc3\xa9: a\r\n${ANN}${BODY}`],
    ["a control character in a name", `\x0b${EVE}${ANN}${BODY}`],
    ["a DEL in a name", `X\x7f: a\r\n${ANN}${BODY}`],
    ["a name and its colon on two lines", `From\r\n : eve@evil.test\r\n${ANN}`],
    ["a continuation of nothing", ` ${EVE}${ANN}${BODY}`],
    ["a line of spaces", `${ANN}  \r\n${EVE}${BODY}`],
    ["a line of tabs at the end", `${ANN}\t\t`],
    ["the separator line of an mbox file", `From eve Thu Jan  1\r\n${ANN}`],
    ["a body and no empty line", `${ANN}hello, how are you?\r\nBye\r\n`],
    ["an empty line before the headers", `\r\n${ANN}${BODY}`],
    ["no header at all", BODY],
  ])("%s is malformed", (_, raw) => {
    expect(malformed(raw)).toBe(true);
  });

  test.each([
    ["CRLF lines", `${ANN}Subject: hi\r\n${BODY}`],
    ["LF lines", "From: ann@example.test\nSubject: hi\n\nhello\n"],
    ["headers and no body", `${ANN}Subject: hi\r\n\r\n`],
    ["headers and no empty line", `${ANN}Subject: hi\r\n`],
    ["a last line without its end", `${ANN}Subject: hi`],
    ["nothing at all", ""],
    ["empty headers", `${ANN}Subject:\r\nX-A: \r\nCc:\t\r\n${BODY}`],
    ["a header that starts on its second line", `Subject:\r\n hi\r\n${ANN}`],
    ["a tab before a continuation", `Subject: a\r\n\tb: c\r\n${ANN}${BODY}`],
    ["8-bit text in a value", `Subject: caf\xe9 \xc3\xa9\r\n${ANN}${BODY}`],
    ["odd printable names", `X!#$%&'*+-./^_\`{|}~"(),;<=>?@[\\]: a\r\n${ANN}`],
    ["a colon in a value", `X-A:: b: c\r\n${ANN}${BODY}`],
    ["one very long line", `X-A: ${"a".repeat(100_000)}\r\n${ANN}${BODY}`],
    ["two From headers, which the app sees", `${ANN}${EVE}${BODY}`],
    [
      "anything in the body",
      `${ANN}\r\nany\rthing\ngoes\0here\r\n \r\nFrom : eve\r\n`,
    ],
  ])("%s is well-formed", (_, raw) => {
    expect(malformed(raw)).toBe(false);
  });

  it("does not set it for the headers that mail programs write", () => {
    const gmail = [
      "Return-Path: <ann@example.test>",
      "Received: from mail-ej1-f44.example.test (mail-ej1-f44.example.test [192.0.2.1])",
      " by inbound-smtp.eu-west-1.amazonaws.com with SMTP id abc123",
      " for support@acme.test;",
      " Thu, 31 Dec 2026 10:00:00 +0000 (UTC)",
      "X-SES-Spam-Verdict: PASS",
      "X-SES-Virus-Verdict: PASS",
      "Received-SPF: pass (spfCheck: domain of example.test designates 192.0.2.1 as permitted sender) client-ip=192.0.2.1; envelope-from=ann@example.test;",
      "Authentication-Results: amazonses.com;",
      " spf=pass (spfCheck: domain of example.test designates 192.0.2.1 as permitted sender) client-ip=192.0.2.1;",
      " dkim=pass header.i=@example.test;",
      " dmarc=pass header.from=example.test;",
      "X-SES-RECEIPT: AEFBQUFBQUFBQUF=",
      "DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed;",
      "        d=example.test; s=20230601; t=1798711200; x=1799316000;",
      "        h=to:subject:message-id:date:from:mime-version:from:to:cc:subject;",
      "        b=AbCd==",
      'MIME-Version: 1.0\r\nFrom: "Ann Example" <ann@example.test>',
      "Date: Thu, 31 Dec 2026 10:00:00 +0000",
      "X-Gm-Features: AbC\r\nMessage-ID: <CAF+x=y@mail.example.test>",
      "Subject: =?UTF-8?B?R3LDvMOfZQ==?=",
      "To: support@acme.test",
      'Content-Type: multipart/alternative; boundary="000000000000abc"',
    ];
    const outlook = [
      "Received: from AM0PR01.example.test (2001:db8::1) by",
      " AM0PR02.example.test (2001:db8::2) with Microsoft SMTP Server",
      " (version=TLS1_2, cipher=TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384) id 15.20.1.2",
      "From: Ann <ann@example.test>",
      'To: "support@acme.test" <support@acme.test>',
      "Subject: Order",
      "Thread-Topic: Order",
      "Thread-Index: AQHabc==",
      "Accept-Language: en-GB, en-US",
      "X-MS-Has-Attach:",
      "X-MS-TNEF-Correlator:",
      "x-ms-exchange-antispam-messagedata-0:",
      "\t=?us-ascii?Q?abc?=",
      "Content-Type: multipart/alternative;",
      '\tboundary="_000_AM0PR01_"',
      "MIME-Version: 1.0",
    ];
    const appleMail = [
      "From: Ann <ann@example.test>",
      "Content-Type: multipart/alternative;",
      '\tboundary="Apple-Mail=_1234"',
      "Mime-Version: 1.0 (Mac OS X Mail 16.0 \\(3826.200.121\\))",
      "Subject: Order",
      "Message-Id: <1234@example.test>",
      "To: support@acme.test",
      "X-Mailer: Apple Mail (2.3826.200.121)",
    ];
    const raw8bit = [
      "From: Zoë <zoe@example.test>",
      "Subject: Grüße, 你好 🎉",
      "References:",
      ...Array.from({ length: 60 }, (_, i) => ` <${i}@example.test>`),
    ];
    for (const lines of [gmail, outlook, appleMail, raw8bit]) {
      for (const eol of ["\r\n", "\n"]) {
        const text = [...lines, "", "hello", ""].join("\r\n");
        const raw = utf8(text.replaceAll("\r\n", eol));
        expect(hasMalformedHeaders(raw)).toBe(false);
      }
    }
  });

  it("does not set it for the repo's own messages", () => {
    const dir = new URL("../../test/fixtures/", import.meta.url);
    const names = readdirSync(dir).filter((n) => n.endsWith(".eml"));
    expect(names.length).toBeGreaterThanOrEqual(5);
    for (const name of names) {
      const raw = readFileSync(new URL(name, dir));
      expect([name, hasMalformedHeaders(raw)]).toEqual([name, false]);
    }
  });

  it("agrees with the grammar on odd bytes in any order", () => {
    // The same rules, written as one expression for each kind of line end.
    const header = "[!-9;-~]+:[^\\r\\n\\0]*";
    const more = "[ \\t]+[^ \\t\\r\\n\\0][^\\r\\n\\0]*";
    const wellFormed = ["\\r\\n", "\\n"].map(
      (eol) =>
        new RegExp(
          `^(?:${eol}|${header}(?:${eol}(?:${header}|${more}))*(?:${eol}(?:${eol}[^]*)?)?)?$`,
        ),
    );
    let seed = 1;
    const next = (n: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % n;
    };
    const parts = [
      ...["\r", "\n", "\r\n", "\r\n", "\0", " ", "\t", ":", "\xa0", "\x0b"],
      ...["From", "From: a@b.test", "X-A: b\r\n", "X-A: b\n", "junk"],
    ];
    let well = 0;
    for (let i = 0; i < 20_000; i++) {
      const raw = Array.from(
        { length: next(8) },
        () => parts[next(parts.length)],
      ).join("");
      const expected = !wellFormed.some((r) => r.test(raw));
      if (!expected) well++;
      expect([raw, malformed(raw)]).toEqual([raw, expected]);
    }
    expect(well).toBeGreaterThan(1000);
  });

  it("takes time that grows with the length alone", () => {
    const shapes = [
      (n: number) => `X-A: a\r\n${" a\r\n".repeat(n / 4)}`,
      (n: number) => "a".repeat(n),
      (n: number) => `X-A: a\r\n${" ".repeat(n)}`,
      (n: number) => "a:\r\n".repeat(n / 4),
      (n: number) => `X-A:${" ".repeat(n)}b\r\n`,
    ];
    for (const shape of shapes) {
      const raw = utf8(shape(8_000_000));
      const start = performance.now();
      hasMalformedHeaders(raw);
      // A few tens of milliseconds; a check that goes back takes minutes.
      expect(performance.now() - start).toBeLessThan(2000);
    }
  });
});

describe("parseMime says so", () => {
  const parse = (s: string) => parseMime(bytes(s).buffer as ArrayBuffer);

  it("when another program can read a From that it doesn't give", async () => {
    const folded = await parse(`X-A: a\r${EVE}${ANN}${BODY}`);
    expect(folded.from.address).toBe("ann@example.test");
    expect(folded.malformedHeaders).toBe(true);

    const cut = await parse(`${ANN}junk\r\n${EVE}${BODY}`);
    expect(cut.headers.filter((h) => h.name === "from")).toHaveLength(1);
    expect(cut.malformedHeaders).toBe(true);
  });

  it("and has no such field when all is well", async () => {
    expect(await parse(`${ANN}${BODY}`)).not.toHaveProperty("malformedHeaders");
  });

  it("not for the headers of a part or of an attached message", async () => {
    const parsed = await parse(
      [
        "From: ann@example.test",
        "Content-Type: multipart/mixed; boundary=b",
        "",
        "--b",
        "Content-Type : text/plain",
        "junk",
        "--b",
        "Content-Type: message/rfc822",
        "",
        "From : eve@evil.test\rX: y",
        "",
        "hi",
        "--b--",
        "",
      ].join("\r\n"),
    );
    expect(parsed).not.toHaveProperty("malformedHeaders");
  });
});
