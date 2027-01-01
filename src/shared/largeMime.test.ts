import PostalMime from "postal-mime";
import { describe, expect, test, vi } from "vitest";
import { createFakeKeep } from "../adapters/fake.js";
import { type Keep, parseLargeMime, parseMail } from "./largeMime.js";
import { parseMime } from "./mime.js";
import type { ParsedInbound } from "./types.js";

const encoder = new TextEncoder();
const latin1 = new TextDecoder("latin1");

/** The mail in chunks of `size` bytes, as a download brings it. */
function streamOf(mail: Uint8Array | string, size = 1000) {
  const bytes = typeof mail === "string" ? encoder.encode(mail) : mail;
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(at, at + size));
      at += size;
    },
  });
}

/** A parsed mail with its files in the place where the usual parser has them. */
async function read(mail: string, over: Partial<Keep> = {}, size?: number) {
  const keep = createFakeKeep(over);
  const parsed = await parseLargeMime(streamOf(mail, size), keep);
  const files = await Promise.all(
    parsed.attachments.map(async ({ stored, content, ...a }) => {
      const file = stored && keep.files[Number(stored.storageId)];
      const bytes = file ? await file.arrayBuffer() : content;
      return { ...a, bytes: latin1.decode(bytes) };
    }),
  );
  return { ...parsed, attachments: files, keep };
}

const readLines = async (mail: string, keep: Keep) =>
  await parseLargeMime(streamOf(mail, 65_536), keep);

const lines = (...all: string[]) => all.map((l) => `${l}\r\n`).join("");

const HEAD = ["From: bob@example.com", "To: a@example.com", "Subject: Hello"];

const multipart = (...parts: string[]) =>
  lines(...HEAD, "Content-Type: multipart/mixed; boundary=b", "") +
  parts.map((p) => `--b\r\n${p}\r\n`).join("") +
  lines("--b--");

const file = (content: string, encoding = "base64", name = "a.png") =>
  lines(
    `Content-Type: image/png; name=${name}`,
    `Content-Disposition: attachment; filename=${name}`,
    `Content-Transfer-Encoding: ${encoding}`,
    "",
  ) + content;

const named = (name: string) => file("QUJD", "base64", name);

const text = (content: string, type = "text/plain") =>
  lines(`Content-Type: ${type}`, "") + content;

