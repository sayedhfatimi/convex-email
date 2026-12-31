/// <reference types="vite/client" />
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import workpool from "@convex-dev/workpool/test";
import { createFunctionHandle, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import appSchema from "../../test/app/schema.js";
import { resetScript, script } from "../../test/app/script.js";
import { createFakeAdapter } from "../adapters/fake.js";
import {
  resetAdaptersForTesting,
  setAdapterForTesting,
} from "../adapters/registry.js";
import type {
  InboundNotification,
  ParsedInbound,
  RuntimeConfig,
} from "../shared/types.js";
import { register } from "../test.js";
import { api, internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import schema from "./schema.js";

const appModules = import.meta.glob("../../test/app/**/*.*s");
const componentModules = import.meta.glob("./**/*.*s");

const RESEND = {
  provider: "resend",
  apiKey: "re_secret_key",
  webhookSecret: "whsec_secret",
};

const fixture = (name: string): ArrayBuffer => {
  const buf = readFileSync(
    new URL(`../../test/fixtures/${name}`, import.meta.url),
  );
  return buf.buffer.slice(
    buf.byteOffset,
    buf.byteOffset + buf.byteLength,
  ) as ArrayBuffer;
};

const note = (providerId = "in1"): InboundNotification => ({
  providerId,
  recipients: ["support@example.com"],
  location: { kind: "resend", emailId: `em-${providerId}` },
});

/** A message with HTML, text and one attachment: three stored files. */
const mail = (over: Partial<ParsedInbound> = {}): ParsedInbound => ({
  messageId: "<m1@example.com>",
  references: [],
  from: { address: "bob@example.com", name: "Bob" },
  to: [{ address: "support@example.com" }],
  cc: [],
  replyTo: [],
  subject: "Hello",
  text: "hi",
  html: "<p>hi</p>",
  headers: [],
  attachments: [
    {
      filename: "a.txt",
      contentType: "text/plain",
      size: 5,
      disposition: "attachment",
      content: new TextEncoder().encode("hello").buffer as ArrayBuffer,
    },
  ],
  ...over,
});

type Db = {
  query: (table: string) => { collect: () => Promise<unknown[]> };
  get: (id: string) => Promise<unknown>;
  insert: (table: string, doc: object) => Promise<string>;
  patch: (id: string, doc: object) => Promise<void>;
  delete: (id: string) => Promise<void>;
  system: {
    query: (table: "_storage") => { collect: () => Promise<unknown[]> };
    get: (id: string) => Promise<unknown>;
  };
};

async function setup(
  opts: { onInbound?: string; defaultTenant?: string } = {},
) {
  vi.useFakeTimers();
  resetScript();
  script.respond = () => RESEND;
  let parsed: InboundNotification[] = [];
  let inbound: ParsedInbound = mail();
  const fake = createFakeAdapter();
  fake.parseWebhook = () => ({ events: [], inbound: parsed, ignored: 0 });
  const fetches: InboundNotification[] = [];
  fake.fetchInbound = async (_creds, n) => {
    fetches.push(n);
    return inbound;
  };
  setAdapterForTesting("resend", fake);

  const t = convexTest(appSchema, appModules);
  const email = register(t);
  const handle = await t.run(
    async () =>
      await createFunctionHandle(
        makeFunctionReference<"action">("credentials:get"),
      ),
  );
  const onInboundHandle = await t.run(
    async () =>
      await createFunctionHandle(
        makeFunctionReference<"mutation">(opts.onInbound ?? "recorder:inbound"),
      ),
  );
  const config: RuntimeConfig = {
    providers: ["resend"],
    sendVia: "resend",
    credentialsHandle: handle,
    onInboundHandle,
    defaultTenant: opts.defaultTenant,
    testMode: false,
    testAllowlist: [],
    adapterOptions: {},
    keepRawMime: false,
  };
  const inComponent = async <R>(fn: (ctx: { db: Db; storage: unknown }) => R) =>
    await (
      t as unknown as {
        runInComponent: (path: string, f: typeof fn) => Promise<Awaited<R>>;
      }
    ).runInComponent("email", fn);
  const all = async <T>(table: string) =>
    (await inComponent((ctx) => ctx.db.query(table).collect())) as T[];
  const drain = () => t.finishAllScheduledFunctions(vi.runAllTimers);
  /** The provider's webhook, accepted but not processed yet. */
  const hit = async (
    tenant: string | undefined,
    ...notifications: InboundNotification[]
  ) => {
    parsed = notifications;
    await t.action(makeFunctionReference<"action">("webhook:hit"), {
      config,
      provider: "resend",
      request: { headers: {}, body: "{}", tenant },
    });
  };
  const notifyIn = async (
    tenant: string | undefined,
    ...notifications: InboundNotification[]
  ) => {
    await hit(tenant, ...notifications);
    await drain();
  };
  const notify = (...notifications: InboundNotification[]) =>
    notifyIn(undefined, ...notifications);
  const rows = async () => await all<Doc<"inbound">>("inbound");
  const messages = async () => await all<Doc<"messages">>("messages");
  const attachments = async () => await all<Doc<"attachments">>("attachments");
  const blobs = async () =>
    (
      (await inComponent((ctx) =>
        ctx.db.system.query("_storage").collect(),
      )) as { _id: string }[]
    ).map((b) => b._id);
  const blobExists = async (id: string) =>
    (await inComponent((ctx) => ctx.db.system.get(id))) !== null;
  /** Every row the purge could touch, to show a call changed nothing. */
  const snapshot = async () => ({
    messages: await messages(),
    attachments: await attachments(),
    events: await all("events"),
    inbound: await rows(),
    blobs: await blobs(),
  });
  const purge = async (id: string, tenant?: string) =>
    await t.mutation(email.purge.inbound, {
      id,
      ...(tenant === undefined ? {} : { tenant }),
    });
  const purgeMessage = async (id: string, tenant?: string) =>
    await t.mutation(email.purge.message, {
      id,
      ...(tenant === undefined ? {} : { tenant }),
    });
  /** An outbound message with HTML, text and one file, still `queued`. */
  const send = async (over: Record<string, unknown> = {}) => {
    const tenant = over.tenant as string | undefined;
    const file = await t.mutation(email.attachments.store, {
      bytes: new TextEncoder().encode("file").buffer as ArrayBuffer,
      filename: "a.txt",
      contentType: "text/plain",
      ...(tenant === undefined ? {} : { tenant }),
    });
    const { messageId } = await t.run(async (ctx) =>
      ctx.runMutation(email.send.enqueue, {
        config,
        message: {
          from: "Example <support@example.com>",
          to: "bob@example.com",
          subject: "s",
          text: "t",
          html: "<p>t</p>",
          attachments: [file],
          ...over,
        },
      } as never),
    );
    return messageId as string;
  };
  /** Marks a message delivered, with the event that says so. */
  const deliver = (id: string) =>
    inComponent(async (ctx) => {
      await ctx.db.patch(id, { status: "delivered" });
      await ctx.db.insert("events", {
        messageId: id,
        provider: "resend",
        providerId: `p-${id}`,
        providerEventId: `e-${id}`,
        type: "delivered",
        at: 0,
        orphan: false,
      });
    });
  const message = async (id: string) =>
    (await inComponent((ctx) => ctx.db.get(id))) as Doc<"messages"> | null;
  return {
    t,
    email,
    config,
    fetches,
    purgeMessage,
    send,
    deliver,
    message,
    hit,
    notify,
    notifyIn,
    drain,
    rows,
    messages,
    attachments,
    blobs,
    blobExists,
    snapshot,
    purge,
    inComponent,
    setMail: (m: ParsedInbound) => {
      inbound = m;
    },
    setFetch: (f: typeof fake.fetchInbound) => {
      fake.fetchInbound = f;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  resetAdaptersForTesting();
  resetScript();
});

/** What a purged row keeps: who sent the notification, and nothing of the mail. */
const expectTombstone = (row: Doc<"inbound"> | undefined) => {
  expect(row).toMatchObject({ state: "handled", appNote: "purged" });
  expect(row?.purgedAt).toEqual(expect.any(Number));
  for (const field of [
    "notification",
    "source",
    "verdicts",
    "messageId",
    "rawStorageId",
    "failure",
    "attempts",
  ] as const) {
    expect(row?.[field]).toBeUndefined();
  }
};

describe("purge.inbound", () => {
  test("purges a handled message by its id", async () => {
    const s = await setup();
    await s.notify(note());
    const [msg] = await s.messages();
    expect((await s.rows())[0]?.state).toBe("handled");
    expect(await s.attachments()).toHaveLength(1);
    // Text, HTML and the attachment.
    expect(await s.blobs()).toHaveLength(3);
    await s.inComponent(async (ctx) => {
      await ctx.db.insert("events", {
        messageId: msg?._id,
        provider: "resend",
        providerId: "p1",
        providerEventId: "e1",
        type: "delivered",
        at: 0,
        orphan: false,
      });
    });

    expect(await s.purge(msg?._id as string)).toEqual({ purged: true });

    expect(await s.messages()).toEqual([]);
    expect(await s.attachments()).toEqual([]);
    expect(await s.blobs()).toEqual([]);
    expect(
      await s.inComponent((ctx) => ctx.db.query("events").collect()),
    ).toEqual([]);
    const [row] = await s.rows();
    expectTombstone(row);
    expect(row).toMatchObject({ provider: "resend", providerId: "in1" });
  });

  test("purging by the storing inbound row id equals purging by message id", async () => {
    const byMessage = await setup();
    await byMessage.notify(note());
    const [msg] = await byMessage.messages();
    await byMessage.purge(msg?._id as string);
    const a = await byMessage.snapshot();
    resetAdaptersForTesting();
    vi.useRealTimers();

    const byRow = await setup();
    await byRow.notify(note());
    const [row] = await byRow.rows();
    expect(await byRow.purge(row?._id as string)).toEqual({ purged: true });
    const b = await byRow.snapshot();

    const strip = ({ _id, _creationTime, purgedAt, ...rest }: Doc<"inbound">) =>
      rest;
    expect(b.messages).toEqual(a.messages);
    expect(b.attachments).toEqual(a.attachments);
    expect(b.events).toEqual(a.events);
    expect(b.blobs).toEqual(a.blobs);
    expect(b.inbound.map(strip)).toEqual(a.inbound.map(strip));
    expectTombstone(b.inbound[0]);
  });

  test("a duplicate row's id tombstones only that row", async () => {
    const s = await setup();
    // The same mail through two notifications: the second is a duplicate.
    await s.notify(note("in1"), note("in2"));
    const [msg] = await s.messages();
    const all = await s.rows();
    expect(all).toHaveLength(2);
    const original = all.find((r) => r._id === msg?.inboundId);
    const duplicate = all.find((r) => r._id !== msg?.inboundId);
    expect(duplicate).toMatchObject({
      state: "handled",
      messageId: msg?._id,
    });
    const before = await s.snapshot();

    expect(await s.purge(duplicate?._id as string)).toEqual({ purged: true });

    expect(await s.messages()).toEqual(before.messages);
    expect(await s.attachments()).toEqual(before.attachments);
    expect(await s.blobs()).toEqual(before.blobs);
    const after = await s.rows();
    expect(after.find((r) => r._id === original?._id)).toEqual(original);
    expectTombstone(after.find((r) => r._id === duplicate?._id));
  });

  test("purging a message with a duplicate tombstones both rows", async () => {
    for (const by of ["message", "storing row"] as const) {
      const s = await setup();
      await s.notify(note("in1"), note("in2"));
      const [msg] = await s.messages();
      expect(await s.rows()).toHaveLength(2);
      const id = by === "message" ? msg?._id : msg?.inboundId;
      expect(await s.purge(id as string)).toEqual({ purged: true });

      expect(await s.messages()).toEqual([]);
      expect(await s.attachments()).toEqual([]);
      expect(await s.blobs()).toEqual([]);
      const after = await s.rows();
      expect(after).toHaveLength(2);
      for (const row of after) expectTombstone(row);
      resetAdaptersForTesting();
      vi.useRealTimers();
    }
  });

  test("a failed row becomes a tombstone and leaves listUnhandled", async () => {
    const s = await setup();
    await s.t.action(s.email.inbound.receiveRaw, {
      config: s.config,
      mime: fixture("simple.eml"),
      source: "router",
    });
    // Processing finds no config: the row fails and keeps its raw MIME.
    await s.inComponent(async (ctx) => {
      for (const c of await ctx.db.query("config").collect()) {
        await ctx.db.delete((c as { _id: string })._id);
      }
    });
    await s.drain();
    const [row] = await s.rows();
    expect(row?.state).toBe("failed");
    expect(row?.rawStorageId).toBeDefined();
    expect(await s.blobExists(row?.rawStorageId as string)).toBe(true);
    expect(
      await s.t.query(s.email.inbound.listUnhandled, { limit: 10 }),
    ).toHaveLength(1);

    expect(await s.purge(row?._id as string)).toEqual({ purged: true });

    expectTombstone((await s.rows())[0]);
    expect(await s.blobs()).toEqual([]);
    expect(
      await s.t.query(s.email.inbound.listUnhandled, { limit: 10 }),
    ).toEqual([]);
    expect(
      await s.t.action(s.email.inbound.retry, { id: row?._id as string }),
    ).toEqual({ acted: false, state: "handled" });
    await s.drain();
    expectTombstone((await s.rows())[0]);
  });

  test("another tenant, unknown, malformed, outbound and repeat ids answer purged: false and change nothing", async () => {
    const s = await setup();
    await s.notifyIn("t1", note());
    const [msg] = await s.messages();
    const [row] = await s.rows();
    expect(msg?.tenant).toBe("t1");
    const outbound = await s.t.run(async (ctx) =>
      ctx.runMutation(s.email.send.enqueue, {
        config: s.config,
        message: {
          from: "Example <support@example.com>",
          to: "bob@example.com",
          subject: "s",
          text: "t",
        },
      } as never),
    );
    await s.drain();
    const [attachment] = await s.attachments();
    const { _id, _creationTime, ...copy } = msg as Doc<"messages">;
    const unknown = await s.inComponent(async (ctx) => {
      const id = await ctx.db.insert("messages", copy);
      await ctx.db.delete(id);
      return id;
    });
    const before = await s.snapshot();

    const misses: [string, string | undefined][] = [
      // Another tenant's message and row (no tenant is the default scope).
      [msg?._id as string, undefined],
      [row?._id as string, undefined],
      [msg?._id as string, "t2"],
      [row?._id as string, "t2"],
      // An id that names nothing, or another table.
      [unknown, "t1"],
      [attachment?._id as string, "t1"],
      // Not an id at all.
      ["not-an-id", "t1"],
      ["", undefined],
      // Our own outbound mail.
      [outbound.messageId as string, undefined],
    ];
    for (const [id, tenant] of misses) {
      expect(await s.purge(id, tenant)).toEqual({ purged: false });
    }
    expect(await s.snapshot()).toEqual(before);

    expect(await s.purge(msg?._id as string, "t1")).toEqual({ purged: true });
    const purged = await s.snapshot();
    expect(await s.purge(msg?._id as string, "t1")).toEqual({ purged: false });
    expect(await s.purge(row?._id as string, "t1")).toEqual({ purged: false });
    expect(await s.snapshot()).toEqual(purged);
  });

  test("a file shared with a forward survives; an uncomposed forward then fails", async () => {
    const s = await setup();
    await s.notify(note());
    const [msg] = await s.messages();
    const forward = await s.t.run(async (ctx) =>
      ctx.runMutation(s.email.forward.enqueue, {
        config: s.config,
        forward: {
          inbound: msg?._id,
          from: "Support <support@example.com>",
          to: "ann@x.io",
        },
      } as never),
    );
    const forwardId = forward.messageId as unknown as Id<"messages">;
    const [copy] = (await s.attachments()).filter(
      (a) => a.messageId === forwardId,
    );
    expect(copy).toBeDefined();

    expect(await s.purge(msg?._id as string)).toEqual({ purged: true });
    expect(await s.blobExists(copy?.storageId as string)).toBe(true);
    expect(await s.blobExists(msg?.textStorageId as string)).toBe(false);

    await s.drain();
    const m = (await s.inComponent((ctx) =>
      ctx.db.get(forwardId),
    )) as Doc<"messages">;
    expect(m.status).toBe("failed");
    expect(m.error).toBe("the forwarded message's body was removed by cleanup");
    expect(await s.blobExists(copy?.storageId as string)).toBe(true);
  });

  test("a received row purged before process runs stores nothing", async () => {
    const s = await setup();
    await s.hit(undefined, note());
    const [row] = await s.rows();
    expect(row?.state).toBe("received");

    expect(await s.purge(row?._id as string)).toEqual({ purged: true });
    await s.drain();

    expect(await s.messages()).toEqual([]);
    expect(await s.blobs()).toEqual([]);
    expect(s.fetches).toEqual([]);
    expectTombstone((await s.rows())[0]);
  });

  test("commit refuses a purged row and process deletes what it stored", async () => {
    const s = await setup();
    // Purged while the fetch is in flight.
    // convex-test tracks the calling component in async context: run the
    // purge as the test itself would, not as the component's own action.
    const outside = AsyncLocalStorage.snapshot();
    let purged: unknown;
    s.setFetch(async () => {
      const [row] = await s.rows();
      purged = await outside(() => s.purge(row?._id as string));
      return mail();
    });
    await s.notify(note());

    expect(purged).toEqual({ purged: true });
    expect(await s.messages()).toEqual([]);
    expect(await s.attachments()).toEqual([]);
    expect(await s.blobs()).toEqual([]);
    expectTombstone((await s.rows())[0]);
  });

  test("purging inside onInbound keeps the tombstone", async () => {
    const s = await setup({ onInbound: "recorder:inboundThenPurge" });
    await s.notify(note());

    expect(await s.messages()).toEqual([]);
    expect(await s.blobs()).toEqual([]);
    expectTombstone((await s.rows())[0]);
  });

  test("the same notification again is a no-op", async () => {
    const s = await setup();
    await s.notify(note());
    const [msg] = await s.messages();
    await s.purge(msg?._id as string);
    const purged = await s.snapshot();
    await s.notify(note());
    expect(s.fetches).toHaveLength(1);
    expect(await s.snapshot()).toEqual(purged);

    // `accept` itself says so.
    vi.useFakeTimers();
    const t = convexTest(schema, componentModules);
    workpool.register(t, "callbacks");
    const args = { provider: "resend" as const, notification: note("in9") };
    expect(await t.mutation(internal.inbound.accept, args)).toEqual({
      created: true,
    });
    const row = await t.run(async (ctx) => ctx.db.query("inbound").first());
    expect(
      await t.mutation(api.purge.inbound, { id: row?._id as string }),
    ).toEqual({ purged: true });
    expect(await t.mutation(internal.inbound.accept, args)).toEqual({
      created: false,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(
      await t.run(async (ctx) => ctx.db.query("inbound").collect()),
    ).toHaveLength(1);
    expect(
      await t.run(async (ctx) => ctx.db.query("messages").collect()),
    ).toEqual([]);
  });

  test("a redelivery of adopted mail after a purge is a no-op", async () => {
    const s = await setup();
    // Our outbound message in tenant A, to the sender of the reply below.
    await s.t.run(async (ctx) =>
      ctx.runMutation(s.email.send.enqueue, {
        config: s.config,
        message: {
          tenant: "A",
          from: "Example <support@example.com>",
          to: "bob@example.com",
          subject: "s",
          text: "t",
        },
      } as never),
    );
    await s.drain();
    const [out] = await s.messages();
    expect(out?.rfcMessageId).toBeDefined();
    s.setMail(mail({ inReplyTo: out?.rfcMessageId }));
    // An account-level route: no tenant. The stored copy and a duplicate.
    await s.notifyIn(undefined, note("in1"), note("in2"));
    const reply = (await s.messages()).find((m) => m.direction === "inbound");
    expect(reply).toMatchObject({ tenant: "A", tenantAdopted: true });
    const adopted = await s.rows();
    expect(adopted).toHaveLength(2);
    for (const row of adopted) {
      expect(row).toMatchObject({ tenant: "A", tenantAdopted: true });
    }

    // The adopted tenant may purge it.
    expect(await s.purge(reply?._id as string, "A")).toEqual({
      purged: true,
    });
    const purged = await s.snapshot();
    for (const row of purged.inbound) {
      expectTombstone(row);
      // Keyed as `accept` will look it up: the route's (absent) tenant.
      expect(row.tenant).toBeUndefined();
      expect(row.tenantAdopted).toBeUndefined();
    }

    // Both notifications again: `accept` finds each tombstone, creates no
    // row, and nothing is fetched or stored.
    await s.notifyIn(undefined, note("in1"), note("in2"));
    expect(s.fetches).toHaveLength(2);
    expect(await s.snapshot()).toEqual(purged);
  });

  test("cleanup with purge deletes the tombstone after the cut-off", async () => {
    const s = await setup();
    await s.notify(note());
    const [msg] = await s.messages();
    await s.purge(msg?._id as string);
    vi.setSystemTime(Date.now() + 60_000);
    await s.t.mutation(s.email.cleanup.run, {
      olderThanMs: 3_600_000,
      purge: true,
    });
    expectTombstone((await s.rows())[0]);
    await s.t.mutation(s.email.cleanup.run, { olderThanMs: 1000, purge: true });
    expect(await s.rows()).toEqual([]);
  });
});

describe("purge.message", () => {
  test("a delivered message goes with its events, attachments and bodies", async () => {
    const s = await setup();
    const other = await s.send();
    const id = await s.send();
    await s.drain();
    await s.deliver(other);
    await s.deliver(id);
    const before = await s.snapshot();
    expect(before.events).toHaveLength(2);
    expect(before.attachments).toHaveLength(2);
    // HTML, text and the file, twice.
    expect(before.blobs).toHaveLength(6);

    expect(await s.purgeMessage(id)).toEqual({ purged: true });

    // The other message keeps everything of its own.
    const after = await s.snapshot();
    const kept = (await s.message(other)) as Doc<"messages">;
    expect(after.messages).toEqual([kept]);
    expect(after.events).toMatchObject([{ messageId: other }]);
    expect(after.attachments).toMatchObject([{ messageId: other }]);
    expect([...after.blobs].sort()).toEqual(
      [
        kept.htmlStorageId as string,
        kept.textStorageId as string,
        after.attachments[0]?.storageId as string,
      ].sort(),
    );

    // Again: nothing left.
    expect(await s.purgeMessage(id)).toEqual({ purged: false });
    expect(await s.snapshot()).toEqual(after);
  });

  test("a message in any final status is purged", async () => {
    const s = await setup();
    const id = await s.send();
    await s.drain();
    const { _id, _creationTime, htmlStorageId, textStorageId, ...copy } =
      (await s.message(id)) as Doc<"messages">;
    for (const status of [
      "test",
      "suppressed",
      "sent",
      "delivery_delayed",
      "delivered",
      "bounced",
      "complained",
      "failed",
      "rejected",
    ]) {
      const row = await s.inComponent((ctx) =>
        ctx.db.insert("messages", { ...copy, status }),
      );
      expect(await s.purgeMessage(row)).toEqual({ purged: true });
      expect(await s.message(row)).toBeNull();
    }
  });

  test("a queued message stays and answers in_flight", async () => {
    const s = await setup();
    const id = await s.send();
    for (const status of ["queued", "sending"]) {
      await s.inComponent((ctx) => ctx.db.patch(id, { status }));
      const before = await s.snapshot();
      expect(await s.purgeMessage(id)).toEqual({
        purged: false,
        reason: "in_flight",
      });
      expect(await s.snapshot()).toEqual(before);
    }
    // It is still sent, and can be purged once it is.
    await s.drain();
    expect((await s.message(id))?.status).toBe("sent");
    expect(await s.purgeMessage(id)).toEqual({ purged: true });
    expect(await s.blobs()).toEqual([]);
  });

  test("a file another message still uses stays", async () => {
    const s = await setup();
    await s.notify(note());
    const [msg] = await s.messages();
    const forward = await s.t.run(async (ctx) =>
      ctx.runMutation(s.email.forward.enqueue, {
        config: s.config,
        forward: {
          inbound: msg?._id,
          from: "Support <support@example.com>",
          to: "ann@x.io",
        },
      } as never),
    );
    await s.drain();
    const [file] = await s.attachments();
    expect(
      (await s.attachments()).map((a) => [a.messageId, a.storageId]),
    ).toEqual([
      [msg?._id, file?.storageId],
      [forward.messageId, file?.storageId],
    ]);

    // The forward goes with its own bodies; the original keeps the file.
    expect(await s.purgeMessage(forward.messageId as string)).toEqual({
      purged: true,
    });
    expect(await s.messages()).toEqual([msg]);
    expect((await s.blobs()).sort()).toEqual(
      [
        msg?.htmlStorageId as string,
        msg?.textStorageId as string,
        file?.storageId as string,
      ].sort(),
    );

    // The last message that uses it takes it.
    expect(await s.purgeMessage(msg?._id as string)).toEqual({ purged: true });
    expect(await s.blobs()).toEqual([]);
  });

  test("a forward that was never composed goes with its note", async () => {
    const s = await setup();
    await s.notify(note());
    const [msg] = await s.messages();
    const forward = await s.t.run(async (ctx) =>
      ctx.runMutation(s.email.forward.enqueue, {
        config: s.config,
        forward: {
          inbound: msg?._id,
          from: "Support <support@example.com>",
          to: "ann@x.io",
          note: { text: "see below", html: "<p>see below</p>" },
        },
      } as never),
    );
    const id = forward.messageId as string;
    expect(await s.purgeMessage(msg?._id as string)).toEqual({ purged: true });
    await s.drain();
    const failed = await s.message(id);
    expect(failed?.status).toBe("failed");
    expect(failed?.forward?.noteTextStorageId).toBeDefined();
    expect(failed?.forward?.noteHtmlStorageId).toBeDefined();
    // Both notes and the file it shared.
    expect(await s.blobs()).toHaveLength(3);

    expect(await s.purgeMessage(id)).toEqual({ purged: true });
    expect(await s.messages()).toEqual([]);
    expect(await s.blobs()).toEqual([]);
  });

  test("an inbound id leaves the same tombstone as purgeInbound", async () => {
    const strip = ({ _id, _creationTime, purgedAt, ...rest }: Doc<"inbound">) =>
      rest;
    for (const by of ["message", "storing row", "duplicate row"] as const) {
      const results = [];
      for (const method of ["purge", "purgeMessage"] as const) {
        const s = await setup();
        // The second notification is a duplicate of the first. One at a time:
        // together, either could be stored first.
        await s.notifyIn("t1", note("in1"));
        await s.notifyIn("t1", note("in2"));
        const [msg] = await s.messages();
        const duplicate = (await s.rows()).find(
          (r) => r._id !== msg?.inboundId,
        );
        const id = {
          message: msg?._id,
          "storing row": msg?.inboundId,
          "duplicate row": duplicate?._id,
        }[by] as string;
        expect(await s[method](id, "t2")).toEqual({ purged: false });
        const first = await s[method](id, "t1");
        const again = await s[method](id, "t1");
        const after = await s.snapshot();
        results.push({
          first,
          again,
          inbound: after.inbound.map(strip),
          left: [after.messages, after.attachments, after.blobs].map(
            (rows) => rows.length,
          ),
        });
        if (by === "duplicate row") {
          expectTombstone(after.inbound.find((r) => r._id === id));
        } else {
          for (const row of after.inbound) expectTombstone(row);
        }
        resetAdaptersForTesting();
        vi.useRealTimers();
      }
      expect(results[0]).toMatchObject({
        first: { purged: true },
        again: { purged: false },
      });
      expect(
        JSON.parse(
          JSON.stringify(results[1]).replaceAll(
            /"messageId":"[^"]*"/g,
            '"messageId":""',
          ),
        ),
      ).toEqual(
        JSON.parse(
          JSON.stringify(results[0]).replaceAll(
            /"messageId":"[^"]*"/g,
            '"messageId":""',
          ),
        ),
      );
    }
  });

  test("another tenant's message is purged: false", async () => {
    const s = await setup();
    const sent = await s.send({ tenant: "t1" });
    await s.drain();
    const queued = await s.send({ tenant: "t1" });
    const [attachment] = await s.attachments();
    const unknown = await s.inComponent(async (ctx) => {
      const { _id, _creationTime, ...copy } = (await ctx.db.get(
        sent,
      )) as Doc<"messages">;
      const id = await ctx.db.insert("messages", copy);
      await ctx.db.delete(id);
      return id;
    });
    const before = await s.snapshot();
    const misses: [string, string | undefined][] = [
      [sent, undefined],
      [sent, "t2"],
      // In flight elsewhere reads as a miss too: no `reason`.
      [queued, undefined],
      [queued, "t2"],
      [unknown, "t1"],
      [attachment?._id as string, "t1"],
      ["not-an-id", "t1"],
      ["", undefined],
    ];
    for (const [id, tenant] of misses) {
      expect(await s.purgeMessage(id, tenant)).toEqual({ purged: false });
    }
    expect(await s.snapshot()).toEqual(before);
    expect(await s.purgeMessage(sent, "t1")).toEqual({ purged: true });
  });

  test("a message without a tenant is not in a tenant's scope", async () => {
    const s = await setup();
    const id = await s.send();
    await s.drain();
    expect(await s.purgeMessage(id, "t1")).toEqual({ purged: false });
    expect(await s.message(id)).not.toBeNull();
  });

  test("a message over one call's budget is refused with nothing deleted", async () => {
    for (const over of ["attachments", "events"] as const) {
      const s = await setup();
      const id = await s.send();
      await s.drain();
      await s.deliver(id);
      await s.inComponent(async (ctx) => {
        const [row] = (await ctx.db.query(over).collect()) as {
          _id: string;
          _creationTime: number;
        }[];
        const { _id, _creationTime, ...copy } = row as NonNullable<typeof row>;
        for (let i = 0; i < 1000; i++) await ctx.db.insert(over, copy);
      });
      const before = await s.snapshot();
      expect(before[over]).toHaveLength(1001);

      await expect(s.purgeMessage(id)).rejects.toThrow(
        "message too large to purge",
      );
      expect(await s.snapshot()).toEqual(before);

      // Nor when the app catches the refusal and its own mutation commits.
      const caught = await s.t.run(async (ctx) => {
        try {
          await ctx.runMutation(s.email.purge.message, { id });
          return null;
        } catch (e) {
          return (e as Error).message;
        }
      });
      expect(caught).toContain("message too large to purge");
      expect(await s.snapshot()).toEqual(before);

      // One fewer fits.
      await s.inComponent(async (ctx) => {
        const extra = (await ctx.db.query(over).collect()).at(-1);
        await ctx.db.delete((extra as { _id: string })._id);
      });
      expect(await s.purgeMessage(id)).toEqual({ purged: true });
      expect(await s.snapshot()).toMatchObject({
        messages: [],
        attachments: [],
        events: [],
        blobs: [],
      });
      resetAdaptersForTesting();
      vi.useRealTimers();
    }
  });

  test("a reply to a purged parent still sends when inReplyTo is left out", async () => {
    const s = await setup();
    const parent = await s.send();
    await s.drain();
    const rfcMessageId = (await s.message(parent))?.rfcMessageId;
    expect(await s.purgeMessage(parent)).toEqual({ purged: true });

    await expect(s.send({ inReplyTo: parent })).rejects.toThrow(
      "inReplyTo: no such message",
    );
    const reply = await s.send();
    await s.drain();
    const sent = await s.message(reply);
    expect(sent?.status).toBe("sent");
    expect(sent?.inReplyTo).toBeUndefined();
    expect(sent?.threadId).toBe(sent?.rfcMessageId);
    expect(sent?.threadId).not.toBe(rfcMessageId);
  });
});
