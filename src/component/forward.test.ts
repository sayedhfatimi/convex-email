/// <reference types="vite/client" />
import { readFileSync } from "node:fs";
import { createFunctionHandle, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import appSchema from "../../test/app/schema.js";
import { resetScript, script } from "../../test/app/script.js";
import receivingAttachment from "../../test/fixtures/resend/receiving-attachment.json";
import receivingEmail from "../../test/fixtures/resend/receiving-email.json";
import { createFakeAdapter } from "../adapters/fake.js";
import {
  resetAdaptersForTesting,
  setAdapterForTesting,
} from "../adapters/registry.js";
import { resendAdapter } from "../adapters/resend/index.js";
import { sesAdapter } from "../adapters/ses/index.js";
import { composeForward, FORWARD_SEPARATOR } from "../shared/forward.js";
import type {
  Capabilities,
  OutboundPayload,
  ProviderName,
  ResendCredentials,
  RuntimeConfig,
  SendResult,
} from "../shared/types.js";
import { register } from "../test.js";
import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import type { MutationCtx } from "./_generated/server.js";
import schema from "./schema.js";
import { enqueueMessage, type ForwardPlan, type SendInput } from "./send.js";

vi.mock("../shared/forward.js", async (orig) => {
  const m = await orig<typeof import("../shared/forward.js")>();
  return { ...m, composeForward: vi.fn(m.composeForward) };
});

const appModules = import.meta.glob("../../test/app/**/*.*s");
const componentModules = import.meta.glob("./**/*.*s");

const RESEND = {
  provider: "resend",
  apiKey: "re_secret_key",
  webhookSecret: "whsec",
};

const toBuffer = (buf: Uint8Array): ArrayBuffer =>
  buf.buffer.slice(
    buf.byteOffset,
    buf.byteOffset + buf.byteLength,
  ) as ArrayBuffer;

const fixture = (name: string): ArrayBuffer =>
  toBuffer(
    readFileSync(new URL(`../../test/fixtures/${name}`, import.meta.url)),
  );

/** A multipart message with one attachment per entry, of exactly `size` bytes. */
const withAttachments = (
  files: { name: string; size: number }[],
  text = "Files.",
) => {
  const parts = files.map(
    (f) =>
      `--BND\r\nContent-Type: application/octet-stream; name="${f.name}"\r\n` +
      `Content-Disposition: attachment; filename="${f.name}"\r\n` +
      "Content-Transfer-Encoding: base64\r\n\r\n" +
      `${Buffer.alloc(f.size, 120).toString("base64")}\r\n`,
  );
  const mime =
    "From: Sender <sender@example.com>\r\n" +
    "To: recipient@example.com\r\n" +
    "Subject: Many files\r\n" +
    "Message-ID: <many-1@example.com>\r\n" +
    "MIME-Version: 1.0\r\n" +
    'Content-Type: multipart/mixed; boundary="BND"\r\n\r\n' +
    `--BND\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${text}\r\n` +
    parts.join("") +
    "--BND--\r\n";
  return toBuffer(new TextEncoder().encode(mime));
};

/** A plain text message with the given extra header lines. */
const raw = (headers: string[]) =>
  toBuffer(
    new TextEncoder().encode(
      "From: Sender <sender@example.com>\r\n" +
        "To: recipient@example.com\r\n" +
        "Message-ID: <raw-1@example.com>\r\n" +
        headers.map((h) => `${h}\r\n`).join("") +
        "MIME-Version: 1.0\r\n" +
        "Content-Type: text/plain; charset=utf-8\r\n\r\n" +
        "Body.\r\n",
    ),
  );

type Db = {
  query: (table: string) => {
    collect: () => Promise<unknown[]>;
    first: () => Promise<unknown>;
  };
  system: {
    query: (table: string) => { collect: () => Promise<unknown[]> };
    get: (id: string) => Promise<unknown>;
  };
  get: (id: string) => Promise<unknown>;
  insert: (table: string, doc: object) => Promise<string>;
  patch: (id: string, v: object) => Promise<void>;
};

async function setup(
  capabilities: Partial<Capabilities> = {},
  sendResults: SendResult[] = [],
  sendVia: ProviderName = "resend",
) {
  vi.useFakeTimers();
  resetScript();
  script.respond = (call) =>
    call.provider === "ses" ? { provider: "ses" } : RESEND;
  const fake = createFakeAdapter({ capabilities, sendResults });
  setAdapterForTesting(sendVia, fake);
  const t = convexTest(appSchema, appModules);
  const email = register(t);
  const handle = await t.run(
    async () =>
      await createFunctionHandle(
        makeFunctionReference<"action">("credentials:get"),
      ),
  );
  const config: RuntimeConfig = {
    providers: [sendVia],
    sendVia,
    credentialsHandle: handle,
    testMode: false,
    testAllowlist: [],
    adapterOptions: {},
    keepRawMime: false,
    unsubscribe: { url: "https://app.example/email/unsubscribe" },
  };
  const drain = () => t.finishAllScheduledFunctions(vi.runAllTimers);
  const inComponent = async <R>(fn: (ctx: { db: Db }) => Promise<R>) =>
    await (
      t as unknown as {
        runInComponent: (path: string, f: typeof fn) => Promise<R>;
      }
    ).runInComponent("email", fn);
  const messages = async () =>
    (await inComponent((ctx) =>
      ctx.db.query("messages").collect(),
    )) as Doc<"messages">[];
  const attachments = async () =>
    (await inComponent((ctx) =>
      ctx.db.query("attachments").collect(),
    )) as Doc<"attachments">[];
  /** Ids of every stored file in the component. */
  const blobs = async () =>
    (
      (await inComponent((ctx) =>
        ctx.db.system.query("_storage").collect(),
      )) as { _id: string }[]
    ).map((b) => b._id);
  const blobExists = async (id: string) =>
    (await inComponent((ctx) => ctx.db.system.get(id))) !== null;
  /** The text of a stored component file. */
  const blobText = async (id: Id<"_storage"> | undefined) => {
    if (id === undefined) throw new Error("no file");
    return await (
      t as unknown as {
        runInComponent: (
          path: string,
          f: (ctx: {
            storage: { get: (id: string) => Promise<Blob | null> };
          }) => Promise<string | undefined>,
        ) => Promise<string | undefined>;
      }
    ).runInComponent(
      "email",
      async (ctx) => await (await ctx.storage.get(id))?.text(),
    );
  };
  const get = async (id: Id<"messages">) => {
    const m = (await inComponent((ctx) => ctx.db.get(id))) as Doc<"messages">;
    if (!m) throw new Error("no such message");
    return m;
  };

  /** Hand in raw MIME, drain, and return the inbound message's id. */
  const receive = async (
    mime: ArrayBuffer = fixture("multipart-attachment.eml"),
  ) => {
    const inboundId = await t.action(email.inbound.receiveRaw, {
      config,
      mime,
      source: "mailbox-router",
    });
    await drain();
    const row = (await inComponent((ctx) =>
      ctx.db.get(inboundId),
    )) as Doc<"inbound">;
    if (!row.messageId) throw new Error("no inbound message");
    return row.messageId as Id<"messages">;
  };

  const forward = async (
    args: Record<string, unknown>,
    cfg: RuntimeConfig = config,
  ) =>
    await t.run(async (ctx) => {
      const r = await ctx.runMutation(email.forward.enqueue, {
        config: cfg,
        forward: {
          from: "Support <support@example.com>",
          to: "ann@x.io",
          ...args,
        },
      } as never);
      return {
        messageId: r.messageId as unknown as Id<"messages">,
        status: r.status,
        deduplicated: r.deduplicated,
      };
    });

  return {
    t,
    email,
    fake,
    config,
    drain,
    inComponent,
    messages,
    attachments,
    blobs,
    blobExists,
    blobText,
    get,
    receive,
    forward,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetAdaptersForTesting();
  resetScript();
});

describe("forward.enqueue", () => {
  test("queues a forward with forwardOf, default subject and Reply-To", async () => {
    const s = await setup();
    const inbound = await s.receive();
    const original = await s.get(inbound);
    const r = await s.forward({ inbound });
    expect(r.status).toBe("queued");
    expect(r.deduplicated).toBe(false);
    const m = await s.get(r.messageId);
    expect(m.direction).toBe("outbound");
    expect(m.forward?.of).toBe(inbound);
    expect(m.forward?.omitted).toEqual([]);
    expect(m.subject).toBe(`Fwd: ${original.subject}`);
    expect(m.subject).toBe("Fwd: With attachment");
    expect(m.replyTo).toEqual(["sender@example.com"]);
    expect(m.headers).toContainEqual({
      name: "Auto-Submitted",
      value: "auto-forwarded",
    });
    expect(m.inReplyTo).toBeUndefined();
    expect(m.references).toEqual([]);
    expect(m.threadId).toBe(m.rfcMessageId);
    expect(m.htmlStorageId).toBeUndefined();
    expect(m.textStorageId).toBeUndefined();
  });

  test("an explicit subject and replyTo win, and a note is stored", async () => {
    const s = await setup();
    const inbound = await s.receive();
    const r = await s.forward({
      inbound,
      subject: "FYI",
      replyTo: "desk@example.com",
      note: { text: "See below", html: "<p>See below</p>" },
    });
    const m = await s.get(r.messageId);
    expect(m.subject).toBe("FYI");
    expect(m.replyTo).toEqual(["desk@example.com"]);
    expect(m.forward?.noteTextStorageId).toBeDefined();
    expect(m.forward?.noteHtmlStorageId).toBeDefined();
  });

  test("copies attachment rows onto the same blobs", async () => {
    const s = await setup();
    const inbound = await s.receive();
    const r = await s.forward({ inbound });
    const all = await s.attachments();
    const original = all.filter((a) => a.messageId === inbound);
    const copies = all.filter((a) => a.messageId === r.messageId);
    expect(original).toHaveLength(1);
    expect(copies).toHaveLength(original.length);
    for (const [i, copy] of copies.entries()) {
      const o = original[i] as Doc<"attachments">;
      expect(copy._id).not.toBe(o._id);
      expect(copy).toMatchObject({
        storageId: o.storageId,
        filename: o.filename,
        contentType: o.contentType,
        size: o.size,
        disposition: o.disposition,
      });
    }
  });

  test("attachments: false attaches none", async () => {
    const s = await setup();
    const inbound = await s.receive();
    const r = await s.forward({ inbound, attachments: false });
    const copies = (await s.attachments()).filter(
      (a) => a.messageId === r.messageId,
    );
    expect(copies).toEqual([]);
    expect((await s.get(r.messageId)).forward?.omitted).toEqual([]);
  });

  test("over the limit, attaches in order and lists the rest", async () => {
    const s = await setup({ maxMessageBytes: 30_000 });
    const inbound = await s.receive(
      withAttachments([
        { name: "a.bin", size: 1000 },
        { name: "b.bin", size: 30_000 },
        { name: "c.bin", size: 25_000 },
      ]),
    );
    const r = await s.forward({ inbound });
    expect(r.status).toBe("queued");
    const copies = (await s.attachments()).filter(
      (a) => a.messageId === r.messageId,
    );
    expect(copies.map((a) => a.filename)).toEqual(["a.bin"]);
    expect((await s.get(r.messageId)).forward?.omitted).toEqual([
      { filename: "b.bin", size: 30_000 },
      { filename: "c.bin", size: 25_000 },
    ]);
  });

  describe("leaves off the file types the sending provider refuses", () => {
    const files = [
      { name: "setup.exe", size: 100 },
      { name: "SETUP2.EXE", size: 100 },
      { name: "invoice.pdf.exe", size: 100 },
      { name: "report.pdf", size: 100 },
    ];
    const refused = [
      { filename: "setup.exe", size: 100, reason: "type" },
      { filename: "SETUP2.EXE", size: 100, reason: "type" },
      { filename: "invoice.pdf.exe", size: 100, reason: "type" },
    ];

    for (const [provider, adapter] of [
      ["ses", sesAdapter],
      ["resend", resendAdapter],
    ] as const) {
      test(`on ${provider}: queued and sent with the PDF, the rest listed`, async () => {
        const s = await setup(
          { refusedExtensions: adapter.capabilities.refusedExtensions },
          [],
          provider,
        );
        const inbound = await s.receive(withAttachments(files));
        const r = await s.forward({ inbound });
        expect(r.status).toBe("queued");
        const copies = (await s.attachments()).filter(
          (a) => a.messageId === r.messageId,
        );
        expect(copies.map((a) => a.filename)).toEqual(["report.pdf"]);
        expect((await s.get(r.messageId)).forward?.omitted).toEqual(refused);

        await s.drain();
        expect((await s.get(r.messageId)).status).toBe("sent");
        const sent = s.fake.sent[0] as OutboundPayload;
        expect(sent.attachments.map((a) => a.filename)).toEqual(["report.pdf"]);
        expect(sent.text).toContain(
          "Not attached (file type refused by the provider):\n" +
            "- setup.exe (100 bytes)\n- SETUP2.EXE (100 bytes)\n- invoice.pdf.exe (100 bytes)",
        );
        expect(sent.text).not.toContain("too large");
      });
    }

    test("a type only SES refuses is attached on Resend", async () => {
      expect(sesAdapter.capabilities.refusedExtensions).toContain(".ade");
      expect(resendAdapter.capabilities.refusedExtensions).not.toContain(
        ".ade",
      );
      const ade = [{ name: "db.ade", size: 100 }];

      const onResend = await setup({
        refusedExtensions: resendAdapter.capabilities.refusedExtensions,
      });
      const r1 = await onResend.forward({
        inbound: await onResend.receive(withAttachments(ade)),
      });
      expect((await onResend.get(r1.messageId)).forward?.omitted).toEqual([]);
      await onResend.drain();
      expect(
        (onResend.fake.sent[0] as OutboundPayload).attachments.map(
          (a) => a.filename,
        ),
      ).toEqual(["db.ade"]);
      resetAdaptersForTesting();

      const onSes = await setup(
        { refusedExtensions: sesAdapter.capabilities.refusedExtensions },
        [],
        "ses",
      );
      const r2 = await onSes.forward({
        inbound: await onSes.receive(withAttachments(ade)),
      });
      expect((await onSes.get(r2.messageId)).forward?.omitted).toEqual([
        { filename: "db.ade", size: 100, reason: "type" },
      ]);
    });

    test("a provider with no refused types attaches every file", async () => {
      const s = await setup({ refusedExtensions: [] });
      const inbound = await s.receive(withAttachments(files));
      const r = await s.forward({ inbound });
      expect((await s.get(r.messageId)).forward?.omitted).toEqual([]);
      await s.drain();
      expect(
        (s.fake.sent[0] as OutboundPayload).attachments.map((a) => a.filename),
      ).toEqual(files.map((f) => f.name));
    });

    test("a refused file that is also too large is listed for its type, and frees no room it never took", async () => {
      const s = await setup({
        maxAttachmentBytes: 5000,
        refusedExtensions: [".exe"],
      });
      const inbound = await s.receive(
        withAttachments([
          { name: "big.exe", size: 6000 },
          { name: "big.bin", size: 6000 },
          { name: "a.bin", size: 1000 },
        ]),
      );
      const r = await s.forward({ inbound });
      expect((await s.get(r.messageId)).forward?.omitted).toEqual([
        { filename: "big.exe", size: 6000, reason: "type" },
        { filename: "big.bin", size: 6000 },
      ]);
      await s.drain();
      const sent = s.fake.sent[0] as OutboundPayload;
      expect(sent.attachments.map((a) => a.filename)).toEqual(["a.bin"]);
      expect(sent.text).toContain(
        "Not attached (too large):\n- big.bin (6000 bytes)\n\n" +
          "Not attached (file type refused by the provider):\n- big.exe (6000 bytes)",
      );
    });

    test("a refused file leaves room for a later file", async () => {
      const s = await setup({
        maxMessageBytes: 30_000,
        refusedExtensions: [".exe"],
      });
      const inbound = await s.receive(
        withAttachments([
          { name: "tool.exe", size: 20_000 },
          { name: "b.bin", size: 20_000 },
        ]),
      );
      const r = await s.forward({ inbound });
      const copies = (await s.attachments()).filter(
        (a) => a.messageId === r.messageId,
      );
      expect(copies.map((a) => a.filename)).toEqual(["b.bin"]);
      expect((await s.get(r.messageId)).forward?.omitted).toEqual([
        { filename: "tool.exe", size: 20_000, reason: "type" },
      ]);
    });
  });

  test("an HTML note counts the text original's escaped copy", async () => {
    // With an HTML part, a text-only original is placed again in a `<pre>`,
    // escaped (up to 6 bytes per byte), so the 3000-byte file no longer fits.
    const s = await setup({ maxMessageBytes: 20_000 });
    const inbound = await s.receive(
      withAttachments([{ name: "a.bin", size: 3000 }], "x".repeat(2000)),
    );
    const plain = await s.forward({ inbound, idempotencyKey: "plain" });
    expect((await s.get(plain.messageId)).forward?.omitted).toEqual([]);
    const withHtml = await s.forward({
      inbound,
      note: { html: "<p>Hi</p>" },
      idempotencyKey: "html",
    });
    expect((await s.get(withHtml.messageId)).forward?.omitted).toEqual([
      { filename: "a.bin", size: 3000 },
    ]);
  });

  test("copied attachment metadata is one line", async () => {
    const s = await setup();
    const inbound = await s.receive();
    await s.inComponent(async (ctx) => {
      const [att] = (await ctx.db
        .query("attachments")
        .collect()) as Doc<"attachments">[];
      await ctx.db.patch((att as Doc<"attachments">)._id, {
        filename: "a\r\nBcc: x@y.z.pdf",
        contentType: "text/plain\r\nX: y",
        contentId: "cid\nx",
      });
    });
    const r = await s.forward({ inbound });
    const [copy] = (await s.attachments()).filter(
      (a) => a.messageId === r.messageId,
    );
    expect(copy?.filename).toBe("a  Bcc: x@y.z.pdf");
    expect(copy?.contentType).toBe("text/plain  X: y");
    expect(copy?.contentId).toBe("cid x");
  });

  test("keeps scanning past a file that does not fit", async () => {
    const s = await setup({ maxAttachmentBytes: 5000 });
    const inbound = await s.receive(
      withAttachments([
        { name: "a.bin", size: 1000 },
        { name: "big.bin", size: 6000 },
        { name: "c.bin", size: 1000 },
      ]),
    );
    const r = await s.forward({ inbound });
    const copies = (await s.attachments()).filter(
      (a) => a.messageId === r.messageId,
    );
    expect(copies.map((a) => a.filename)).toEqual(["a.bin", "c.bin"]);
    expect((await s.get(r.messageId)).forward?.omitted).toEqual([
      { filename: "big.bin", size: 6000 },
    ]);
  });

  test("refuses an outbound message, another tenant, and a purged original", async () => {
    const s = await setup();
    const inbound = await s.receive();
    const outbound = await s.t.run(async (ctx) => {
      const r = await ctx.runMutation(s.email.send.enqueue, {
        config: s.config,
        message: {
          from: "Support <support@example.com>",
          to: "a@x.io",
          subject: "s",
          text: "t",
        },
      });
      return r.messageId;
    });
    await expect(s.forward({ inbound: outbound })).rejects.toThrow(
      "forward: only an inbound message can be forwarded",
    );
    // Another tenant's message, inbound or outbound, reads as a missing one.
    await expect(s.forward({ inbound, tenant: "other" })).rejects.toThrow(
      "forward: no such message",
    );
    await expect(
      s.forward({ inbound: outbound, tenant: "other" }),
    ).rejects.toThrow("forward: no such message");

    // Mark it handled, then let cleanup purge its bodies.
    await s.inComponent(async (ctx) => {
      const m = (await ctx.db.get(inbound)) as Doc<"messages">;
      await ctx.db.patch(m.inboundId as string, { state: "handled" });
    });
    vi.advanceTimersByTime(1000);
    await s.t.run(async (ctx) =>
      ctx.runMutation(s.email.cleanup.run, { olderThanMs: 0 }),
    );
    expect((await s.get(inbound)).bodiesPurgedAt).toEqual(expect.any(Number));
    await expect(s.forward({ inbound })).rejects.toThrow(
      "forward: the original's body was removed by cleanup",
    );
  });

  test("refuses an unknown message", async () => {
    const s = await setup();
    const inbound = await s.receive();
    await s.inComponent(async (ctx) => {
      await (
        ctx.db as unknown as { delete: (id: string) => Promise<void> }
      ).delete(inbound);
    });
    await expect(s.forward({ inbound })).rejects.toThrow(
      "forward: no such message",
    );
  });

  test("the validator takes attachments as a boolean only", async () => {
    const s = await setup();
    const inbound = await s.receive();
    const [att] = await s.attachments();
    await expect(
      s.forward({ inbound, attachments: [att?._id] }),
    ).rejects.toThrow(/attachments/);
  });

  test("refuses an original whose bodies alone are over the limit", async () => {
    const s = await setup({ maxMessageBytes: 1000 });
    const inbound = await s.receive();
    await expect(s.forward({ inbound })).rejects.toThrow(
      /^forward: the original message is too large to forward \(\d+ bytes; resend allows 1000\)$/,
    );
  });

  test("counts the header block escaped in the HTML part", async () => {
    // About 5 KB of Cc names made of characters HTML escaping grows: counted
    // twice (about 14 KB in all) this would fit under 20 000 bytes.
    const cc = Array.from(
      { length: 200 },
      (_, i) => `"<<>>" <u${i}@example.com>`,
    ).join(",\r\n ");
    const s = await setup({ maxMessageBytes: 20_000 });
    const inbound = await s.receive(raw(["Subject: Hi", `Cc: ${cc}`]));
    expect((await s.get(inbound)).cc).toHaveLength(200);
    await expect(
      s.forward({ inbound, note: { html: "<p>FYI</p>" } }),
    ).rejects.toThrow(/too large to forward/);
    // With no HTML part the block appears once, as plain text only.
    expect((await s.forward({ inbound })).status).toBe("queued");
  });

  test("copies keep the content id and inline disposition", async () => {
    const s = await setup();
    const inbound = await s.receive(fixture("inline-group.eml"));
    const r = await s.forward({ inbound });
    const all = await s.attachments();
    const [original] = all.filter((a) => a.messageId === inbound);
    const [copy] = all.filter((a) => a.messageId === r.messageId);
    expect(original?.disposition).toBe("inline");
    expect(original?.contentId).toBeDefined();
    expect(copy?.disposition).toBe("inline");
    expect(copy?.contentId).toBe(original?.contentId);
    expect(copy?.storageId).toBe(original?.storageId);
  });

  test("a folded subject with a tab forwards with a clean default subject", async () => {
    const s = await setup();
    const inbound = await s.receive(
      raw(["Subject: a long\r\n\tfolded subject"]),
    );
    const original = await s.get(inbound);
    expect(original.subject).toContain("\t");
    const r = await s.forward({ inbound });
    expect(r.status).toBe("queued");
    expect((await s.get(r.messageId)).subject).toBe(
      `Fwd: ${original.subject.replaceAll("\t", " ")}`,
    );
    // A caller's own subject is still checked as strictly as send's.
    await expect(s.forward({ inbound, subject: "a\tb" })).rejects.toThrow(
      "subject must not contain control characters",
    );
  });

  test("a default Reply-To keeps only valid addresses, else From, else none", async () => {
    const s = await setup();
    const inbound = await s.receive();
    const patch = (fields: object) =>
      s.inComponent(async (ctx) => {
        await ctx.db.patch(inbound, fields);
      });

    await patch({ replyTo: ["a@b@c.io", '"weird;"@z.io', "ok@x.io"] });
    let r = await s.forward({ inbound });
    expect((await s.get(r.messageId)).replyTo).toEqual(["ok@x.io"]);

    await patch({ replyTo: ["a@b@c.io", '"weird;"@z.io'] });
    r = await s.forward({ inbound });
    expect((await s.get(r.messageId)).replyTo).toEqual(["sender@example.com"]);

    await patch({ from: "x@y@z.io" });
    r = await s.forward({ inbound });
    expect(r.status).toBe("queued");
    expect((await s.get(r.messageId)).replyTo).toEqual([]);

    // A caller's own replyTo is still checked as strictly as send's.
    await expect(s.forward({ inbound, replyTo: "a@b@c.io" })).rejects.toThrow(
      '"a@b@c.io" is not a valid address',
    );
  });

  test("test mode and suppression apply", async () => {
    const s = await setup();
    const inbound = await s.receive();
    const test = await s.forward(
      { inbound },
      { ...s.config, testMode: true, testAllowlist: [] },
    );
    expect(test.status).toBe("test");

    await s.inComponent(async (ctx) => {
      await ctx.db.insert("suppressions", {
        address: "ann@x.io",
        reason: "hard_bounce",
        createdAt: 1,
      });
    });
    const suppressed = await s.forward({ inbound });
    expect(suppressed.status).toBe("suppressed");
    expect((await s.get(suppressed.messageId)).suppressedRecipients).toEqual([
      "ann@x.io",
    ]);
  });

  test("a replay with the same idempotencyKey returns the first forward", async () => {
    const s = await setup();
    const inbound = await s.receive();
    const first = await s.forward({ inbound, idempotencyKey: "k1" });
    const again = await s.forward({ inbound, idempotencyKey: "k1" });
    expect(again).toEqual({
      messageId: first.messageId,
      status: first.status,
      deduplicated: true,
    });
    const outbound = (await s.messages()).filter(
      (m) => m.direction === "outbound",
    );
    expect(outbound).toHaveLength(1);
    const copies = (await s.attachments()).filter(
      (a) => a.messageId === first.messageId,
    );
    expect(copies).toHaveLength(1);
  });

  test("a category needs exactly one recipient", async () => {
    const s = await setup();
    const inbound = await s.receive();
    await expect(
      s.forward({ inbound, to: ["ann@x.io", "bob@x.io"], category: "news" }),
    ).rejects.toThrow(
      "a message with a category needs exactly one recipient across to, cc and bcc",
    );
  });
});

describe("enqueueMessage with a forward plan", () => {
  const config: RuntimeConfig = {
    providers: ["resend"],
    sendVia: "resend",
    credentialsHandle: "handle",
    testMode: false,
    testAllowlist: [],
    adapterOptions: {},
    keepRawMime: false,
  };
  const plan = (of: Id<"messages">): ForwardPlan => ({
    of,
    bodyBytes: 0,
    copies: [],
    omitted: [],
  });
  const run = async (message: Partial<SendInput>) => {
    setAdapterForTesting("resend", createFakeAdapter());
    const t = convexTest(schema, componentModules);
    return await t.run(async (ctx) => {
      const of = await ctx.db.insert("messages", {
        direction: "inbound",
        provider: "raw",
        stream: "transactional",
        from: "sender@example.com",
        to: [],
        cc: [],
        bcc: [],
        replyTo: [],
        subject: "s",
        headers: [],
        rfcMessageId: "<r@x.io>",
        references: [],
        threadId: "<r@x.io>",
        status: "received",
        tags: {},
        suppressedRecipients: [],
        createdAt: 0,
        updatedAt: 0,
      });
      await enqueueMessage(
        ctx as unknown as MutationCtx,
        config,
        { from: "support@example.com", to: "a@x.io", subject: "s", ...message },
        plan(of),
      );
    });
  };

  test("refuses a body: delivery composes it from the original", async () => {
    await expect(run({ text: "t" })).rejects.toThrow(
      "forward: the body is composed from the original",
    );
    await expect(run({ html: "<p>t</p>" })).rejects.toThrow(
      "forward: the body is composed from the original",
    );
  });

  test("refuses attachment ids", async () => {
    await expect(
      run({ attachments: ["x" as unknown as Id<"attachments">] }),
    ).rejects.toThrow("forward: pass attachments as a boolean");
  });
});

/** Two images of the same size, so only their bytes tell them apart. */
const PICTURE = "inline-image-bytes-1";
const OTHER_PICTURE = "inline-image-bytes-2";
const b64 = (s: string) => Buffer.from(s).toString("base64");
const dataSrc = (s: string) => `src="data:image/png;base64,${b64(s)}"`;

/**
 * HTML that holds an inline image as a `data:` URI, as Resend's Receiving API
 * hands over a `cid:` image, plus the inline part itself; and a second
 * `data:` image no part matches. `contentId: null` sends the part without one.
 */
const dataUriMime = ({
  contentId = "<img1@example.com>",
}: {
  contentId?: string | null;
} = {}) =>
  toBuffer(
    new TextEncoder().encode(
      "From: Sender <sender@example.com>\r\n" +
        "To: recipient@example.com\r\n" +
        "Subject: Picture\r\n" +
        "Message-ID: <picture-1@example.com>\r\n" +
        "MIME-Version: 1.0\r\n" +
        'Content-Type: multipart/related; boundary="BND"\r\n\r\n' +
        "--BND\r\nContent-Type: text/html; charset=utf-8\r\n\r\n" +
        `<p>Look:</p><img alt="logo" ${dataSrc(PICTURE)}><img ${dataSrc(OTHER_PICTURE)}>\r\n` +
        '--BND\r\nContent-Type: image/png; name="logo.png"\r\n' +
        (contentId === null ? "" : `Content-ID: ${contentId}\r\n`) +
        'Content-Disposition: inline; filename="logo.png"\r\n' +
        "Content-Transfer-Encoding: base64\r\n\r\n" +
        `${b64(PICTURE)}\r\n` +
        "--BND--\r\n",
    ),
  );

const DAY = 24 * 60 * 60 * 1000;

/** A plain-text message whose body is `lines` lines of 75 characters. */
const bigText = (lines: number) =>
  toBuffer(
    new TextEncoder().encode(
      "From: Sender <sender@example.com>\r\n" +
        "To: recipient@example.com\r\n" +
        "Subject: Big\r\n" +
        "Message-ID: <big-1@example.com>\r\n" +
        "MIME-Version: 1.0\r\n" +
        "Content-Type: text/plain; charset=utf-8\r\n\r\n" +
        Array.from(
          { length: lines },
          (_, i) => `${String(i).padStart(6, "0")} ${"x".repeat(68)}`,
        ).join("\r\n") +
        "\r\n",
    ),
  );

describe("delivery composes a forward's body", () => {
  test("delivers the composed body and the shared attachments", async () => {
    const s = await setup();
    const inbound = await s.receive();
    const r = await s.forward({
      inbound,
      note: { text: "See below", html: "<p>See below</p>" },
    });
    await s.drain();
    expect(s.fake.sent).toHaveLength(1);
    const sent = s.fake.sent[0] as OutboundPayload;
    expect(sent.text?.startsWith("See below\n\n")).toBe(true);
    expect(sent.text).toContain(`${FORWARD_SEPARATOR}\nFrom: `);
    expect(sent.text).toContain("See attached.");
    expect(sent.html?.startsWith("<p>See below</p>")).toBe(true);
    expect(sent.headers).toContainEqual({
      name: "Auto-Submitted",
      value: "auto-forwarded",
    });
    expect(sent.attachments).toHaveLength(1);
    expect(
      new TextDecoder().decode(sent.attachments[0]?.content as ArrayBuffer),
    ).toBe("%PDF-1.4 hello report");
    const m = await s.get(r.messageId);
    expect(m.status).toBe("sent");
    expect(m.textStorageId).toBeDefined();
    expect(m.htmlStorageId).toBeDefined();
    expect(m.forward?.of).toBe(inbound);
    expect(m.forward?.noteTextStorageId).toBeUndefined();
    expect(m.forward?.noteHtmlStorageId).toBeUndefined();
  });

  test("forwards a by-reference body from a mutation", async () => {
    const s = await setup();
    const inbound = await s.receive(bigText(4000));
    expect((await s.get(inbound)).textStorageId).toBeDefined();
    const r = await s.forward({ inbound });
    await s.drain();
    const sent = s.fake.sent[0] as OutboundPayload;
    expect(sent.text?.length).toBeGreaterThan(256 * 1024);
    expect(sent.text?.trimEnd().endsWith(`003999 ${"x".repeat(68)}`)).toBe(
      true,
    );
    expect((await s.get(r.messageId)).status).toBe("sent");
  });

  test("an original with no To (Bcc'd mail) forwards with an empty To line", async () => {
    const s = await setup();
    const inbound = await s.receive(
      toBuffer(
        new TextEncoder().encode(
          "From: Sender <sender@example.com>\r\n" +
            "Subject: Bcc only\r\n" +
            "Message-ID: <bcc-only-1@example.com>\r\n" +
            "MIME-Version: 1.0\r\n" +
            "Content-Type: text/plain; charset=utf-8\r\n\r\n" +
            "Body.\r\n",
        ),
      ),
    );
    const original = await s.get(inbound);
    expect(original.to).toEqual([]);
    expect(original.cc).toEqual([]);
    const r = await s.forward({ inbound });
    await s.drain();
    const sent = s.fake.sent[0] as OutboundPayload;
    expect(sent.to).toEqual(["ann@x.io"]);
    expect(sent.text).toContain("\nSubject: Bcc only\nTo: \n\nBody.");
    expect(sent.text).not.toContain("\nCc:");
    expect((await s.get(r.messageId)).status).toBe("sent");
  });

  test("a data: image that is a copied inline file is sent as cid:", async () => {
    const s = await setup();
    const inbound = await s.receive(dataUriMime());
    const original = await s.get(inbound);
    const storedHtml = await s.blobText(original.htmlStorageId);
    expect(storedHtml).toContain(dataSrc(PICTURE));
    const r = await s.forward({ inbound });
    await s.drain();
    const sent = s.fake.sent[0] as OutboundPayload;
    expect(sent.html).toContain(
      '<img alt="logo" src="cid:img1@example.com" />',
    );
    expect(sent.html).not.toContain(dataSrc(PICTURE));
    // A data: image no copied file matches is left as it is.
    expect(sent.html).toContain(`<img ${dataSrc(OTHER_PICTURE)} />`);
    expect(sent.attachments).toHaveLength(1);
    expect(sent.attachments[0]).toMatchObject({
      contentId: "img1@example.com",
      disposition: "inline",
    });
    expect(
      new TextDecoder().decode(sent.attachments[0]?.content as ArrayBuffer),
    ).toBe(PICTURE);
    // The forward keeps the rewritten body; the original is never changed.
    const m = await s.get(r.messageId);
    expect(await s.blobText(m.htmlStorageId)).toBe(sent.html);
    expect(await s.blobText((await s.get(inbound)).htmlStorageId)).toBe(
      storedHtml,
    );
  });

  test("a Resend inline image (data: in the HTML, an inline part with a content id) is sent as cid:", async () => {
    const s = await setup();
    const api = "https://api.resend.com/emails/receiving/em-pic";
    const cdn = "https://cdn.resend.app/att/pic";
    // The Receiving API's shape for a `cid:` image: the HTML holds it as a
    // `data:` URI, and the attachment is inline with a content id.
    const email = {
      ...receivingEmail,
      id: "em-pic",
      html: `<p>Look:</p><img alt="photo" src="data:image/jpeg;base64,${b64(PICTURE)}">`,
      attachments: [
        {
          id: "att-pic",
          filename: "photo.jpg",
          content_type: "image/jpeg",
          content_disposition: "inline",
          content_id: "170b339f@pm.example",
          size: PICTURE.length,
        },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === api) return new Response(JSON.stringify(email));
        if (url === `${api}/attachments/att-pic`) {
          return new Response(
            JSON.stringify({
              ...receivingAttachment,
              ...email.attachments[0],
              download_url: cdn,
            }),
          );
        }
        if (url === cdn) return new Response(PICTURE);
        throw new Error(`unexpected fetch ${url}`);
      }),
    );
    s.fake.parseWebhook = () => ({
      events: [],
      inbound: [
        {
          providerId: "em-pic",
          recipients: ["support@example.com"],
          location: { kind: "resend", emailId: "em-pic" },
        },
      ],
      ignored: 0,
    });
    s.fake.fetchInbound = (creds, n, keep) =>
      resendAdapter.fetchInbound(
        creds as unknown as ResendCredentials,
        n,
        keep,
      );
    await s.t.action(makeFunctionReference<"action">("webhook:hit"), {
      config: s.config,
      provider: "resend",
      request: { headers: {}, body: "{}" },
    });
    await s.drain();
    const inbound = (await s.messages()).find((m) => m.direction === "inbound")
      ?._id as Id<"messages">;
    const [file] = (await s.attachments()).filter(
      (a) => a.messageId === inbound,
    );
    expect(file).toMatchObject({
      disposition: "inline",
      contentId: "170b339f@pm.example",
    });
    const storedHtml = await s.blobText((await s.get(inbound)).htmlStorageId);
    expect(storedHtml).toContain(`data:image/jpeg;base64,${b64(PICTURE)}`);

    await s.forward({ inbound });
    await s.drain();
    const sent = s.fake.sent[0] as OutboundPayload;
    expect(sent.html).toContain(
      '<img alt="photo" src="cid:170b339f@pm.example" />',
    );
    expect(sent.html).not.toContain("data:image/jpeg");
    expect(sent.attachments).toHaveLength(1);
    expect(sent.attachments[0]).toMatchObject({
      contentId: "170b339f@pm.example",
      disposition: "inline",
    });
    expect(await s.blobText((await s.get(inbound)).htmlStorageId)).toBe(
      storedHtml,
    );
  });

  test("a test-mode forward's composed body has the cid: image too", async () => {
    const s = await setup();
    const inbound = await s.receive(dataUriMime());
    const r = await s.forward(
      { inbound },
      { ...s.config, testMode: true, testAllowlist: [] },
    );
    await s.drain();
    const html = await s.blobText((await s.get(r.messageId)).htmlStorageId);
    expect(html).toContain('src="cid:img1@example.com"');
    expect(html).not.toContain(dataSrc(PICTURE));
  });

  test("with attachments: false, data: images are left as they are", async () => {
    const s = await setup();
    const inbound = await s.receive(dataUriMime());
    await s.forward({ inbound, attachments: false });
    await s.drain();
    const sent = s.fake.sent[0] as OutboundPayload;
    expect(sent.attachments).toEqual([]);
    expect(sent.html).toContain(dataSrc(PICTURE));
    expect(sent.html).toContain(dataSrc(OTHER_PICTURE));
    expect(sent.html).not.toContain("cid:");
  });

  test("an inline file with no content id leaves its data: image as it is", async () => {
    const s = await setup();
    const inbound = await s.receive(dataUriMime({ contentId: null }));
    const [file] = (await s.attachments()).filter(
      (a) => a.messageId === inbound,
    );
    expect(file?.contentId).toBeUndefined();
    await s.forward({ inbound });
    await s.drain();
    const sent = s.fake.sent[0] as OutboundPayload;
    expect(sent.attachments).toHaveLength(1);
    expect(sent.html).toContain(dataSrc(PICTURE));
    expect(sent.html).not.toContain("cid:");
  });

  test("lists omitted files in the sent body", async () => {
    const s = await setup({ maxAttachmentBytes: 5000 });
    const inbound = await s.receive(
      withAttachments([
        { name: "a.bin", size: 1000 },
        { name: "big.bin", size: 6000 },
      ]),
    );
    await s.forward({ inbound });
    await s.drain();
    const sent = s.fake.sent[0] as OutboundPayload;
    expect(sent.text).toContain(
      "Not attached (too large):\n- big.bin (6000 bytes)",
    );
    expect(sent.attachments.map((a) => a.filename)).toEqual(["a.bin"]);
  });

  test("an original purged before delivery fails permanently", async () => {
    const s = await setup();
    const inbound = await s.receive();
    const r = await s.forward({ inbound });
    await s.inComponent(async (ctx) => {
      const m = (await ctx.db.get(inbound)) as Doc<"messages">;
      await ctx.db.patch(m.inboundId as string, { state: "handled" });
    });
    vi.setSystemTime(Date.now() + 1000);
    await s.t.run(async (ctx) =>
      ctx.runMutation(s.email.cleanup.run, { olderThanMs: 0, purge: true }),
    );
    const [copy] = (await s.attachments()).filter(
      (a) => a.messageId === r.messageId,
    );
    await s.drain();
    const m = await s.get(r.messageId);
    expect(m.status).toBe("failed");
    expect(m.error).toBe("the forwarded message's body was removed by cleanup");
    expect(s.fake.sent).toEqual([]);
    expect(await s.blobExists((copy as Doc<"attachments">).storageId)).toBe(
      true,
    );
  });

  test("an original whose bodies were purged (row kept) fails the same way", async () => {
    const s = await setup();
    const inbound = await s.receive();
    const r = await s.forward({ inbound });
    await s.inComponent(async (ctx) => {
      const m = (await ctx.db.get(inbound)) as Doc<"messages">;
      await ctx.db.patch(m.inboundId as string, { state: "handled" });
    });
    vi.setSystemTime(Date.now() + 1000);
    await s.t.run(async (ctx) =>
      ctx.runMutation(s.email.cleanup.run, { olderThanMs: 0 }),
    );
    expect((await s.get(inbound)).bodiesPurgedAt).toEqual(expect.any(Number));
    await s.drain();
    const m = await s.get(r.messageId);
    expect(m.status).toBe("failed");
    expect(m.error).toBe("the forwarded message's body was removed by cleanup");
    expect(s.fake.sent).toEqual([]);
  });

  test("a missing original body blob counts as purged, never a retry", async () => {
    const s = await setup();
    const inbound = await s.receive();
    const r = await s.forward({ inbound });
    const original = await s.get(inbound);
    await s.inComponent(async (ctx) => {
      await (
        ctx as unknown as { storage: { delete: (id: string) => Promise<void> } }
      ).storage.delete(original.textStorageId as string);
    });
    await s.drain();
    const m = await s.get(r.messageId);
    expect(m.status).toBe("failed");
    expect(m.error).toBe("the forwarded message's body was removed by cleanup");
    expect(s.fake.sent).toEqual([]);
  });

  test("a missing note blob is an empty note, not a purge", async () => {
    const s = await setup();
    const inbound = await s.receive();
    const r = await s.forward({ inbound, note: { text: "note text" } });
    const before = await s.get(r.messageId);
    await s.inComponent(async (ctx) => {
      await (
        ctx as unknown as { storage: { delete: (id: string) => Promise<void> } }
      ).storage.delete(before.forward?.noteTextStorageId as string);
    });
    await s.drain();
    expect((await s.get(r.messageId)).status).toBe("sent");
    const sent = s.fake.sent[0] as OutboundPayload;
    expect(sent.text?.startsWith(FORWARD_SEPARATOR)).toBe(true);
  });

  test("a retry after composing reuses the bodies", async () => {
    const s = await setup({}, [{ ok: false, retryable: true, error: "429" }]);
    const inbound = await s.receive();
    const baseline = (await s.blobs()).length;
    vi.mocked(composeForward).mockClear();
    const r = await s.forward({ inbound, note: { text: "hello" } });
    await s.drain();
    expect(s.fake.sent).toHaveLength(2);
    expect(s.fake.sent[1]?.text).toBe(s.fake.sent[0]?.text);
    const m = await s.get(r.messageId);
    expect(m.status).toBe("sent");
    expect(vi.mocked(composeForward)).toHaveBeenCalledTimes(1);
    // Only the composed text is new: the note blob is gone, nothing leaked.
    expect((await s.blobs()).length).toBe(baseline + 1);
    expect(await s.blobExists(m.textStorageId as string)).toBe(true);
  });

  test("a cleaned forward can't be retried", async () => {
    const s = await setup({}, [{ ok: false, retryable: false, error: "no" }]);
    const inbound = await s.receive();
    const r = await s.forward({ inbound, note: { text: "hello" } });
    await s.drain();
    expect((await s.get(r.messageId)).status).toBe("failed");
    expect((await s.get(r.messageId)).textStorageId).toBeDefined();
    vi.setSystemTime(Date.now() + 1000);
    await s.t.run(async (ctx) =>
      ctx.runMutation(s.email.cleanup.run, { olderThanMs: 0 }),
    );
    const purged = await s.get(r.messageId);
    expect(purged.bodiesPurgedAt).toEqual(expect.any(Number));
    await expect(
      s.t.run(async (ctx) =>
        ctx.runMutation(s.email.send.retry, { messageId: r.messageId }),
      ),
    ).rejects.toThrow("retrySend: the message's body was removed by cleanup");
    await s.drain();
    expect(await s.get(r.messageId)).toEqual(purged);
    expect(s.fake.sent).toHaveLength(1);
  });

  // An earlier version could queue such a forward again.
  test("a queued forward that was cleaned is not recomposed onto its row", async () => {
    const s = await setup();
    const inbound = await s.receive();
    const r = await s.forward({ inbound });
    await s.inComponent((ctx) =>
      ctx.db.patch(r.messageId, { bodiesPurgedAt: 1 }),
    );
    const blobsBefore = await s.blobs();
    await s.drain();
    const m = await s.get(r.messageId);
    expect(m.status).toBe("failed");
    expect(m.error).toBe("the forwarded message's body was removed by cleanup");
    expect(m.textStorageId).toBeUndefined();
    expect(await s.blobs()).toEqual(blobsBefore);
    expect(s.fake.sent).toEqual([]);
  });

  test("a failed forward retried in test mode is composed and ends test", async () => {
    const s = await setup({}, [{ ok: false, retryable: false, error: "no" }]);
    const inbound = await s.receive();
    const r = await s.forward({ inbound });
    await s.drain();
    expect((await s.get(r.messageId)).status).toBe("failed");
    // Compose happened on the failed attempt; clear it to model a forward that
    // failed before composing.
    await s.inComponent(async (ctx) => {
      await ctx.db.patch(r.messageId, { textStorageId: undefined });
    });
    // Another forward under test mode stores the test-mode config.
    await s.forward(
      { inbound },
      { ...s.config, testMode: true, testAllowlist: [] },
    );
    const status = await s.t.run(async (ctx) =>
      ctx.runMutation(s.email.send.retry, { messageId: r.messageId }),
    );
    expect(status).toBe("test");
    await s.drain();
    const m = await s.get(r.messageId);
    expect(m.status).toBe("test");
    expect(m.textStorageId).toBeDefined();
    expect(s.fake.sent).toHaveLength(1);
  });

  test("a test-mode forward still gets its composed body", async () => {
    const s = await setup();
    const inbound = await s.receive();
    const r = await s.forward(
      { inbound, note: { text: "hello" } },
      { ...s.config, testMode: true, testAllowlist: [] },
    );
    expect(r.status).toBe("test");
    await s.drain();
    const m = await s.get(r.messageId);
    expect(m.status).toBe("test");
    expect(m.textStorageId).toBeDefined();
    expect(m.forward?.noteTextStorageId).toBeUndefined();
    expect(s.fake.sent).toEqual([]);
  });

  test("cleanup of a never-composed forward deletes its note blobs", async () => {
    const s = await setup();
    const inbound = await s.receive();
    await s.inComponent(async (ctx) => {
      await ctx.db.insert("suppressions", {
        address: "ann@x.io",
        reason: "hard_bounce",
        createdAt: 1,
      });
    });
    const r = await s.forward({
      inbound,
      note: { text: "n", html: "<p>n</p>" },
    });
    expect(r.status).toBe("suppressed");
    await s.drain();
    const m = await s.get(r.messageId);
    const noteIds = [
      m.forward?.noteTextStorageId,
      m.forward?.noteHtmlStorageId,
    ] as string[];
    expect(noteIds.every((id) => id !== undefined)).toBe(true);
    for (const id of noteIds) expect(await s.blobExists(id)).toBe(true);

    vi.setSystemTime(Date.now() + DAY + 1000);
    const out = await s.t.run(async (ctx) =>
      ctx.runMutation(s.email.cleanup.run, { olderThanMs: DAY }),
    );
    expect(out.removed).toBeGreaterThanOrEqual(2);
    for (const id of noteIds) expect(await s.blobExists(id)).toBe(false);
    const after = await s.get(r.messageId);
    expect(after.forward?.noteTextStorageId).toBeUndefined();
    expect(after.forward?.noteHtmlStorageId).toBeUndefined();
    expect(after.forward?.of).toBe(inbound);
    expect(after.bodiesPurgedAt).toEqual(expect.any(Number));
  });
});