describe("a random mail is the same, whole or as it comes in", () => {
  /** Numbers that are the same each time (mulberry32). */
  function numbers(seed: number) {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const WORDS = ["hello", "--", "-", "x", "--b", "--b1", "--b1--", "--b--"];
  WORDS.push(" ", "", "é你", "=3D", "=", "QUJD", "foo: bar", "\r", "a\rb");
  WORDS.push("From: z@z", "====", "--b1 ", "<p>hi</p>", ">", "-- ");
  WORDS.push("=3", "=E2=9C=93", "= ", "=\t", "  ", "\r\r\r", "\t");
  const BASE64 = ["QUJDREVG", "QQ==", "QUI=", "WFla", "Q", "/+9", "=", "!"];
  BASE64.push("-", "--x", "é", "AAAA".repeat(20));
  const TYPES = [
    "text/plain",
    "text/html",
    "text/plain; charset=utf-8",
    "text/plain; format=flowed; delsp=yes",
    "TEXT/HTML (x)",
    "image/png",
    'image/png; name="a b.png"',
    "application/octet-stream; name*=utf-8''%C3%A9.bin",
    "text/calendar; method=REQUEST",
    "application/ics",
    "text/csv",
    "message/rfc822",
    "message/rfc822",
    "message/delivery-status",
    "message/feedback-report",
    "multipart/mixed",
    "multipart/mixed; boundary=",
    "garbage",
    "pdf",
    "a/b/c; name=x",
    "",
    "application/pdf; name==?utf-8?q?a=20b?=",
  ];
  const ENCODINGS = [
    "base64",
    "BASE64",
    "(c) base64",
    '"base64"',
    "base64x",
    "base64 x",
    "\r\n base64",
    "quoted-printable",
    "quoted-printable",
  ];
  const DISPOSITIONS = [
    "attachment",
    "inline",
    "attachment; filename=x.txt",
    "attachment x",
    'ATTACHMENT; filename="--b1"',
    "inline; filename=i.png",
  ];
  const MULTIPARTS = ["mixed", "alternative", "related", "digest", "report"];
  const ODD = [" ", "  folded", "no colon here", "From : x", "é: z", ": v"];
  const FROM = ["From: bob@example.com", "From: Bob <b@x.io>", "from:a@b.c"];
  FROM.push("From : q@q");

  /** `isLong`: now and then with a line of hundreds of kilobytes. */
  function randomMail(seed: number, isLong = false): Uint8Array {
    const next = numbers(seed);
    const chance = (p: number) => next() < p;
    const below = (n: number) => Math.floor(next() * n);
    const pick = (all: string[]) => all[below(all.length)] as string;
    const many = (n: number, one: () => string) =>
      Array.from({ length: below(n) }, one).join("");
    const style = below(4);
    const end = () => {
      if (style === 0) return "\n";
      return style === 1 && chance(0.1) ? pick(["\n", "\r\r\n"]) : "\r\n";
    };
    const long = () =>
      isLong && chance(0.01)
        ? `x${pick(WORDS)}`.repeat(30_000 + below(70_000))
        : "";
    const words = (n: number) =>
      many(n, () => pick(WORDS) + many(3, () => pick(WORDS)) + long() + end());
    const base64 = () =>
      many(8, () => pick(BASE64) + (chance(0.6) ? end() : ""));
    const head = (type: string) => {
      const all: string[] = [];
      const add = (p: number, name: string, value: string) =>
        chance(p) && all.push(`${name}: ${value}`);
      add(0.9, "Content-Type", type);
      add(0.1, "Content-Type", pick(TYPES));
      add(0.7, "Content-Transfer-Encoding", pick(ENCODINGS));
      add(0.4, "Content-Disposition", pick(DISPOSITIONS));
      add(0.2, "Content-ID", "<c1@x>");
      if (chance(0.06)) all.push(pick(ODD));
      return all.map((h) => h + end()).join("");
    };
    const gap = () => (chance(0.93) ? end() : "");
    const parts = (boundary: string, depth: number): string =>
      (chance(0.3) ? words(3) : "") +
      many(
        5,
        () =>
          `--${boundary}${chance(0.1) ? "  " : ""}${end()}` +
          part(depth - 1) +
          (chance(0.85) ? end() : ""),
      ) +
      (chance(0.85) ? `--${boundary}--${chance(0.9) ? end() : ""}` : "") +
      (chance(0.2) ? words(3) : "");
    const part = (depth: number): string => {
      if (depth > 0 && chance(0.35)) {
        const boundary = pick(["b", "b1", `c${below(1000)}`, "b:1", "b "]);
        const type = `multipart/${pick(MULTIPARTS)}; boundary="${boundary}"`;
        return head(type) + gap() + parts(boundary, depth);
      }
      if (depth > 0 && chance(0.25)) {
        return head("message/rfc822") + gap() + whole(depth - 1);
      }
      return head(pick(TYPES)) + gap() + (chance(0.6) ? base64() : words(8));
    };
    const whole = (depth: number): string =>
      [pick(FROM), "To: a@example.com", "Subject: s", "Message-ID: <m@x>"]
        .filter(() => chance(0.9))
        .map((h) => h + end())
        .join("") + part(depth);
    const mail = whole(4);
    return encoder.encode(
      chance(0.1) ? mail.slice(0, below(mail.length)) : mail,
    );
  }

  const shown = async (p: ParsedInbound, files: Blob[] = []) => {
    const attachments = await Promise.all(
      p.attachments.map(async ({ stored, content, ...a }) => {
        const own = stored && files[Number(stored.storageId)];
        const bytes = own ? await own.arrayBuffer() : content;
        return { ...a, bytes: latin1.decode(bytes) };
      }),
    );
    const { malformedHeaders: _, ...read } = p;
    return JSON.stringify({ ...read, attachments });
  };

  test.each([0, 1, 2, 3])("with pieces of some size (%i)", async (turn) => {
    const sizes = [1, 7, 50, 100_000];
    const different: number[] = [];
    let files = 0;
    let cut = 0;
    for (let seed = turn; seed < 800; seed += 4) {
      const mail = randomMail(seed, turn === 3);
      const keep = createFakeKeep();
      const whole = await parseMime(mail.slice().buffer as ArrayBuffer);
      const large = await parseLargeMime(streamOf(mail, sizes[turn]), keep);
      files += keep.files.length;
      // A mail in the text that a later report makes a file: see below.
      if (large.truncated) {
        cut += 1;
        continue;
      }
      const isSame =
        (await shown(whole)) === (await shown(large, keep.files)) &&
        // Headers with nothing behind them are no large mail.
        (!/\n\r*\n/.test(latin1.decode(mail)) ||
          whole.malformedHeaders === large.malformedHeaders);
      if (!isSame) different.push(seed);
    }
    expect(different).toEqual([]);
    expect(files).toBeGreaterThan(50);
    expect(cut).toBeLessThan(5);
  });

  test("but for what there is no room for, and then it says so", async () => {
    const wrong: number[] = [];
    let cut = 0;
    for (let seed = 1000; seed < 1400; seed++) {
      const mail = randomMail(seed);
      const keep = createFakeKeep({
        maxBodies: (seed * 7) % 300,
        maxFile: (seed * 11) % 60,
      });
      const whole = await parseMime(mail.slice().buffer as ArrayBuffer);
      const large = await parseLargeMime(streamOf(mail), keep);
      const all = JSON.parse(await shown(whole));
      const some = JSON.parse(await shown(large, keep.files));
      const left = all.attachments.map((a: unknown) => JSON.stringify(a));
      const isPartOfIt = some.attachments.every((a: unknown) => {
        const at = left.indexOf(JSON.stringify(a));
        left.splice(0, at + 1);
        return at >= 0;
      });
      const isAllOfIt =
        some.attachments.length === all.attachments.length &&
        some.text === all.text &&
        some.html === all.html;
      if (large.truncated) cut += 1;
      const isMarked = JSON.stringify(some).includes("convex-email::");
      if (!isPartOfIt || isMarked || !(large.truncated || isAllOfIt)) {
        wrong.push(seed);
      }
    }
    expect(wrong).toEqual([]);
    expect(cut).toBeGreaterThan(100);
  });
});

describe("files", () => {
  test("each is stored by itself, with its name, type and place", async () => {
    const mail = await read(
      multipart(
        text("Hello"),
        file("QUJD"),
        file("4pyT", "base64", "b.png"),
        file("=E2=9C=93 x=\r\ny", "quoted-printable", "c.png"),
        file("as it is", "8bit", "d.png"),
      ),
    );
    expect(mail.text).toBe("Hello");
    expect(mail.attachments.map((a) => [a.filename, a.bytes, a.size])).toEqual([
      ["a.png", "ABC", 3],
      ["b.png", "\u00e2\u0153\u201c", 3],
      ["c.png", "\u00e2\u0153\u201c xy", 6],
      ["d.png", "as it is", 8],
    ]);
    expect(mail.keep.files.map((f) => f.type)).toEqual(
      Array(4).fill("image/png"),
    );
    expect(mail.truncated).toBeUndefined();
  });

  test("one that is too large is left out, and the mail says so", async () => {
    const big = `${"QUJD".repeat(19)}\r\n`.repeat(20);
    for (const encoding of ["base64", "8bit", "quoted-printable"]) {
      const mail = await read(
        multipart(text("Hello"), file(big, encoding), file("QUJD")),
        { maxFile: 1000 },
      );
      expect(mail.attachments.map((a) => a.bytes)).toEqual(["ABC"]);
      expect(mail.text).toBe("Hello");
      expect(mail.truncated).toBe(true);
      expect(mail.keep.files).toHaveLength(1);
    }
  });

  test("no more than 100 are stored", async () => {
    const parts = Array.from({ length: 150 }, () => file("QUJD"));
    const mail = await read(multipart(text("Hello"), ...parts));
    expect(mail.keep.files).toHaveLength(100);
    expect(mail.attachments).toHaveLength(150);
  });

  test("a type that lies, or is very long, makes no other file", async () => {
    const type = `text/html; charset=utf-8; name=${"x".repeat(5000)}`;
    const long = `image/${"y".repeat(5000)}`;
    const disposition = "Content-Disposition: attachment; filename=a.exe";
    const mail = await read(
      multipart(
        text("Hello"),
        `${lines(`Content-Type: ${type}`, disposition, "")}<script>`,
        `${lines(`Content-Type: ${long}`, disposition, "")}x`,
      ),
    );
    expect(mail.text).toBe("Hello");
    expect(mail.html).toBeUndefined();
    expect(mail.attachments.map((a) => a.bytes)).toEqual(["<script>", "x"]);
    // Whoever stores them sees to it that Convex takes the type.
    expect(mail.keep.files.map((f) => f.type)).toEqual(["text/html", long]);
  });

  test("what can't be stored fails the mail, and stops the download", async () => {
    const cancel = vi.fn();
    const body = streamOf(multipart(file("QUJD"), text("more")), 20);
    const reader = body.getReader();
    const mail = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { value } = await reader.read();
        if (value) controller.enqueue(value);
      },
      cancel,
    });
    const store = async () => {
      throw new Error("no room");
    };
    await expect(
      parseLargeMime(mail, createFakeKeep({ store })),
    ).rejects.toThrow("no room");
    expect(cancel).toHaveBeenCalled();
  });

  test("one that is said to be impossible to store is left out", async () => {
    const files = createFakeKeep();
    let count = 0;
    const store: Keep["store"] = async (file) =>
      count++ === 1 ? null : await files.store(file);
    const parsed = await parseLargeMime(
      streamOf(multipart(text("Hello"), ...["a", "b", "c"].map(named))),
      { ...files, store },
    );
    expect(parsed.attachments.map((a) => a.filename)).toEqual(["a", "c"]);
    expect(parsed.text).toBe("Hello");
    expect(parsed.truncated).toBe(true);
  });
});

