/// <reference types="vite/client" />

import workpool from "@convex-dev/workpool/test";
import type { FunctionArgs } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createFakeAdapter } from "../adapters/fake.js";
import {
  resetAdaptersForTesting,
  setAdapterForTesting,
} from "../adapters/registry.js";
import type { RuntimeConfig } from "../shared/types.js";
import { api } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import schema from "./schema.js";

type SendMessage = FunctionArgs<typeof api.send.enqueue>["message"];

const modules = import.meta.glob("./**/*.*s");

const baseConfig: RuntimeConfig = {
  providers: ["resend"],
  sendVia: "resend",
  credentialsHandle: "handle",
  testMode: false,
  testAllowlist: [],
  adapterOptions: {},
  keepRawMime: false,
};

function setup(adapterScript = {}) {
  setAdapterForTesting("resend", createFakeAdapter(adapterScript));
  const t = convexTest(schema, modules);
  // `enqueue` queues the delivery job on the stream's pool.
  workpool.register(t, "transactional");
  workpool.register(t, "bulk");
  workpool.register(t, "callbacks");
  return t;
}

type T = ReturnType<typeof setup>;
const send = (
  t: T,
  message: Record<string, unknown>,
  config: RuntimeConfig = baseConfig,
) =>
  t.mutation(api.send.enqueue, {
    config,
    message: {
      from: "Example <support@example.com>",
      subject: "s",
      text: "t",
      to: "a@x.io",
      ...message,
    } as SendMessage,
  });
const getMessage = async (
  t: T,
  id: Id<"messages">,
): Promise<Doc<"messages">> => {
  const m = await t.run((ctx) => ctx.db.get(id));
  if (!m) throw new Error("no such message");
  return m;
};