describe("cleanup of forward notes", () => {
  const suppressedForward = async () => {
    const s = await setup();
    const inbound = await s.receive();
    await s.inComponent(async (ctx) => {
      await ctx.db.insert("suppressions", {
        address: "ann@x.io",
        reason: "hard_bounce",
        createdAt: 1,
      });
    });
    const r = await s.forward({
      inbound,
      note: { text: "n", html: "<p>n</p>" },
    });
    expect(r.status).toBe("suppressed");
    await s.drain();
    const m = await s.get(r.messageId);
    const noteIds = [
      m.forward?.noteTextStorageId,
      m.forward?.noteHtmlStorageId,
    ] as string[];
    return { s, r, noteIds };
  };

  test("full deletion of a never-composed forward removes its note blobs", async () => {
    const { s, r, noteIds } = await suppressedForward();
    vi.setSystemTime(Date.now() + DAY + 1000);
    await s.t.run(async (ctx) =>
      ctx.runMutation(s.email.cleanup.run, { olderThanMs: DAY, purge: true }),
    );
    for (const id of noteIds) expect(await s.blobExists(id)).toBe(false);
    expect((await s.messages()).some((m) => m._id === r.messageId)).toBe(false);
  });

  test("a note blob that is already missing does not stop cleanup", async () => {
    const { s, r, noteIds } = await suppressedForward();
    await s.inComponent(async (ctx) => {
      await (
        ctx as unknown as { storage: { delete: (id: string) => Promise<void> } }
      ).storage.delete(noteIds[0] as string);
    });
    vi.setSystemTime(Date.now() + DAY + 1000);
    const out = await s.t.run(async (ctx) =>
      ctx.runMutation(s.email.cleanup.run, { olderThanMs: DAY }),
    );
    expect(out.removed).toBeGreaterThanOrEqual(1);
    expect(await s.blobExists(noteIds[1] as string)).toBe(false);
    const after = await s.get(r.messageId);
    expect(after.bodiesPurgedAt).toEqual(expect.any(Number));
    expect(after.forward?.noteTextStorageId).toBeUndefined();
  });
});