describe("text", () => {
  test("is kept as far as it fits, with the files behind it", async () => {
    const long = "0123456789\r\n".repeat(100);
    const mail = await read(multipart(text(long), file("QUJD")), {
      maxBodies: 100,
    });
    expect(mail.text).toMatch(/^(0123456789\n?){8}$/);
    expect(mail.attachments.map((a) => a.bytes)).toEqual(["ABC"]);
    expect(mail.truncated).toBe(true);
  });

  test("of one line it isn't cut in a character", async () => {
    const line = text("é".repeat(100), "text/plain; charset=utf-8");
    const mail = await read(multipart(line, file("QUJD")), {
      maxBodies: 51,
    });
    expect(mail.text).toBe("é".repeat(25));
    expect(mail.attachments.map((a) => a.bytes)).toEqual(["ABC"]);
    expect(mail.truncated).toBe(true);
  });

  test("of one line it isn't cut to what ends the part", async () => {
    const line = text(`--b${"-x".repeat(50)}`);
    const mail = await read(multipart(line, file("QUJD")), { maxBodies: 3 });
    expect(mail.text ?? "").not.toContain("b");
    expect(mail.attachments.map((a) => a.bytes)).toEqual(["ABC"]);
  });

  test("in a file's place never passes for the file", async () => {
    // A calendar is kept as text is, but is an attachment.
    const calendar = lines(
      "Content-Type: text/calendar; method=REQUEST",
      "Content-Transfer-Encoding: base64",
      "",
    );
    const mail = await read(
      multipart(text("Hello"), calendar + "QUJD\r\n".repeat(50)),
      { maxBodies: 100 },
    );
    expect(mail.attachments).toEqual([]);
    expect(mail.text).toBe("Hello");
    expect(mail.truncated).toBe(true);
  });

  test("an attached mail that lost its text is left out", async () => {
    const inner = lines(...HEAD, "") + "0123456789\r\n".repeat(50);
    const mail = await read(
      multipart(
        text("Hello"),
        lines("Content-Type: message/rfc822", "") + inner,
        // With this in the mail, the one above is a file.
        lines("Content-Type: message/delivery-status", "", "Status: 5.0.0"),
      ),
      { maxBodies: 100 },
    );
    expect(mail.attachments.map((a) => a.contentType)).toEqual([
      "message/delivery-status",
    ]);
    expect(mail.truncated).toBe(true);
  });
});