describe("send.enqueue", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    resetAdaptersForTesting();
  });

  test("queues a message with its own Message-ID", async () => {
    const t = setup();
    const r = await send(t, {});
    expect(r.status).toBe("queued");
    expect(r.deduplicated).toBe(false);
    const m = await getMessage(t, r.messageId);
    expect(m.rfcMessageId).toMatch(/^<[0-9a-f]{32}@example\.com>$/);
    expect(m.threadId).toBe(m.rfcMessageId);
    expect(m.direction).toBe("outbound");
    expect(m.to).toEqual(["a@x.io"]);
    expect(m.textStorageId).toBeDefined();
    expect(m.htmlStorageId).toBeUndefined();
  });

  test("queued message records the sendVia provider", async () => {
    const t = setup();
    setAdapterForTesting("ses", createFakeAdapter());
    const r = await send(
      t,
      {},
      { ...baseConfig, providers: ["resend", "ses"], sendVia: "ses" },
    );
    expect((await getMessage(t, r.messageId)).provider).toBe("ses");
  });

  test("messageIdDomain overrides the From domain", async () => {
    const t = setup();
    const r = await send(
      t,
      {},
      { ...baseConfig, messageIdDomain: "mail.example.com" },
    );
    expect((await getMessage(t, r.messageId)).rfcMessageId).toMatch(
      /@mail\.example\.com>$/,
    );
  });

  test("stores the config once and only rewrites it when it changes", async () => {
    const t = setup();
    await send(t, {});
    const first = await t.run((ctx) => ctx.db.query("config").collect());
    await send(t, {});
    const second = await t.run((ctx) => ctx.db.query("config").collect());
    expect(second).toHaveLength(1);
    expect(second[0]?._id).toBe(first[0]?._id);
    await send(t, {}, { ...baseConfig, testMode: true });
    const third = await t.run((ctx) => ctx.db.query("config").collect());
    expect(third).toHaveLength(1);
    expect(third[0]?.testMode).toBe(true);
  });

  test("suppression matches normalised address", async () => {
    const t = setup();
    await t.run((ctx) =>
      ctx.db.insert("suppressions", {
        address: "foo@example.com",
        reason: "hard_bounce",
        createdAt: 1,
      }),
    );
    const r = await send(t, { to: " Foo@Example.COM " });
    expect(r.status).toBe("suppressed");
    const m = await getMessage(t, r.messageId);
    expect(m.to).toEqual([]);
    expect(m.suppressedRecipients).toEqual(["foo@example.com"]);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
  });

  test("suppression is per tenant", async () => {
    const t = setup();
    await t.run((ctx) =>
      ctx.db.insert("suppressions", {
        tenant: "t1",
        address: "a@x.io",
        reason: "manual",
        createdAt: 1,
      }),
    );
    expect((await send(t, { tenant: "t2" })).status).toBe("queued");
    expect((await send(t, { tenant: "t1" })).status).toBe("suppressed");
    expect(
      (await send(t, {}, { ...baseConfig, defaultTenant: "t1" })).status,
    ).toBe("suppressed");
  });

  test("partial suppression sends to the rest", async () => {
    const t = setup();
    await t.run((ctx) =>
      ctx.db.insert("suppressions", {
        address: "suppressed@x.io",
        reason: "complaint",
        createdAt: 1,
      }),
    );
    const r = await send(t, { to: ["a@x.io", "suppressed@x.io"] });
    expect(r.status).toBe("queued");
    const m = await getMessage(t, r.messageId);
    expect(m.to).toEqual(["a@x.io"]);
    expect(m.suppressedRecipients).toEqual(["suppressed@x.io"]);
  });

  test("every To suppressed makes the whole message suppressed", async () => {
    const t = setup();
    await t.run((ctx) =>
      ctx.db.insert("suppressions", {
        address: "a@x.io",
        reason: "hard_bounce",
        createdAt: 1,
      }),
    );
    const r = await send(t, { to: "a@x.io", cc: "c@x.io", bcc: "b@x.io" });
    expect(r.status).toBe("suppressed");
    const m = await getMessage(t, r.messageId);
    expect(m.to).toEqual([]);
    expect(m.suppressedRecipients).toEqual(["a@x.io"]);
    // A message that never had a To is still sent to its Bcc.
    expect((await send(t, { to: [], bcc: "b@x.io" })).status).toBe("queued");
  });

  test("unsubscribed category is not sent", async () => {
    const t = setup();
    await t.run((ctx) =>
      ctx.db.insert("unsubscribes", {
        address: "a@x.io",
        category: "digest",
        createdAt: 1,
      }),
    );
    const config = {
      ...baseConfig,
      unsubscribe: { url: "https://app.io/unsub" },
    };
    expect((await send(t, { category: "digest" }, config)).status).toBe(
      "suppressed",
    );
    expect((await send(t, {}, config)).status).toBe("queued");
    expect((await send(t, { category: "other" }, config)).status).toBe(
      "queued",
    );
  });

  test("a category with unsubscribe config marks the List-Unsubscribe intent", async () => {
    const t = setup();
    const config = {
      ...baseConfig,
      unsubscribe: { url: "https://app.io/unsub" },
    };
    const withCat = await send(t, { category: "digest" }, config);
    expect((await getMessage(t, withCat.messageId)).unsubscribeHeader).toBe(
      true,
    );
    const noCat = await send(t, {}, config);
    expect(
      (await getMessage(t, noCat.messageId)).unsubscribeHeader,
    ).toBeUndefined();
    const noCfg = await send(t, { category: "digest" });
    expect(
      (await getMessage(t, noCfg.messageId)).unsubscribeHeader,
    ).toBeUndefined();
  });

  test("bulk with a category and no unsubscribe config throws", async () => {
    const t = setup();
    await expect(send(t, { stream: "bulk", category: "news" })).rejects.toThrow(
      /unsubscribe/,
    );
    expect((await send(t, { stream: "bulk" })).status).toBe("queued");
  });

  test("reply builds References", async () => {
    const t = setup();
    const parentId = await t.run((ctx) =>
      ctx.db.insert("messages", {
        direction: "outbound",
        provider: "resend",
        stream: "transactional",
        from: "support@example.com",
        to: ["a@x.io"],
        cc: [],
        bcc: [],
        replyTo: [],
        subject: "p",
        headers: [],
        rfcMessageId: "<b@x>",
        references: ["<a@x>"],
        threadId: "<a@x>",
        status: "sent",
        tags: {},
        suppressedRecipients: [],
        createdAt: 1,
        updatedAt: 1,
      }),
    );
    const r = await send(t, { inReplyTo: parentId });
    const m = await getMessage(t, r.messageId);
    expect(m.inReplyTo).toBe("<b@x>");
    expect(m.references).toEqual(["<a@x>", "<b@x>"]);
    expect(m.threadId).toBe("<a@x>");
  });

  test("a string inReplyTo that matches a stored message threads onto it", async () => {
    const t = setup();
    const first = await send(t, {});
    const firstMsg = await getMessage(t, first.messageId);
    const r = await send(t, { inReplyTo: firstMsg.rfcMessageId });
    const m = await getMessage(t, r.messageId);
    expect(m.threadId).toBe(firstMsg.threadId);
    expect(m.references).toEqual([firstMsg.rfcMessageId]);
  });

  test("an unknown string inReplyTo is used as-is", async () => {
    const t = setup();
    const r = await send(t, { inReplyTo: "<ext@elsewhere>" });
    const m = await getMessage(t, r.messageId);
    expect(m.inReplyTo).toBe("<ext@elsewhere>");
    expect(m.references).toEqual(["<ext@elsewhere>"]);
    expect(m.threadId).toBe("<ext@elsewhere>");
  });

  test("idempotency key returns the first message", async () => {
    const t = setup();
    const a = await send(t, { idempotencyKey: "k1" });
    const b = await send(t, { idempotencyKey: "k1" });
    expect(b.messageId).toBe(a.messageId);
    expect(a.deduplicated).toBe(false);
    expect(b.deduplicated).toBe(true);
    expect(
      await t.run((ctx) => ctx.db.query("messages").collect()),
    ).toHaveLength(1);
    // another tenant's key is independent
    const c = await send(t, { idempotencyKey: "k1", tenant: "other" });
    expect(c.messageId).not.toBe(a.messageId);
  });

  test("an id that no header may have decides the thread, and is in no header", async () => {
    const t = setup();
    for (const inReplyTo of ["<\u00e9@gone.x>", "<a\x01b@gone.x>"]) {
      const r = await send(t, { inReplyTo });
      const m = await getMessage(t, r.messageId);
      expect(m.threadId).toBe(inReplyTo);
      expect(m.inReplyTo).toBeUndefined();
      expect(m.references).toEqual([]);
    }
  });

  test("an idempotent replay with inReplyTo returns the first message, even after the parent is gone", async () => {
    const t = setup();
    const parent = await send(t, {});
    const call = { idempotencyKey: "k", inReplyTo: parent.messageId };
    const first = await send(t, call);
    await t.run((ctx) => ctx.db.delete(parent.messageId as never));
    const replay = await send(t, call);
    expect(replay.messageId).toBe(first.messageId);
    expect(replay.deduplicated).toBe(true);
    // one parent deleted, one reply: the replay wrote nothing and did not throw "inReplyTo: no such message"
    expect(
      await t.run((ctx) => ctx.db.query("messages").collect()),
    ).toHaveLength(1);
  });

  test("test mode marks test unless all recipients allowlisted", async () => {
    const t = setup();
    const config = {
      ...baseConfig,
      testMode: true,
      testAllowlist: ["dev@x.io"],
    };
    expect((await send(t, { to: "dev@x.io" }, config)).status).toBe("queued");
    expect((await send(t, { to: "DEV@x.io" }, config)).status).toBe("queued");
    expect(
      (await send(t, { to: ["dev@x.io", "other@x.io"] }, config)).status,
    ).toBe("test");
    expect((await send(t, { to: "other@x.io" }, config)).status).toBe("test");
    expect(
      (await send(t, { to: "other@x.io" }, { ...config, testMode: false }))
        .status,
    ).toBe("queued");
  });

  test("capability mismatch throws", async () => {
    const t = setup({ capabilities: { maxAttachmentBytes: 10 } });
    const small = await t.mutation(api.attachments.store, {
      bytes: new ArrayBuffer(10),
      filename: "s.bin",
      contentType: "application/octet-stream",
    });
    const big = await t.mutation(api.attachments.store, {
      bytes: new ArrayBuffer(11),
      filename: "b.bin",
      contentType: "application/octet-stream",
    });
    await expect(send(t, { attachments: [big] })).rejects.toThrow(/attachment/);
    expect((await send(t, { attachments: [small] })).status).toBe("queued");
  });

  test("attachments link to one message only", async () => {
    const t = setup();
    const id = await t.mutation(api.attachments.store, {
      bytes: new ArrayBuffer(3),
      filename: "a.bin",
      contentType: "application/octet-stream",
    });
    const r = await send(t, { attachments: [id] });
    const att = await t.run((ctx) => ctx.db.get(id));
    expect(att?.messageId).toBe(r.messageId);
    expect(att?.disposition).toBe("attachment");
    await expect(send(t, { attachments: [id] })).rejects.toThrow(/already/);
  });

  test("rejects bad tag keys and reserved headers", async () => {
    const t = setup();
    await expect(send(t, { tags: { "bad key": "v" } })).rejects.toThrow(/tag/);
    await expect(send(t, { tags: { "1abc": "v" } })).rejects.toThrow(/tag/);
    await expect(send(t, { tags: { cx_message: "v" } })).rejects.toThrow(
      /reserved/,
    );
    expect(
      (await send(t, { tags: { order_id: "42", "x-y": "1" } })).status,
    ).toBe("queued");
    for (const name of [
      "message-id",
      "In-Reply-To",
      "REFERENCES",
      "List-Unsubscribe",
      "list-unsubscribe-post",
    ]) {
      await expect(
        send(t, { headers: [{ name, value: "x" }] }),
      ).rejects.toThrow(/header/);
    }
    expect(
      (await send(t, { headers: [{ name: "X-Custom", value: "1" }] })).status,
    ).toBe("queued");
  });

  test("rejects a send with no body, or a sendVia not in providers", async () => {
    const t = setup();
    await expect(send(t, { text: undefined })).rejects.toThrow(/html or text/);
    await expect(
      send(t, {}, { ...baseConfig, sendVia: "ses" }),
    ).rejects.toThrow(/providers/);
  });

  test("a send with no usable recipient throws, not suppressed", async () => {
    const t = setup();
    for (const to of [[], "", " , "]) {
      await expect(send(t, { to })).rejects.toThrow(/recipient/);
    }
    await expect(send(t, { to: "nobody" })).rejects.toThrow(/valid address/);
    await expect(send(t, { from: "nobody" })).rejects.toThrow(/from/);
    await expect(send(t, { cc: "nobody" })).rejects.toThrow(/valid address/);
    expect(
      await t.run((ctx) => ctx.db.query("messages").collect()),
    ).toHaveLength(0);
  });

  test("rejects malformed or injected addresses", async () => {
    const t = setup();
    const bad = [
      "a@x.io\r\nBcc: evil@y.io",
      "a@x.io\nBcc: evil@y.io",
      "a\u0000@x.io",
      "a\u007f@x.io",
      "a b@x.io",
      "@",
      "a@",
      "@x.io",
      "a@b@x.io",
      "a<b@x.io",
      "a>b@x.io",
      'a"b,c"@x.io',
    ];
    for (const addr of bad) {
      for (const field of ["to", "cc", "bcc", "replyTo"]) {
        const m = field === "to" ? { to: addr } : { [field]: addr };
        await expect(
          send(t, m),
          `${field}: ${JSON.stringify(addr)}`,
        ).rejects.toThrow(/valid address/);
      }
      await expect(
        send(t, { from: addr }),
        `from: ${JSON.stringify(addr)}`,
      ).rejects.toThrow(/valid address|control characters/);
    }
    expect(
      await t.run((ctx) => ctx.db.query("messages").collect()),
    ).toHaveLength(0);
    expect(
      await t.run((ctx) => ctx.db.system.query("_storage").collect()),
    ).toHaveLength(0);
  });

  test("an address containing a quote or semicolon is rejected", async () => {
    const t = setup();
    for (const addr of ['a"b@x.io', "a;b@x.io"]) {
      for (const field of ["to", "cc", "bcc", "replyTo"]) {
        const m = field === "to" ? { to: addr } : { [field]: addr };
        await expect(
          send(t, m),
          `${field}: ${JSON.stringify(addr)}`,
        ).rejects.toThrow(/valid address/);
      }
      await expect(
        send(t, { from: addr }),
        `from: ${JSON.stringify(addr)}`,
      ).rejects.toThrow(/valid address/);
    }
    expect(
      await t.run((ctx) => ctx.db.query("messages").collect()),
    ).toHaveLength(0);
    expect(
      await t.run((ctx) => ctx.db.system.query("_storage").collect()),
    ).toHaveLength(0);
    // A quoted display name is still fine: only the bare address is checked.
    expect((await send(t, { to: '"Smith, J" <j@x.io>' })).status).toBe(
      "queued",
    );
  });

  test("rejects header injection and invalid header names", async () => {
    const t = setup();
    await expect(send(t, { subject: "a\r\nBcc: x@y.io" })).rejects.toThrow(
      /subject/,
    );
    await expect(send(t, { from: "a@x.io\nBcc: x@y.io" })).rejects.toThrow(
      /from/,
    );
    await expect(
      send(t, { headers: [{ name: "X-A", value: "v\r\nBcc: z@y.io" }] }),
    ).rejects.toThrow(/control/);
    await expect(
      send(t, { headers: [{ name: "X A", value: "v" }] }),
    ).rejects.toThrow(/field name/);
    await expect(
      send(t, { headers: [{ name: "X:A", value: "v" }] }),
    ).rejects.toThrow(/field name/);
    await expect(send(t, { tags: { k: "a\nb" } })).rejects.toThrow(/value/);
    await expect(send(t, { tags: { k: "has space" } })).rejects.toThrow(
      /value/,
    );
    await expect(send(t, { tags: { k: "" } })).rejects.toThrow(/value/);
    await expect(send(t, { inReplyTo: "<a@b>\r\nBcc: x" })).rejects.toThrow(
      /inReplyTo/,
    );
    await expect(send(t, { inReplyTo: "not an id" })).rejects.toThrow(
      /inReplyTo/,
    );
    // a tab is fine in a header value
    expect(
      (await send(t, { headers: [{ name: "X-A", value: "a\tb" }] })).status,
    ).toBe("queued");
    expect(
      await t.run((ctx) => ctx.db.query("messages").collect()),
    ).toHaveLength(1);
  });

  test("rejects the same header name twice, whatever its case", async () => {
    const t = setup();
    await expect(
      send(t, {
        headers: [
          { name: "X-Ticket", value: "1" },
          { name: "x-ticket", value: "2" },
        ],
      }),
    ).rejects.toThrow(/header "x-ticket" is given more than once/);
    expect(
      await t.run((ctx) => ctx.db.query("messages").collect()),
    ).toHaveLength(0);
  });

  test("reserved headers include addressing, Date and Content-*", async () => {
    const t = setup();
    for (const name of [
      "From",
      "To",
      "cc",
      "BCC",
      "Sender",
      "Reply-To",
      "Subject",
      "Date",
      "Return-Path",
      "MIME-Version",
      "Content-Type",
      "content-transfer-encoding",
    ]) {
      await expect(
        send(t, { headers: [{ name, value: "x" }] }),
      ).rejects.toThrow(/set by the component/);
    }
  });

  test("size caps throw naming the limit, before any blob is stored", async () => {
    const t = setup();
    const long = "x".repeat(999);
    await expect(send(t, { subject: long })).rejects.toThrow(/998/);
    await expect(
      send(t, { headers: [{ name: "X-A", value: long }] }),
    ).rejects.toThrow(/998/);
    const manyHeaders = Array.from({ length: 51 }, (_, i) => ({
      name: `X-${i}`,
      value: "1",
    }));
    await expect(send(t, { headers: manyHeaders })).rejects.toThrow(
      /50 headers/,
    );
    const manyTags = Object.fromEntries(
      Array.from({ length: 51 }, (_, i) => [`k${i}`, "v"]),
    );
    await expect(send(t, { tags: manyTags })).rejects.toThrow(/50 tags/);
    await expect(send(t, { tags: { k: "x".repeat(257) } })).rejects.toThrow(
      /256/,
    );
    const many = Array.from({ length: 101 }, (_, i) => `u${i}@x.io`);
    await expect(send(t, { to: many })).rejects.toThrow(/100 recipients/);
    expect(
      await t.run((ctx) => ctx.db.query("messages").collect()),
    ).toHaveLength(0);
    expect(
      await t.run((ctx) => ctx.db.system.query("_storage").collect()),
    ).toHaveLength(0);
  });

  test("attachments are tenant-scoped", async () => {
    const t = setup();
    const mk = (tenant?: string) =>
      t.mutation(api.attachments.store, {
        bytes: new ArrayBuffer(3),
        filename: "a.bin",
        contentType: "application/octet-stream",
        tenant,
      });
    const forA = await mk("A");
    await expect(send(t, { tenant: "B", attachments: [forA] })).rejects.toThrow(
      "attachment: no such attachment",
    );
    await expect(send(t, { attachments: [forA] })).rejects.toThrow(
      "attachment: no such attachment",
    );
    const untenanted = await mk();
    await expect(
      send(t, { tenant: "A", attachments: [untenanted] }),
    ).rejects.toThrow("attachment: no such attachment");
    expect((await send(t, { tenant: "A", attachments: [forA] })).status).toBe(
      "queued",
    );
    const viaDefault = await mk("D");
    expect(
      (
        await send(
          t,
          { attachments: [viaDefault] },
          { ...baseConfig, defaultTenant: "D" },
        )
      ).status,
    ).toBe("queued");
    expect(
      await t.run((ctx) => ctx.db.system.query("_storage").collect()),
    ).toHaveLength(5);
  });

  test("a missing or cross-tenant parent id throws", async () => {
    const t = setup();
    const parent = await send(t, { tenant: "A" });
    await expect(
      send(t, { tenant: "B", inReplyTo: parent.messageId }),
    ).rejects.toThrow("inReplyTo: no such message");
    await expect(send(t, { inReplyTo: parent.messageId })).rejects.toThrow(
      "inReplyTo: no such message",
    );
    const gone = await t.run(async (ctx) => {
      const id = await ctx.db.insert("messages", {
        direction: "outbound",
        provider: "resend",
        stream: "transactional",
        from: "a@x.io",
        to: [],
        cc: [],
        bcc: [],
        replyTo: [],
        subject: "",
        headers: [],
        rfcMessageId: "<g@x>",
        references: [],
        threadId: "<g@x>",
        status: "sent",
        tags: {},
        suppressedRecipients: [],
        createdAt: 1,
        updatedAt: 1,
      });
      await ctx.db.delete(id);
      return id;
    });
    await expect(send(t, { inReplyTo: gone })).rejects.toThrow(
      "inReplyTo: no such message",
    );
  });

  test("an idempotent replay carrying attachments returns the first message", async () => {
    const t = setup();
    const id = await t.mutation(api.attachments.store, {
      bytes: new ArrayBuffer(3),
      filename: "a.bin",
      contentType: "application/octet-stream",
    });
    const a = await send(t, { idempotencyKey: "k", attachments: [id] });
    const b = await send(t, { idempotencyKey: "k", attachments: [id] });
    expect(b).toMatchObject({ messageId: a.messageId, deduplicated: true });
  });

  test("runtime config carries no credentials", () => {
    const bad: RuntimeConfig = {
      ...baseConfig,
      // @ts-expect-error credentials are not part of the runtime config
      apiKey: "secret",
    };
    expect(bad).toBeDefined();
  });

  test("a category send to several recipients throws", async () => {
    const t = setup();
    const cfg = {
      ...baseConfig,
      unsubscribe: { url: "https://app.example/u" },
    };
    await expect(
      send(t, { category: "news", to: ["a@x.io", "b@x.io"] }, cfg),
    ).rejects.toThrow(/exactly one recipient/);
    await expect(
      send(t, { category: "news", to: "a@x.io", bcc: "b@x.io" }, cfg),
    ).rejects.toThrow(/exactly one recipient/);
    expect((await send(t, { category: "news" }, cfg)).status).toBe("queued");
  });
});