describe("setForwardBodies", () => {
  test("the second of two compositions loses and leaves no extra blobs", async () => {
    setAdapterForTesting("resend", createFakeAdapter());
    const t = convexTest(schema, componentModules);
    const { id, noteId, a, b, bHtml } = await t.run(async (ctx) => {
      const store = (text: string) =>
        ctx.storage.store(new Blob([text], { type: "text/plain" }));
      const of = await ctx.db.insert("messages", {
        direction: "inbound",
        provider: "raw",
        stream: "transactional",
        from: "s@example.com",
        to: [],
        cc: [],
        bcc: [],
        replyTo: [],
        subject: "s",
        headers: [],
        rfcMessageId: "<r@x.io>",
        references: [],
        threadId: "<r@x.io>",
        status: "received",
        tags: {},
        suppressedRecipients: [],
        createdAt: 0,
        updatedAt: 0,
      });
      const noteId = await store("note");
      const id = await ctx.db.insert("messages", {
        direction: "outbound",
        provider: "resend",
        stream: "transactional",
        from: "support@example.com",
        to: ["a@x.io"],
        cc: [],
        bcc: [],
        replyTo: [],
        subject: "Fwd: s",
        headers: [],
        rfcMessageId: "<f@x.io>",
        references: [],
        threadId: "<f@x.io>",
        status: "queued",
        tags: {},
        suppressedRecipients: [],
        forward: { of, omitted: [], noteTextStorageId: noteId },
        createdAt: 0,
        updatedAt: 0,
      });
      return {
        id,
        noteId,
        a: await store("a"),
        b: await store("b"),
        bHtml: await store("<b>"),
      };
    });
    const first = await t.mutation(internal.deliver.setForwardBodies, {
      messageId: id,
      textStorageId: a,
    });
    expect(first).toBe(true);
    const second = await t.mutation(internal.deliver.setForwardBodies, {
      messageId: id,
      textStorageId: b,
      htmlStorageId: bHtml,
    });
    expect(second).toBe(false);
    await t.run(async (ctx) => {
      const m = await ctx.db.get(id);
      expect(m?.textStorageId).toBe(a);
      expect(m?.forward?.noteTextStorageId).toBeUndefined();
      expect(await ctx.db.system.get(b)).toBeNull();
      expect(await ctx.db.system.get(bHtml)).toBeNull();
      expect(await ctx.db.system.get(noteId)).toBeNull();
      expect(await ctx.db.system.get(a)).not.toBeNull();
      expect(await ctx.db.system.query("_storage").collect()).toHaveLength(1);
    });
  });
});