describe("hostile mail", () => {
  const base64Line = `${"QUJD".repeat(19)}\r\n`;

  test("a file keeps lines that look like a boundary", async () => {
    const content = lines("QUJD", "--bb", "-- b", "--b-", "REVG");
    const whole = multipart(file(content), text("Hello"));
    const same = await parseMime(encoder.encode(whole).buffer as ArrayBuffer);
    const mail = await read(whole);
    expect(mail.attachments.map((a) => a.bytes)).toEqual(
      same.attachments.map((a) => latin1.decode(a.content)),
    );
    expect(mail.text).toBe("Hello");
  });

  test("nobody can write a mark that stands for a file", async () => {
    const mail = await read(
      multipart(
        text("convex-email::00000000-0000-0000-0000-000000000000:0"),
        file("QUJD"),
        file(btoa("convex-email::00000000-0000-0000-0000-000000000000:0")),
      ),
    );
    expect(mail.text).toContain("convex-email::0000");
    expect(mail.attachments.map((a) => a.bytes.slice(0, 14))).toEqual([
      "ABC",
      "convex-email::",
    ]);
  });

  test.each([
    ["in the middle padded", "QQ==\r\nQUI=\r\nQUJD\r\n"],
    ["full of other characters", "Q!U-J.D\r\n\u00e9QUJD\r\n"],
    ["of nothing but line breaks", "\r\n".repeat(500)],
    ["in one long line", "QUJD".repeat(5000)],
    ["a letter to a line", "Q\nU\nJ\nD\n".repeat(100)],
  ])("base64 %s is read as it always is", async (_, content) => {
    const whole = multipart(file(content), text("Hello"));
    const same = await parseMime(encoder.encode(whole).buffer as ArrayBuffer);
    const mail = await read(whole, {}, 777);
    expect(mail.attachments.map((a) => a.bytes)).toEqual(
      same.attachments.map((a) => latin1.decode(a.content)),
    );
    expect(mail.text).toBe("Hello");
  });

  /** Whether the only file is what it is in a mail that is read as a whole. */
  async function isFileTheSame(mail: string, size?: number) {
    const same = await parseMime(encoder.encode(mail).buffer as ArrayBuffer);
    const large = await read(mail, {}, size);
    return (
      large.attachments.length === 1 &&
      large.truncated === undefined &&
      large.attachments[0]?.bytes ===
        latin1.decode(same.attachments[0]?.content)
    );
  }

  test.each([
    ["of escapes", "=41".repeat(150_000)],
    ["of escapes, one byte on", `x${"=41".repeat(150_000)}`],
    ["of words", `${"a b ".repeat(120_000)}z`],
    ["with much space in it", `a${" \t".repeat(200_000)}b`],
    ["with much space at its end", `a${" \t".repeat(200_000)}`],
    ["of equals signs", "=".repeat(400_001)],
    ["with a soft break", `${"ab=4".repeat(100_000)}= \r\nx`],
  ])("a quoted-printable line %s is read as it always is", async (_, line) => {
    const mail = multipart(file(`1\r\n${line}\r\n2`, "quoted-printable"));
    const found = [777, 65_536, 1_000_000].map((n) => isFileTheSame(mail, n));
    expect(await Promise.all(found)).toEqual([true, true, true]);
  });

  test("a quoted-printable line with megabytes of space in it isn't held: the file is left out", async () => {
    const line = `a${" ".repeat(2_200_000)}b`;
    const mail = await read(
      multipart(text("Hello"), file(line, "quoted-printable"), named("next")),
      {},
      65_536,
    );
    expect(mail.attachments.map((a) => a.filename)).toEqual(["next"]);
    expect(mail.text).toBe("Hello");
    expect(mail.truncated).toBe(true);
  });

  test("a file in a mail in others goes to the parser without its lines", async () => {
    let mail = lines(...HEAD);
    for (let i = 0; i < 9; i++) {
      mail += lines(
        `Content-Type: multipart/mixed; boundary=b${i}`,
        "",
        `--b${i}`,
        "Content-Type: message/rfc822",
        "",
        "From: a@example.com",
      );
    }
    mail += file("=\n\n".repeat(20_000), "quoted-printable");
    const calls = vi.spyOn(
      PostalMime.prototype as unknown as { processLine: () => Promise<void> },
      "processLine",
    );
    const keep = createFakeKeep({ maxBodies: 1000 });
    await readLines(mail, keep);
    const [count] = [calls.mock.calls.length, calls.mockRestore()];
    expect(keep.files.map((f) => f.size)).toEqual([20_000]);
    // Ten parsers and some thirty lines of headers, and then once more.
    expect(count).toBeLessThan(1500);
  });

  test("a boundary with megabytes of space behind it ends the mail there", async () => {
    const space = " ".repeat(2_200_000);
    for (const [size, tail] of [
      [65_536, "\r\n"],
      [5_000_000, "\r\n"],
      [65_536, "x\r\n"],
    ] as const) {
      const mail = await read(
        multipart(text("Hello"), named("first")).replace("--b--\r\n", "--b") +
          space +
          tail +
          named("second"),
        {},
        size,
      );
      // What is there is whole, or it isn't there.
      const files = mail.attachments.map((a) => [a.filename, a.bytes]);
      expect([[], [["first", "ABC"]]]).toContainEqual(files);
      expect(mail.text).toBe("Hello");
      expect(mail.truncated).toBe(true);
    }
  });

  test("what is broken off there never passes for the whole of a file", async () => {
    const calendar = `${lines("Content-Type: text/calendar", "")}BEGIN:VCALENDAR`;
    const end = `\r\n--b${" ".repeat(2_200_000)}`;
    const parts = [named("a"), file("QUJD", "8bit"), calendar];
    for (const part of [...parts, lines("X: y", "Content-Type: a/b")]) {
      const mail = await read(
        multipart(text("Hello"), part).replace("\r\n--b--\r\n", end),
        {},
        65_536,
      );
      expect(mail.attachments).toEqual([]);
      expect(mail.text).toBe("Hello");
      expect(mail.truncated).toBe(true);
    }
  });

  test("a part whose headers are too long is no part, and the one before it is whole", async () => {
    const calendar = lines(
      "Content-Type: text/calendar",
      "",
      "BEGIN:VCALENDAR",
    );
    const long = lines(
      "Content-Type: text/calendar",
      `X: ${"x".repeat(2_200_000)}`,
    );
    const mail = await read(
      multipart(text("Hello"), calendar, long + lines("", "Never")),
      {},
      65_536,
    );
    const same = await read(multipart(text("Hello"), calendar));
    expect(same.attachments).toHaveLength(1);
    expect(mail.attachments).toEqual(same.attachments);
    expect(mail.text).toBe("Hello");
    expect(mail.truncated).toBe(true);
    expect(mail.malformedHeaders).toBeUndefined();

    const whole = await read(lines(HEAD[0], long) + calendar, {}, 65_536);
    expect(whole.attachments).toEqual([]);
    expect(whole).toMatchObject({ truncated: true, malformedHeaders: true });
  });

  test.each([
    [
      "whose headers are too long",
      0,
      lines("Content-Type: text/plain", `X: ${"x".repeat(2_200_000)}`, "", ""),
    ],
    ["that is one too many", 9998, "\r\nNever"],
  ])(
    "a text before a part %s has no line break that isn't its own",
    async (_, count, last) => {
      const before = Array(count).fill(lines("Content-Type: a/b", ""));
      const mail = await read(
        multipart(...before, text("Hello"), last),
        {},
        65_536,
      );
      expect(mail.text).toBe("Hello");
      expect(mail.truncated).toBe(true);
    },
  );

  test("a text that ends in megabytes of CR is cut there", async () => {
    const many = "\r".repeat(2_200_000);
    const whole = multipart(text(`Hello${many}`), named("a"));
    const mail = await read(whole, {}, 65_536);
    expect(mail.text).toBe("Hello");
    expect(mail.attachments.map((a) => a.bytes)).toEqual(["ABC"]);
    expect(mail.truncated).toBe(true);
  });

  test("a header with megabytes of CR behind it is no other header", async () => {
    const mail = await read(
      `From: a@example.com\nX: a${"\r".repeat(2_200_000)}\nFrom: b@example.com\nSubject: s\n\nhello\n`,
      {},
      65_536,
    );
    expect(mail.from).toEqual({ address: "a@example.com" });
    expect(mail.headers.map((h) => h.name)).toEqual(["from"]);
    expect(mail).toMatchObject({ truncated: true, malformedHeaders: true });
  });

  test.each(["8bit", "quoted-printable", "base64"])(
    "a file that ends in very many CR has the right bytes or none (%s)",
    async (encoding) => {
      const ends = (count: number) =>
        multipart(file(`QUJD${"\r".repeat(count)}`, encoding));
      expect(await isFileTheSame(ends(400_000), 65_536)).toBe(true);
      const mail = await read(ends(2_200_000), {}, 65_536);
      const isLeftOut = mail.truncated && mail.attachments.length === 0;
      expect(isLeftOut || (await isFileTheSame(ends(2_200_000), 65_536))).toBe(
        true,
      );
    },
  );

  test("a file that never ends is stored as far as it goes", async () => {
    const mail = await read(
      multipart(text("Hello")).replace("--b--\r\n", "--b\r\n") +
        file(base64Line.repeat(50)),
    );
    expect(mail.attachments.map((a) => a.size)).toEqual([57 * 50]);
    expect(mail.text).toBe("Hello");
  });

  test("multiparts deeper than the parser goes: what is above them arrives", async () => {
    let deep = multipart(text("Hello")).replace("--b--\r\n", "--b\r\n");
    for (let i = 0; i < 3000; i++) {
      deep += lines(
        `Content-Type: multipart/mixed; boundary=n${i}`,
        "",
        `--n${i}`,
      );
    }
    const mail = await read(deep);
    expect(mail).toMatchObject({
      subject: "Hello",
      text: "Hello",
      truncated: true,
    });
  });

  test("more parts than the parser takes: the first ones arrive", async () => {
    const mail = await read(
      multipart(text("Hello"), file("QUJD"), ...Array(11_000).fill("\r\nx")),
      {},
      100_000,
    );
    expect(mail.truncated).toBe(true);
    expect(mail.text).toMatch(/^Hello\n/);
    expect(mail.attachments.map((a) => a.bytes)).toEqual(["ABC"]);
  });

  test.each([
    ["many", "X-A: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\r\n"],
    [
      "one of many lines",
      " aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\r\n",
    ],
    ["one in one line", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
  ])("headers past 2 MiB (%s) are cut, and malformed", async (_, piece) => {
    const mail = await read(
      `${lines(...HEAD)}X-B: a${piece.startsWith("X") ? "\r\n" : ""}${piece.repeat(45_000)}`,
      {},
      100_000,
    );
    expect(mail).toMatchObject({
      subject: "Hello",
      from: { address: "bob@example.com" },
      truncated: true,
      malformedHeaders: true,
    });
  });

  test("a mail in a mail in a mail has its files all the same", async () => {
    const inner = multipart(text("Inner"), file("QUJD"));
    const mail = await read(
      lines(...HEAD, "Content-Type: message/rfc822", "") + inner,
    );
    expect(mail.text).toContain("Inner");
    expect(mail.attachments.map((a) => a.bytes)).toEqual(["ABC"]);
    expect(mail.truncated).toBeUndefined();
  });
});

describe("parseMail", () => {
  const mail = multipart(text("Hello"), file("QUJD"));

  test("reads a mail as a whole up to the limit, and as it comes above it", async () => {
    const whole = createFakeKeep({ maxWhole: mail.length });
    const onLarge = vi.fn();
    const small = await parseMail(streamOf(mail, 7), whole, onLarge);
    expect(small).toEqual(
      await parseMime(encoder.encode(mail).buffer as ArrayBuffer),
    );
    expect(whole.files).toEqual([]);
    expect(onLarge).not.toHaveBeenCalled();

    const large = createFakeKeep({ maxWhole: mail.length - 1 });
    const parsed = await parseMail(streamOf(mail, 7), large, onLarge);
    expect(onLarge).toHaveBeenCalledTimes(1);
    expect(large.files).toHaveLength(1);
    expect(parsed.text).toBe("Hello");
    expect(parsed.attachments[0]?.size).toBe(3);
  });

  test.each([1_000_000, 10])(
    "an error of the stream is passed on (%i)",
    async (maxWhole) => {
      const first = [encoder.encode(mail.slice(0, 50))];
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          const next = first.shift();
          if (next) controller.enqueue(next);
          else controller.error(new Error("line is down"));
        },
      });
      await expect(
        parseMail(body, createFakeKeep({ maxWhole })),
      ).rejects.toThrow("line is down");
    },
  );
});
