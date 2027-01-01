/// <reference types="vite/client" />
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
import type { RuntimeConfig } from "../shared/types.js";
import { register } from "../test.js";

const appModules = import.meta.glob("../../test/app/**/*.*s");
const DAY = 24 * 60 * 60 * 1000;
const MIB = 1024 * 1024;

type Ctx = {
  db: {
    query: (t: string) => { collect: () => Promise<unknown[]> };
    system: { query: (t: string) => { collect: () => Promise<unknown[]> } };
    insert: (t: string, doc: unknown) => Promise<string>;
  };
  storage: { store: (b: Blob) => Promise<string> };
};
type InComponent = {
  runInComponent: <T>(path: string, f: (ctx: Ctx) => Promise<T>) => Promise<T>;
};

/**
 * A quarter of Convex's limits, enforced. `convex-test` doesn't charge a
 * delete as the index read it is on a real backend, only as a document
 * written, so writes get the limit of index reads here.
 */
const QUARTER = {
  databaseQueries: 1024,
  documentsWritten: 1024,
  documentsRead: 8000,
};

async function setup(
  transactionLimits: boolean | Record<string, number> = false,
) {
  vi.useFakeTimers();
  resetScript();
  script.respond = () => ({
    provider: "resend",
    apiKey: "k",
    webhookSecret: "w",
  });
  setAdapterForTesting("resend", createFakeAdapter());
  const t = convexTest({
    schema: appSchema,
    modules: appModules,
    transactionLimits,
  });
  const email = register(t);
  const handle = await t.run(
    async () =>
      await createFunctionHandle(
        makeFunctionReference<"action">("credentials:get"),
      ),
  );
  const config: RuntimeConfig = {
    providers: ["resend"],
    sendVia: "resend",
    credentialsHandle: handle,
    testMode: false,
    testAllowlist: [],
    adapterOptions: {},
    keepRawMime: false,
  };
  const inComponent = <T>(f: (ctx: Ctx) => Promise<T>) =>
    (t as unknown as InComponent).runInComponent("email", f);
  const cleanup = (
    olderThanMs: number,
    purge?: boolean,
    orphanedEventsOlderThanMs?: number,
  ) =>
    t.run(async (ctx) =>
      ctx.runMutation(email.cleanup.run, {
        olderThanMs,
        ...(purge === undefined ? {} : { purge }),
        ...(orphanedEventsOlderThanMs === undefined
          ? {}
          : { orphanedEventsOlderThanMs }),
      }),
    );
  return { t, email, config, inComponent, cleanup };
}

afterEach(() => {
  vi.useRealTimers();
  resetAdaptersForTesting();
  resetScript();
});

describe("cleanup.run", () => {
  test("deletes a linked attachment and the bodies, keeping the row and events", async () => {
    const { t, email, config, inComponent, cleanup } = await setup();
    const sent = await t.run(async (ctx) => {
      const attachmentId = await ctx.runMutation(email.attachments.store, {
        bytes: new TextEncoder().encode("file").buffer as ArrayBuffer,
        filename: "a.txt",
        contentType: "text/plain",
      });
      return await ctx.runMutation(email.send.enqueue, {
        config,
        message: {
          from: "me@example.com",
          to: "a@example.org",
          subject: "s",
          html: "<p>h</p>",
          text: "t",
          attachments: [attachmentId],
        },
      } as never);
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    await inComponent((ctx) =>
      ctx.db.insert("events", {
        messageId: sent.messageId,
        provider: "resend",
        providerId: "p",
        providerEventId: "e",
        type: "delivered",
        at: Date.now(),
        orphan: false,
      }),
    );
    vi.advanceTimersByTime(3 * DAY);

    expect(await cleanup(DAY)).toEqual({ removed: 3, more: false });
    const rows = (await inComponent((ctx) =>
      ctx.db.query("messages").collect(),
    )) as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).not.toHaveProperty("htmlStorageId");
    expect(rows[0]).not.toHaveProperty("textStorageId");
    expect(rows[0]?.bodiesPurgedAt).toEqual(expect.any(Number));
    expect(rows[0]?.status).toBe("sent");
    expect(
      await inComponent((ctx) => ctx.db.query("events").collect()),
    ).toHaveLength(1);
    expect(
      await inComponent((ctx) => ctx.db.query("attachments").collect()),
    ).toHaveLength(0);
    expect(
      await inComponent((ctx) => ctx.db.system.query("_storage").collect()),
    ).toHaveLength(0);
  });

  test("is bounded per call: removes what fits and reports more", async () => {
    const { inComponent, cleanup } = await setup(QUARTER);
    await inComponent(async (ctx) => {
      for (let i = 0; i < 900; i++) {
        const storageId = await ctx.storage.store(new Blob([`f${i}`]));
        await ctx.db.insert("attachments", {
          storageId,
          filename: `f${i}`,
          contentType: "text/plain",
          size: 2,
          disposition: "attachment",
        });
      }
    });
    vi.advanceTimersByTime(2 * DAY);
    const first = await cleanup(DAY);
    expect(first.more).toBe(true);
    expect(first.removed).toBeGreaterThan(0);
    expect(await cleanup(DAY)).toEqual({
      removed: 900 - first.removed,
      more: false,
    });
    expect(await cleanup(DAY)).toEqual({ removed: 0, more: false });
  });

  test("leaves a queued message's body alone", async () => {
    const { t, email, config, inComponent, cleanup } = await setup();
    await t.run(async (ctx) =>
      ctx.runMutation(email.send.enqueue, {
        config,
        message: {
          from: "me@example.com",
          to: "a@example.org",
          subject: "s",
          text: "t",
        },
      } as never),
    );
    vi.advanceTimersByTime(2 * DAY);
    // The Workpool job has not run: the message is still `queued`.
    expect(await cleanup(DAY)).toEqual({ removed: 0, more: false });
    expect(
      await inComponent((ctx) => ctx.db.system.query("_storage").collect()),
    ).toHaveLength(1);
  });

  test("a message newer than the cut-off is untouched; a negative age is refused", async () => {
    const { t, email, config, inComponent, cleanup } = await setup();
    await t.run(async (ctx) =>
      ctx.runMutation(email.send.enqueue, {
        config,
        message: {
          from: "me@example.com",
          to: "a@example.org",
          subject: "s",
          text: "t",
        },
      } as never),
    );
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await cleanup(DAY)).toEqual({ removed: 0, more: false });
    expect(
      await inComponent((ctx) => ctx.db.system.query("_storage").collect()),
    ).toHaveLength(1);
    await expect(cleanup(-1)).rejects.toThrow(/non-negative/);
  });

  const baseMessage = {
    provider: "resend",
    stream: "transactional",
    from: "me@example.com",
    to: ["a@example.org"],
    cc: [],
    bcc: [],
    replyTo: [],
    subject: "s",
    headers: [],
    references: [],
    tags: {},
    suppressedRecipients: [],
    createdAt: 0,
    updatedAt: 0,
  };
  let n = 0;
  const insertMessage = async (
    ctx: Ctx,
    over: Record<string, unknown>,
    withBody = false,
  ) => {
    n += 1;
    const textStorageId = withBody
      ? await ctx.storage.store(new Blob([`body${n}`]))
      : undefined;
    return await ctx.db.insert("messages", {
      ...baseMessage,
      direction: "outbound",
      rfcMessageId: `<m${n}@x>`,
      threadId: `<m${n}@x>`,
      textStorageId,
      ...over,
    });
  };
  /** The inbound row that created an inbound message, as commit records it. */
  const link = async (ctx: Ctx, messageId: string, inboundId: string) => {
    await (
      ctx.db as unknown as {
        patch: (id: string, v: unknown) => Promise<void>;
      }
    ).patch(messageId, { inboundId });
  };
  const messageByStatus = async (
    inComponent: <T>(f: (ctx: Ctx) => Promise<T>) => Promise<T>,
    status: string,
  ) =>
    (
      (await inComponent((ctx) => ctx.db.query("messages").collect())) as {
        status: string;
        bodiesPurgedAt?: number;
      }[]
    ).filter((m) => m.status === status);

  test("does not starve: a purgeable message behind 200+ queued ones is reached", async () => {
    const { inComponent, cleanup } = await setup();
    await inComponent(async (ctx) => {
      for (let i = 0; i < 205; i++) {
        await insertMessage(ctx, { status: "queued" }, true);
      }
      await insertMessage(ctx, { status: "sent" }, true);
    });
    vi.advanceTimersByTime(2 * DAY);
    expect(await cleanup(DAY)).toEqual({ removed: 1, more: false });
    const sent = await messageByStatus(inComponent, "sent");
    expect(sent[0]?.bodiesPurgedAt).toEqual(expect.any(Number));
    const queued = await messageByStatus(inComponent, "queued");
    expect(queued.every((m) => m.bodiesPurgedAt === undefined)).toBe(true);
  });

  test("inbound: unhandled mail keeps its body and raw MIME; handled mail loses both", async () => {
    const { inComponent, cleanup } = await setup();
    const ids = await inComponent(async (ctx) => {
      const make = async (state: string) => {
        const rawStorageId = await ctx.storage.store(new Blob(["raw"]));
        const messageId = await insertMessage(
          ctx,
          { direction: "inbound", status: "received" },
          true,
        );
        const id = await ctx.db.insert("inbound", {
          provider: "raw",
          state,
          messageId,
          rawStorageId,
        });
        await link(ctx, messageId, id);
        return { id, messageId };
      };
      return {
        handled: await make("handled"),
        unhandled: await make("unhandled"),
        failed: await make("failed"),
      };
    });
    vi.advanceTimersByTime(2 * DAY);
    // handled: body + raw. Others untouched.
    expect(await cleanup(DAY)).toEqual({ removed: 2, more: false });
    const rows = (await inComponent((ctx) =>
      ctx.db.query("inbound").collect(),
    )) as { _id: string; rawStorageId?: string; purgedAt?: number }[];
    const row = (id: string) => rows.find((r) => r._id === id);
    expect(row(ids.handled.id)?.rawStorageId).toBeUndefined();
    expect(row(ids.handled.id)?.purgedAt).toEqual(expect.any(Number));
    expect(row(ids.unhandled.id)?.rawStorageId).toBeDefined();
    expect(row(ids.failed.id)?.rawStorageId).toBeDefined();
    const messages = (await inComponent((ctx) =>
      ctx.db.query("messages").collect(),
    )) as { _id: string; textStorageId?: string }[];
    const msg = (id: string) => messages.find((m) => m._id === id);
    expect(msg(ids.handled.messageId)?.textStorageId).toBeUndefined();
    expect(msg(ids.unhandled.messageId)?.textStorageId).toBeDefined();
    expect(msg(ids.failed.messageId)?.textStorageId).toBeDefined();
    // Once handled later, it goes on the next run.
    await inComponent(async (ctx) => {
      const db = ctx.db as unknown as {
        patch: (id: string, v: unknown) => Promise<void>;
      };
      await db.patch(ids.unhandled.id, { state: "handled" });
    });
    expect(await cleanup(DAY)).toEqual({ removed: 2, more: false });
  });

  test("does not starve on inbound: a handled row behind 200+ unhandled ones is reached", async () => {
    const { inComponent, cleanup } = await setup();
    await inComponent(async (ctx) => {
      for (let i = 0; i < 205; i++) {
        const messageId = await insertMessage(
          ctx,
          { direction: "inbound", status: "received" },
          true,
        );
        await link(
          ctx,
          messageId,
          await ctx.db.insert("inbound", {
            provider: "raw",
            state: "unhandled",
            messageId,
          }),
        );
      }
      const messageId = await insertMessage(
        ctx,
        { direction: "inbound", status: "received" },
        true,
      );
      await link(
        ctx,
        messageId,
        await ctx.db.insert("inbound", {
          provider: "raw",
          state: "handled",
          messageId,
        }),
      );
    });
    vi.advanceTimersByTime(2 * DAY);
    expect(await cleanup(DAY)).toEqual({ removed: 1, more: false });
  });

  test("a backlog of outbound mail never holds inbound mail back", async () => {
    const { inComponent, cleanup } = await setup(QUARTER);
    await inComponent(async (ctx) => {
      for (let i = 0; i < 500; i++) {
        await insertMessage(ctx, { status: "rejected" });
      }
      const messageId = await insertMessage(
        ctx,
        { direction: "inbound", status: "received" },
        true,
      );
      await link(
        ctx,
        messageId,
        await ctx.db.insert("inbound", {
          provider: "raw",
          state: "handled",
          messageId,
        }),
      );
    });
    vi.advanceTimersByTime(2 * DAY);
    // The one stored file is the inbound message's body.
    expect(await cleanup(DAY)).toEqual({ removed: 1, more: true });
    expect(await cleanup(DAY)).toEqual({ removed: 0, more: true });
    expect(await cleanup(DAY)).toEqual({ removed: 0, more: false });
  });

  test("a handled duplicate row never purges the original's bodies", async () => {
    const { inComponent, cleanup } = await setup();
    const ids = await inComponent(async (ctx) => {
      const messageId = await insertMessage(
        ctx,
        { direction: "inbound", status: "received" },
        true,
      );
      const original = await ctx.db.insert("inbound", {
        provider: "raw",
        state: "unhandled",
        messageId,
      });
      await link(ctx, messageId, original);
      const duplicate = await ctx.db.insert("inbound", {
        provider: "raw",
        state: "handled",
        messageId,
        appNote: "duplicate of a stored message with the same Message-ID",
      });
      return { messageId, original, duplicate };
    });
    vi.advanceTimersByTime(2 * DAY);
    expect(await cleanup(DAY)).toEqual({ removed: 0, more: false });
    const bodies = async () =>
      (
        (await inComponent((ctx) => ctx.db.query("messages").collect())) as {
          _id: string;
          textStorageId?: string;
        }[]
      ).find((m) => m._id === ids.messageId)?.textStorageId;
    expect(await bodies()).toBeDefined();
    // Once the app handles the original, its own row purges the bodies.
    await inComponent(async (ctx) => {
      await (
        ctx.db as unknown as {
          patch: (id: string, v: unknown) => Promise<void>;
        }
      ).patch(ids.original, { state: "handled" });
    });
    expect(await cleanup(DAY)).toEqual({ removed: 1, more: false });
    expect(await bodies()).toBeUndefined();
  });

  describe("purge", () => {
    test("a purge of messages with many attachments takes several calls, each with some of them", async () => {
      const { inComponent, cleanup } = await setup(QUARTER);
      for (let i = 0; i < 10; i++) {
        await inComponent(async (ctx) => {
          const id = await insertMessage(ctx, { status: "rejected" }, true);
          for (let a = 0; a < 100; a++) await attach(ctx, id);
        });
      }
      vi.advanceTimersByTime(2 * DAY);
      let removed = 0;
      let more = true;
      for (let i = 0; i < 10 && more; i++) {
        const call = await cleanup(DAY, true);
        expect(call.removed).toBeGreaterThan(0);
        removed += call.removed;
        more = call.more;
      }
      expect(more).toBe(false);
      expect(removed).toBe(1010);
      expect(await rows(inComponent, "messages")).toHaveLength(0);
    });

    type InComponentFn = <T>(f: (ctx: Ctx) => Promise<T>) => Promise<T>;
    type Row = Record<string, unknown> & { _id: string };
    const rows = async (inComponent: InComponentFn, table: string) =>
      (await inComponent((ctx) => ctx.db.query(table).collect())) as Row[];
    const ids = async (inComponent: InComponentFn, table: string) =>
      (await rows(inComponent, table)).map((r) => r._id).sort();
    const files = async (inComponent: InComponentFn) =>
      (await inComponent((ctx) => ctx.db.system.query("_storage").collect()))
        .length;
    let e = 0;
    const event = (messageId: string, over: Record<string, unknown> = {}) => {
      e += 1;
      return {
        messageId,
        provider: "resend",
        providerId: `p-${messageId}`,
        providerEventId: `e${e}`,
        type: "delivered",
        at: 0,
        orphan: false,
        ...over,
      };
    };
    const orphan = (providerId: string) => {
      e += 1;
      // Shaped as 0.1.1 stored it: no `recipients`, no `rfcMessageId`.
      return {
        provider: "resend",
        providerId,
        providerEventId: `e${e}`,
        type: "delivered",
        at: 0,
        orphan: true,
      };
    };
    const attach = async (ctx: Ctx, messageId: string) =>
      await ctx.db.insert("attachments", {
        messageId,
        storageId: await ctx.storage.store(new Blob(["file"])),
        filename: "a.txt",
        contentType: "text/plain",
        size: 4,
        disposition: "attachment",
      });
    /** One message per final status, each with a body; `sent` has two events and an attachment. */
    const finalMessages = (inComponent: InComponentFn) =>
      inComponent(async (ctx) => {
        let sent = "";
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
          const id = await insertMessage(ctx, { status }, true);
          if (status === "sent") sent = id;
        }
        await ctx.db.insert("events", event(sent));
        await ctx.db.insert("events", event(sent));
        await attach(ctx, sent);
      });

    test("purge deletes final outbound messages with their events, attachments and bodies", async () => {
      const { inComponent, cleanup } = await setup();
      await finalMessages(inComponent);
      vi.advanceTimersByTime(2 * DAY);
      // Nine bodies and the attachment file, taken by the body pass first.
      expect(await cleanup(DAY, true)).toEqual({ removed: 10, more: false });
      expect(await rows(inComponent, "messages")).toHaveLength(0);
      expect(await rows(inComponent, "events")).toHaveLength(0);
      expect(await rows(inComponent, "attachments")).toHaveLength(0);
      expect(await files(inComponent)).toBe(0);
    });

    test("without purge nothing is deleted", async () => {
      const { inComponent, cleanup } = await setup();
      await finalMessages(inComponent);
      vi.advanceTimersByTime(2 * DAY);
      expect(await cleanup(DAY)).toEqual({ removed: 10, more: false });
      expect(await rows(inComponent, "messages")).toHaveLength(9);
      expect(await rows(inComponent, "events")).toHaveLength(2);
    });

    test("in-flight outbound messages survive a purge", async () => {
      const { inComponent, cleanup } = await setup();
      await inComponent(async (ctx) => {
        for (const status of ["queued", "sending"]) {
          const id = await insertMessage(ctx, { status }, true);
          await ctx.db.insert("events", event(id));
        }
      });
      vi.advanceTimersByTime(2 * DAY);
      expect(await cleanup(DAY, true)).toEqual({ removed: 0, more: false });
      expect(await rows(inComponent, "messages")).toHaveLength(2);
      expect(await rows(inComponent, "events")).toHaveLength(2);
      expect(await files(inComponent)).toBe(2);
    });

    test("a stale delivery_delayed message is purged", async () => {
      const { inComponent, cleanup } = await setup();
      const { fresh } = await inComponent(async (ctx) => {
        const stale = await insertMessage(ctx, { status: "delivery_delayed" });
        // Updated after the cut-off once the clock moves on.
        const fresh = await insertMessage(ctx, {
          status: "delivery_delayed",
          updatedAt: Date.now() + 2 * DAY,
        });
        await ctx.db.insert("events", event(stale));
        await ctx.db.insert("events", event(fresh));
        return { stale, fresh };
      });
      vi.advanceTimersByTime(2 * DAY);
      expect(await cleanup(DAY, true)).toEqual({ removed: 0, more: false });
      expect(await ids(inComponent, "messages")).toEqual([fresh]);
      expect(
        (await rows(inComponent, "events")).map((r) => r.messageId),
      ).toEqual([fresh]);
    });

    test("a message updated after the cut-off survives", async () => {
      const { inComponent, cleanup } = await setup();
      const id = await inComponent(async (ctx) => {
        const id = await insertMessage(
          ctx,
          { status: "sent", updatedAt: Date.now() + 2 * DAY },
          true,
        );
        await ctx.db.insert("events", event(id));
        return id;
      });
      vi.advanceTimersByTime(2 * DAY);
      // Created before the cut-off, so the body pass still takes its body.
      expect(await cleanup(DAY, true)).toEqual({ removed: 1, more: false });
      expect(await ids(inComponent, "messages")).toEqual([id]);
      expect(await rows(inComponent, "events")).toHaveLength(1);
    });

    test("handled inbound goes with its message, raw MIME and attachments; other states stay", async () => {
      const { inComponent, cleanup } = await setup();
      const made = await inComponent(async (ctx) => {
        const make = async (state: string) => {
          const rawStorageId = await ctx.storage.store(new Blob(["raw"]));
          const messageId = await insertMessage(
            ctx,
            { direction: "inbound", status: "received" },
            true,
          );
          const id = await ctx.db.insert("inbound", {
            provider: "raw",
            state,
            messageId,
            rawStorageId,
          });
          await link(ctx, messageId, id);
          return { id, messageId };
        };
        const handled = await make("handled");
        await attach(ctx, handled.messageId);
        return {
          handled,
          kept: [
            await make("unhandled"),
            await make("failed"),
            await make("received"),
          ],
        };
      });
      vi.advanceTimersByTime(2 * DAY);
      // The handled message's body, raw MIME and attachment file.
      expect(await cleanup(DAY, true)).toEqual({ removed: 3, more: false });
      expect(await ids(inComponent, "inbound")).toEqual(
        made.kept.map((k) => k.id).sort(),
      );
      expect(await ids(inComponent, "messages")).toEqual(
        made.kept.map((k) => k.messageId).sort(),
      );
      expect(await rows(inComponent, "attachments")).toHaveLength(0);
      // Each kept message still has its body and raw MIME.
      expect(await files(inComponent)).toBe(6);
    });

    test("a handled duplicate row is deleted without the original's message", async () => {
      const { inComponent, cleanup } = await setup();
      const made = await inComponent(async (ctx) => {
        const messageId = await insertMessage(
          ctx,
          { direction: "inbound", status: "received" },
          true,
        );
        const original = await ctx.db.insert("inbound", {
          provider: "raw",
          state: "unhandled",
          messageId,
        });
        await link(ctx, messageId, original);
        await ctx.db.insert("inbound", {
          provider: "raw",
          state: "handled",
          messageId,
          appNote: "duplicate of a stored message with the same Message-ID",
        });
        return { messageId, original };
      });
      vi.advanceTimersByTime(2 * DAY);
      expect(await cleanup(DAY, true)).toEqual({ removed: 0, more: false });
      expect(await ids(inComponent, "inbound")).toEqual([made.original]);
      const messages = await rows(inComponent, "messages");
      expect(messages.map((m) => m._id)).toEqual([made.messageId]);
      expect(messages[0]?.textStorageId).toBeDefined();
    });

    test("suppressions and unsubscribes survive a purge", async () => {
      const { inComponent, cleanup } = await setup();
      const messageId = await inComponent(async (ctx) => {
        const messageId = await insertMessage(ctx, { status: "bounced" });
        await ctx.db.insert("suppressions", {
          address: "a@example.org",
          reason: "hard_bounce",
          sourceMessageId: messageId,
          createdAt: Date.now(),
        });
        await ctx.db.insert("unsubscribes", {
          address: "a@example.org",
          category: "newsletter",
          createdAt: Date.now(),
        });
        return messageId;
      });
      vi.advanceTimersByTime(2 * DAY);
      expect(await cleanup(DAY, true)).toEqual({ removed: 0, more: false });
      expect(await rows(inComponent, "messages")).toHaveLength(0);
      const suppressions = await rows(inComponent, "suppressions");
      expect(suppressions).toHaveLength(1);
      // It keeps the id of a message that is gone.
      expect(suppressions[0]?.sourceMessageId).toBe(messageId);
      expect(await rows(inComponent, "unsubscribes")).toHaveLength(1);
    });

    test("orphan events older than the cut-off go", async () => {
      const { inComponent, cleanup } = await setup();
      await inComponent((ctx) => ctx.db.insert("events", orphan("old")));
      vi.advanceTimersByTime(2 * DAY);
      await inComponent((ctx) => ctx.db.insert("events", orphan("new")));
      expect(await cleanup(DAY, true)).toEqual({ removed: 0, more: false });
      expect(
        (await rows(inComponent, "events")).map((r) => r.providerId),
      ).toEqual(["new"]);
    });

    test("purge deletes rows whose bodies were already purged", async () => {
      const { inComponent, cleanup } = await setup();
      await inComponent((ctx) => insertMessage(ctx, { status: "sent" }, true));
      vi.advanceTimersByTime(2 * DAY);
      expect(await cleanup(DAY)).toEqual({ removed: 1, more: false });
      expect(await rows(inComponent, "messages")).toHaveLength(1);
      expect(await cleanup(DAY, true)).toEqual({ removed: 0, more: false });
      expect(await rows(inComponent, "messages")).toHaveLength(0);
    });

    const sending = async () => {
      const s = await setup();
      const enqueue = async (over: Record<string, unknown> = {}) =>
        (
          await s.t.run(async (ctx) =>
            ctx.runMutation(s.email.send.enqueue, {
              config: s.config,
              message: {
                from: "me@example.com",
                to: "a@example.org",
                subject: "s",
                text: "t",
                ...over,
              },
            } as never),
          )
        ).messageId as string;
      const drain = () => s.t.finishAllScheduledFunctions(vi.runAllTimers);
      const message = async (id: string) =>
        (await rows(s.inComponent, "messages")).find((m) => m._id === id) as
          | {
              rfcMessageId: string;
              threadId: string;
              references: string[];
              providerId?: string;
              status: string;
            }
          | undefined;
      return { ...s, enqueue, drain, message };
    };

    test("after a purge a reply to a purged message starts a new thread", async () => {
      const { inComponent, cleanup, enqueue, drain, message } = await sending();
      const a = await enqueue();
      const b = await enqueue({ inReplyTo: a });
      await drain();
      const aRfc = (await message(a))?.rfcMessageId;
      // Read B's Message-ID now: the purge deletes the row.
      const bRow = await message(b);
      expect(bRow?.status).toBe("sent");
      expect(bRow?.threadId).toBe(aRfc);
      const bRfc = bRow?.rfcMessageId as string;
      vi.advanceTimersByTime(2 * DAY);
      expect((await cleanup(DAY, true)).more).toBe(false);
      expect(await rows(inComponent, "messages")).toHaveLength(0);

      const c = await message(await enqueue({ inReplyTo: bRfc }));
      // Before the purge this would have been `[A, B]` and A's thread.
      expect(c?.references).toEqual([bRfc]);
      expect(c?.threadId).toBe(bRfc);
      await expect(enqueue({ inReplyTo: b })).rejects.toThrow(
        /no such message/,
      );
    });

    test("a young reply keeps its thread after the root is purged", async () => {
      const { inComponent, cleanup, enqueue, drain, message } = await sending();
      const a = await enqueue();
      await drain();
      const aRfc = (await message(a))?.rfcMessageId;
      vi.advanceTimersByTime(2 * DAY);
      const b = await enqueue({ inReplyTo: a });
      await drain();
      expect((await cleanup(DAY, true)).more).toBe(false);
      expect(await ids(inComponent, "messages")).toEqual([b]);
      const c = await message(await enqueue({ inReplyTo: b }));
      expect(c?.threadId).toBe(aRfc);
    });

    test("a late event for a purged message becomes an orphan that a later purge removes", async () => {
      const { t, email, inComponent, cleanup, enqueue, drain, message } =
        await sending();
      const a = await enqueue();
      await drain();
      const providerId = (await message(a))?.providerId;
      expect(providerId).toEqual(expect.any(String));
      vi.advanceTimersByTime(2 * DAY);
      expect((await cleanup(DAY, true)).more).toBe(false);
      expect(await rows(inComponent, "messages")).toHaveLength(0);

      await t.run(async (ctx) => {
        await ctx.runMutation(
          (email as unknown as { events: { apply: never } }).events.apply,
          {
            provider: "resend",
            events: [
              {
                providerId,
                providerEventId: "late-1",
                type: "delivered",
                at: Date.now(),
                recipients: ["a@example.org"],
                recipientsNamed: true,
              },
            ],
          } as never,
        );
      });
      const events = await rows(inComponent, "events");
      expect(events).toHaveLength(1);
      expect(events[0]?.orphan).toBe(true);
      expect(events[0]?.messageId).toBeUndefined();

      vi.advanceTimersByTime(2 * DAY);
      expect(await cleanup(DAY, true)).toEqual({ removed: 0, more: false });
      expect(await rows(inComponent, "events")).toHaveLength(0);
    });

    test("repeated calls drain with more", async () => {
      const { inComponent, cleanup } = await setup(QUARTER);
      await inComponent(async (ctx) => {
        for (let i = 0; i < 350; i++) {
          const id = await insertMessage(ctx, {
            status: "sent",
            bodiesPurgedAt: 1,
          });
          await ctx.db.insert("events", event(id));
        }
      });
      vi.advanceTimersByTime(2 * DAY);
      expect(await cleanup(DAY, true)).toEqual({ removed: 0, more: true });
      const left = (await rows(inComponent, "messages")).length;
      expect(left).toBeGreaterThan(0);
      expect(left).toBeLessThan(350);
      // A message goes with its events.
      expect(await rows(inComponent, "events")).toHaveLength(left);
      expect(await cleanup(DAY, true)).toEqual({ removed: 0, more: false });
      expect(await rows(inComponent, "messages")).toHaveLength(0);
      expect(await rows(inComponent, "events")).toHaveLength(0);
    });

    test("repeated calls drain with more: a message with more events than one call deletes", async () => {
      const { inComponent, cleanup } = await setup(QUARTER);
      const id = await inComponent((ctx) =>
        insertMessage(ctx, { status: "sent", bodiesPurgedAt: 1 }),
      );
      for (let i = 0; i < 2; i++) {
        await inComponent(async (ctx) => {
          for (let j = 0; j < 500; j++) {
            await ctx.db.insert("events", event(id));
          }
        });
      }
      vi.advanceTimersByTime(2 * DAY);
      expect(await cleanup(DAY, true)).toEqual({ removed: 0, more: true });
      // The events deleted so far stay deleted; the row waits for the rest.
      expect(await rows(inComponent, "messages")).toHaveLength(1);
      const left = (await rows(inComponent, "events")).length;
      expect(left).toBeGreaterThan(0);
      expect(left).toBeLessThan(1000);
      expect(await cleanup(DAY, true)).toEqual({ removed: 0, more: false });
      expect(await rows(inComponent, "messages")).toHaveLength(0);
      expect(await rows(inComponent, "events")).toHaveLength(0);
    });

    describe("the limits of one transaction", () => {
      const HTML_AND_TEXT = 2;
      /** Seeds in several transactions, since the limits hold there too. */
      const seed = async (
        inComponent: InComponentFn,
        count: number,
        one: (ctx: Ctx) => Promise<unknown>,
      ) => {
        for (let i = 0; i < count; i += 10) {
          await inComponent(async (ctx) => {
            for (let j = i; j < Math.min(count, i + 10); j++) await one(ctx);
          });
        }
      };
      const seedOrphans = (inComponent: InComponentFn, count: number) =>
        seed(inComponent, count, (ctx) =>
          ctx.db.insert("events", orphan("late")),
        );
      const message = async (
        ctx: Ctx,
        with_: { attachments?: number; events?: number },
        over: Record<string, unknown> = {},
      ) => {
        const id = await insertMessage(
          ctx,
          {
            status: "delivered",
            htmlStorageId: await ctx.storage.store(new Blob(["<p>h</p>"])),
            ...over,
          },
          true,
        );
        for (let i = 0; i < (with_.attachments ?? 0); i++) {
          await attach(ctx, id);
        }
        for (let i = 0; i < (with_.events ?? 0); i++) {
          await ctx.db.insert("events", event(id));
        }
        return id;
      };
      const drain = async (
        call: () => Promise<{ removed: number; more: boolean }>,
      ) => {
        const calls: { removed: number; more: boolean }[] = [];
        do {
          calls.push(await call());
          expect(calls.length).toBeLessThan(50);
        } while (calls.at(-1)?.more);
        return {
          calls: calls.length,
          removed: calls.reduce((sum, c) => sum + c.removed, 0),
        };
      };
      const orphans = async (inComponent: InComponentFn) =>
        (await rows(inComponent, "events")).filter((r) => r.orphan).length;

      test("messages with files and many orphans: each call keeps its work, and the calls end", async () => {
        const { inComponent, cleanup } = await setup(QUARTER);
        await seed(inComponent, 60, (ctx) => message(ctx, { attachments: 4 }));
        await seedOrphans(inComponent, 800);
        vi.advanceTimersByTime(2 * DAY);
        const { calls, removed } = await drain(() =>
          cleanup(DAY, undefined, DAY),
        );
        expect(calls).toBeGreaterThan(1);
        expect(removed).toBe(60 * (4 + HTML_AND_TEXT));
        expect(await files(inComponent)).toBe(0);
        expect(await rows(inComponent, "attachments")).toHaveLength(0);
        expect(await rows(inComponent, "events")).toHaveLength(0);
        expect(await rows(inComponent, "messages")).toHaveLength(60);
      });

      test("a purge of messages, their events and orphans: the same", async () => {
        const { inComponent, cleanup } = await setup(QUARTER);
        await seed(inComponent, 30, (ctx) =>
          message(ctx, { attachments: 10, events: 3 }),
        );
        await seedOrphans(inComponent, 900);
        vi.advanceTimersByTime(2 * DAY);
        const { calls, removed } = await drain(() => cleanup(DAY, true));
        expect(calls).toBeGreaterThan(1);
        expect(removed).toBe(30 * (10 + HTML_AND_TEXT));
        for (const table of ["messages", "attachments", "events"]) {
          expect(await rows(inComponent, table)).toHaveLength(0);
        }
        expect(await files(inComponent)).toBe(0);
      });

      test("large events stay within the bytes a transaction may read", async () => {
        const { inComponent, cleanup } = await setup(true);
        // 16 KB each: 600 of them, read and then deleted, pass 16 MiB.
        const recipients = Array.from({ length: 50 }, () => "a".repeat(320));
        await seed(inComponent, 600, (ctx) =>
          ctx.db.insert("events", { ...orphan("late"), recipients }),
        );
        vi.advanceTimersByTime(2 * DAY);
        const { calls } = await drain(() => cleanup(DAY, undefined, DAY));
        expect(calls).toBeGreaterThan(1);
        expect(await rows(inComponent, "events")).toHaveLength(0);
      });

      test("what the calling mutation has already read counts", async () => {
        const { t, email, inComponent } = await setup(QUARTER);
        await seed(inComponent, 60, (ctx) => message(ctx, { attachments: 4 }));
        vi.advanceTimersByTime(2 * DAY);
        const result = await t.run(async (ctx) => {
          for (let i = 0; i < 600; i++) {
            await ctx.db.system.query("_storage").first();
          }
          return await ctx.runMutation(email.cleanup.run, { olderThanMs: DAY });
        });
        expect(result.more).toBe(true);
        expect(result.removed).toBeGreaterThan(0);
        expect(await files(inComponent)).toBe(60 * 6 - result.removed);
      });

      test("a message's files go together or wait together", async () => {
        const { inComponent, cleanup } = await setup(QUARTER);
        await seed(inComponent, 8, (ctx) => message(ctx, { attachments: 90 }));
        vi.advanceTimersByTime(2 * DAY);
        let calls = 0;
        let more = true;
        while (more) {
          calls += 1;
          more = (await cleanup(DAY)).more;
          const left = await rows(inComponent, "attachments");
          for (const m of await rows(inComponent, "messages")) {
            expect(left.filter((a) => a.messageId === m._id)).toHaveLength(
              m.bodiesPurgedAt === undefined ? 90 : 0,
            );
          }
        }
        expect(calls).toBeGreaterThan(1);
        expect(await files(inComponent)).toBe(0);
      });

      /** Every stored file is used by a row, and every row's file is stored. */
      const expectFilesMatchRows = async (inComponent: InComponentFn) => {
        const stored = (
          (await inComponent((ctx) =>
            ctx.db.system.query("_storage").collect(),
          )) as Row[]
        ).map((f) => f._id);
        const used = [
          ...(await rows(inComponent, "attachments")).map((r) => r.storageId),
          ...(await rows(inComponent, "messages")).flatMap((r) => [
            r.htmlStorageId,
            r.textStorageId,
          ]),
          ...(await rows(inComponent, "inbound")).map((r) => r.rawStorageId),
        ].filter((id) => id !== undefined);
        expect([...new Set(used)].sort()).toEqual(stored.sort());
      };
      /** An inbound message the app has handled, with its row and raw MIME. */
      const handledInbound = async (
        ctx: Ctx,
        with_: { attachments?: number; events?: number } = {},
      ) => {
        const id = await message(ctx, with_, {
          direction: "inbound",
          status: "received",
        });
        const row = await ctx.db.insert("inbound", {
          provider: "raw",
          state: "handled",
          messageId: id,
          rawStorageId: await ctx.storage.store(new Blob(["raw"])),
        });
        await link(ctx, id, row);
        return id;
      };
      /** One of each kind of work. */
      const seedEveryKind = async (inComponent: InComponentFn) => {
        await seed(inComponent, 3, (ctx) =>
          message(ctx, { attachments: 3, events: 3 }),
        );
        await seed(inComponent, 3, (ctx) =>
          handledInbound(ctx, { attachments: 3, events: 1 }),
        );
        await seed(inComponent, 3, async (ctx) =>
          ctx.db.insert("attachments", {
            storageId: await ctx.storage.store(new Blob(["loose"])),
            filename: "a.txt",
            contentType: "text/plain",
            size: 5,
            disposition: "attachment",
          }),
        );
        await seedOrphans(inComponent, 3);
      };
      const NOTHING = { removed: 0, more: true };
      const DONE = { removed: 0, more: false };

      test("a caller with less than half its bytes left gets the work done, and an honest answer", async () => {
        // As if the caller had read 7.6 of 16 MiB.
        const { inComponent, cleanup } = await setup({ bytesRead: 8.4 * MIB });
        expect(await cleanup(DAY, true, DAY)).toEqual(DONE);
        await seedOrphans(inComponent, 3);
        vi.advanceTimersByTime(2 * DAY);
        expect(await cleanup(DAY, undefined, DAY)).toEqual(DONE);
        expect(await orphans(inComponent)).toBe(0);
      });

      test.each([
        ["index reads", { databaseQueries: 285, documentsWritten: 285 }],
        ["bytes read", { bytesRead: 2.1 * MIB }],
        ["bytes written", { bytesWritten: 2.1 * MIB }],
      ])(
        "a caller with few %s left makes progress in every call",
        async (_, limits) => {
          for (const purge of [false, true]) {
            const { inComponent, cleanup } = await setup(limits);
            await seedEveryKind(inComponent);
            vi.advanceTimersByTime(2 * DAY);
            const left = async () =>
              (await files(inComponent)) +
              (await rows(inComponent, "events")).length +
              (await rows(inComponent, "messages")).length;
            let more = true;
            let before = await left();
            while (more) {
              more = (await cleanup(DAY, purge, DAY)).more;
              await expectFilesMatchRows(inComponent);
              const now = await left();
              if (more) expect(now).toBeLessThan(before);
              before = now;
            }
            expect(await files(inComponent)).toBe(0);
            expect(await orphans(inComponent)).toBe(0);
            expect(await rows(inComponent, "messages")).toHaveLength(
              purge ? 0 : 6,
            );
          }
        },
      );

      test.each([
        ["index reads", { databaseQueries: 250, documentsWritten: 250 }],
        ["bytes written", { bytesWritten: MIB }],
      ])(
        "a caller with next to no %s left gets nothing deleted, and more only for work",
        async (_, limits) => {
          const { inComponent, cleanup } = await setup(limits);
          expect(await cleanup(DAY, true, DAY)).toEqual(DONE);
          await seedEveryKind(inComponent);
          const before = await files(inComponent);
          vi.advanceTimersByTime(2 * DAY);
          expect(await cleanup(DAY, true, DAY)).toEqual(NOTHING);
          expect(await cleanup(DAY)).toEqual(NOTHING);
          expect(await files(inComponent)).toBe(before);
          expect(await orphans(inComponent)).toBe(3);
        },
      );

      test("a caller with no room even to look is told to call again", async () => {
        for (const [limit, left] of [
          ["databaseQueries", 10],
          ["bytesRead", MIB],
        ] as const) {
          const { cleanup } = await setup({ [limit]: left });
          expect(await cleanup(DAY, true, DAY)).toEqual(NOTHING);
        }
      });

      test("rows as large as Convex allows go, from a caller with 7 MiB left", async () => {
        const { inComponent, cleanup } = await setup({
          bytesRead: 7 * MIB,
          bytesWritten: 7 * MIB,
        });
        const long = "x".repeat(MIB - 2000);
        await seedOrphans(inComponent, 1);
        for (let i = 0; i < 2; i++) {
          await inComponent((ctx) =>
            ctx.db.insert("events", { ...orphan("late"), detail: long }),
          );
          await inComponent((ctx) => message(ctx, {}, { subject: long }));
          await inComponent(async (ctx) => {
            const id = await message(
              ctx,
              {},
              { direction: "inbound", status: "received", subject: long },
            );
            await link(
              ctx,
              id,
              await ctx.db.insert("inbound", {
                provider: "raw",
                state: "handled",
                messageId: id,
                source: long,
              }),
            );
          });
        }
        vi.advanceTimersByTime(2 * DAY);
        await drain(() => cleanup(DAY, undefined, DAY));
        expect(await files(inComponent)).toBe(0);
        await drain(() => cleanup(DAY, true));
        for (const table of ["messages", "inbound", "events"]) {
          expect(await rows(inComponent, table)).toHaveLength(0);
        }
      });

      test.each([[false], [true]])(
        "a message too large for one call goes over several, and holds nothing back (purge: %s)",
        async (purge) => {
          const { inComponent, cleanup } = await setup(QUARTER);
          const giant = await inComponent((ctx) => message(ctx, {}));
          await seed(inComponent, 600, (ctx) => attach(ctx, giant));
          await seed(inComponent, 5, (ctx) => message(ctx, { attachments: 2 }));
          // A later status, and other kinds.
          await seed(inComponent, 5, (ctx) =>
            message(ctx, { attachments: 2 }, { status: "rejected" }),
          );
          await seed(inComponent, 5, (ctx) => handledInbound(ctx));
          vi.advanceTimersByTime(2 * DAY);
          let removed = 0;
          let calls = 0;
          let more = true;
          while (more) {
            const call = await cleanup(DAY, purge);
            expect(call.removed).toBeGreaterThan(0);
            removed += call.removed;
            more = call.more;
            calls += 1;
            await expectFilesMatchRows(inComponent);
            const left = await rows(inComponent, "attachments");
            const mine = left.filter((a) => a.messageId === giant).length;
            const row = (await rows(inComponent, "messages")).find(
              (m) => m._id === giant,
            );
            // Its row and bodies stay until the last of its attachments.
            if (mine > 0) expect(row?.htmlStorageId).toBeDefined();
            else expect(row?.htmlStorageId).toBeUndefined();
          }
          expect(calls).toBeGreaterThan(1);
          expect(removed).toBe(600 + 2 + 10 * 4 + 5 * 3);
          expect(await files(inComponent)).toBe(0);
          expect(await rows(inComponent, "attachments")).toHaveLength(0);
          expect(await rows(inComponent, "messages")).toHaveLength(
            purge ? 0 : 16,
          );
        },
      );

      test("a message too large for one call goes, a part a day, beside a day's orphans", async () => {
        const { inComponent, cleanup } = await setup(QUARTER);
        const giant = await inComponent((ctx) => message(ctx, {}));
        await seed(inComponent, 600, (ctx) => attach(ctx, giant));
        for (let day = 0; day < 6; day++) {
          await seedOrphans(inComponent, 300);
          vi.advanceTimersByTime(2 * DAY);
          const before = await files(inComponent);
          // One call a day, whatever it reports.
          await cleanup(DAY, undefined, DAY);
          if (before > 0) expect(await files(inComponent)).toBeLessThan(before);
        }
        expect(await files(inComponent)).toBe(0);
      });

      test.each([[false], [true]])(
        "received mail too large for one call can't be forwarded in part (purge: %s)",
        async (purge) => {
          const { t, email, config, inComponent, cleanup } =
            await setup(QUARTER);
          const giant = await inComponent((ctx) => handledInbound(ctx));
          await seed(inComponent, 600, (ctx) => attach(ctx, giant));
          vi.advanceTimersByTime(2 * DAY);
          const forward = () =>
            t.run(async (ctx) =>
              ctx.runMutation(email.forward.enqueue, {
                config,
                forward: {
                  inbound: giant,
                  from: "me@example.com",
                  to: "a@example.org",
                },
              } as never),
            );
          expect((await cleanup(DAY, purge)).more).toBe(true);
          const left = (await rows(inComponent, "attachments")).length;
          expect(left).toBeGreaterThan(0);
          expect(left).toBeLessThan(600);
          await expectFilesMatchRows(inComponent);
          await expect(forward()).rejects.toThrow(
            "forward: the original's body was removed by cleanup",
          );
          // The row still leads the next call to it.
          expect((await rows(inComponent, "inbound"))[0]).toMatchObject({
            rawStorageId: expect.any(String),
          });
          await drain(() => cleanup(DAY, purge));
          expect(await files(inComponent)).toBe(0);
          expect(await rows(inComponent, "attachments")).toHaveLength(0);
          expect(await rows(inComponent, "messages")).toHaveLength(
            purge ? 0 : 1,
          );
        },
      );

      test.each([[false], [true]])(
        "a failed message too large for one call can't be sent again in part (purge: %s)",
        async (purge) => {
          const { t, email, inComponent, cleanup } = await setup(QUARTER);
          const giant = await inComponent((ctx) =>
            message(ctx, {}, { status: "failed" }),
          );
          await seed(inComponent, 600, (ctx) => attach(ctx, giant));
          vi.advanceTimersByTime(2 * DAY);
          const retry = (force: boolean) =>
            t.run(async (ctx) =>
              ctx.runMutation(email.send.retry, {
                messageId: giant,
                force,
              } as never),
            );
          expect((await cleanup(DAY, purge)).more).toBe(true);
          const left = (await rows(inComponent, "attachments")).length;
          expect(left).toBeGreaterThan(0);
          expect(left).toBeLessThan(600);
          for (const force of [false, true]) {
            await expect(retry(force)).rejects.toThrow(
              "retrySend: the message's body was removed by cleanup",
            );
          }
          expect((await rows(inComponent, "messages"))[0]).toMatchObject({
            status: "failed",
            bodiesPurging: true,
          });
          await drain(() => cleanup(DAY, purge));
          expect(await files(inComponent)).toBe(0);
          expect(await rows(inComponent, "attachments")).toHaveLength(0);
          const after = await rows(inComponent, "messages");
          expect(after).toHaveLength(purge ? 0 : 1);
          if (!purge) {
            // The mark goes with the last part; what is left is refused too.
            expect(after[0]).not.toHaveProperty("bodiesPurging");
            await expect(retry(true)).rejects.toThrow(
              "retrySend: the message's body was removed by cleanup",
            );
          }
        },
      );

      test("a day's orphans as large as a call never hold the purge back", async () => {
        const { inComponent, cleanup } = await setup(QUARTER);
        await seed(inComponent, 60, (ctx) => message(ctx, { events: 5 }));
        for (let day = 0; day < 6; day++) {
          await seedOrphans(inComponent, 1000);
          vi.advanceTimersByTime(2 * DAY);
          const before = await orphans(inComponent);
          // One call a day, whatever it reports.
          await cleanup(DAY, true, DAY);
          expect(await orphans(inComponent)).toBeLessThan(before);
        }
        expect(await rows(inComponent, "messages")).toHaveLength(0);
      });

      test("a backlog of messages never holds the orphans back", async () => {
        const { inComponent, cleanup } = await setup(QUARTER);
        await seed(inComponent, 400, (ctx) => message(ctx, { events: 2 }));
        await seedOrphans(inComponent, 100);
        vi.advanceTimersByTime(2 * DAY);
        expect((await cleanup(DAY, true)).more).toBe(true);
        expect(await orphans(inComponent)).toBe(0);
        expect((await rows(inComponent, "messages")).length).toBeGreaterThan(0);
      });

      test("orphans take what is left once nothing else is waiting", async () => {
        const { inComponent, cleanup } = await setup(QUARTER);
        await seed(inComponent, 1, (ctx) => message(ctx, { events: 2 }));
        await seedOrphans(inComponent, 1000);
        vi.advanceTimersByTime(2 * DAY);
        expect((await cleanup(DAY, true)).more).toBe(true);
        expect(await rows(inComponent, "messages")).toHaveLength(0);
        // Well past any share: most of what the call could do.
        expect(await orphans(inComponent)).toBeLessThan(500);
      });

      describe("what one call does, however much is due", () => {
        /** One call from a mutation that says which reads it made in all. */
        const counted = (
          { t, email }: Awaited<ReturnType<typeof setup>>,
          args: { purge?: boolean; orphanedEventsOlderThanMs?: number } = {},
        ) =>
          t.run(async (ctx) => {
            const { more } = await ctx.runMutation(email.cleanup.run, {
              olderThanMs: DAY,
              ...args,
            });
            const used = await ctx.meta.getTransactionMetrics();
            return { more, lookups: used.databaseQueries.used };
          });
        const insertMany = (
          inComponent: InComponentFn,
          count: number,
          one: (ctx: Ctx, i: number) => Promise<unknown>,
        ) =>
          inComponent(async (ctx) => {
            for (let i = 0; i < count; i++) await one(ctx, i);
          });

        test.each([[false], [true]])(
          "at most 200 messages, each list read once (purge: %s)",
          async (purge) => {
            const s = await setup();
            await insertMany(s.inComponent, 450, (ctx, i) =>
              insertMessage(ctx, { status: i % 2 ? "sent" : "delivered" }),
            );
            vi.advanceTimersByTime(2 * DAY);
            const due = async () =>
              (await rows(s.inComponent, "messages")).filter(
                (m) => m.bodiesPurgedAt === undefined,
              ).length;
            for (const left of [250, 50, 0]) {
              const { more, lookups } = await counted(s, { purge });
              expect(await due()).toBe(left);
              expect(more).toBe(left > 0);
              // For each message its attachments, and its events in a purge,
              // which can come to it twice. Then one for each list of messages.
              // Looking for each next message would be one more for each.
              expect(lookups).toBeLessThan((purge ? 3 : 1) * 200 + 30);
            }
            expect(await rows(s.inComponent, "messages")).toHaveLength(
              purge ? 0 : 450,
            );
          },
        );

        test.each([[false], [true]])(
          "at most 200 received messages (purge: %s)",
          async (purge) => {
            const s = await setup();
            await insertMany(s.inComponent, 250, (ctx) =>
              ctx.db.insert("inbound", { provider: "raw", state: "handled" }),
            );
            vi.advanceTimersByTime(2 * DAY);
            for (const left of [50, 0]) {
              const { more, lookups } = await counted(s, { purge });
              const due = (await rows(s.inComponent, "inbound")).filter(
                (r) => r.purgedAt === undefined,
              );
              expect(due).toHaveLength(left);
              expect(more).toBe(left > 0);
              expect(lookups).toBeLessThan(30);
            }
          },
        );

        test("a message's events and the orphans are each read once", async () => {
          const s = await setup();
          const id = await s.inComponent((ctx) =>
            insertMessage(ctx, { status: "sent" }),
          );
          await insertMany(s.inComponent, 600, (ctx) =>
            ctx.db.insert("events", event(id)),
          );
          await insertMany(s.inComponent, 600, (ctx) =>
            ctx.db.insert("events", orphan("late")),
          );
          vi.advanceTimersByTime(2 * DAY);
          const { more, lookups } = await counted(s, { purge: true });
          expect(more).toBe(false);
          expect(await rows(s.inComponent, "events")).toHaveLength(0);
          expect(await rows(s.inComponent, "messages")).toHaveLength(0);
          // One for each list, whatever is in it: 1,200 events are 24 steps.
          expect(lookups).toBeLessThan(40);
        });

        test("attachments never linked to a message are read once", async () => {
          const s = await setup();
          await seed(s.inComponent, 300, async (ctx) =>
            ctx.db.insert("attachments", {
              storageId: await ctx.storage.store(new Blob(["loose"])),
              filename: "a.txt",
              contentType: "text/plain",
              size: 5,
              disposition: "attachment",
            }),
          );
          vi.advanceTimersByTime(2 * DAY);
          const { more, lookups } = await counted(s);
          expect(more).toBe(false);
          expect(await rows(s.inComponent, "attachments")).toHaveLength(0);
          // For each, whether another row uses its file. Then one for each list:
          // looking again in each step would be 18 more.
          expect(lookups).toBeLessThan(300 + 15);
        });

        test("a message with more attachments than a call deletes never waits for a call with more room", async () => {
          const { inComponent, cleanup } = await setup();
          const giant = await inComponent((ctx) => message(ctx, {}));
          await seed(inComponent, 700, (ctx) => attach(ctx, giant));
          // Goes first, so the message is never the first thing in the call.
          await seedOrphans(inComponent, 1);
          vi.advanceTimersByTime(2 * DAY);
          const first = await cleanup(DAY, undefined, DAY);
          expect(first.removed).toBeGreaterThan(0);
        });

        test("about 2,000 reads, when the transaction allows twice as many", async () => {
          // Here only a delete's write is counted, not its read.
          const s = await setup({ documentsWritten: 4096 });
          await seed(s.inComponent, 2300, (ctx) =>
            ctx.db.insert("events", orphan("late")),
          );
          vi.advanceTimersByTime(2 * DAY);
          const calls = [await counted(s, { purge: true })];
          const left = await orphans(s.inComponent);
          expect(left).toBeGreaterThanOrEqual(300);
          expect(left).toBeLessThan(450);
          calls.push(await counted(s, { purge: true }));
          expect(calls.map((c) => c.more)).toEqual([true, false]);
          expect(await orphans(s.inComponent)).toBe(0);
        });
      });

      test("the first message found gets forward when looking for it has used up its room", async () => {
        // As little as a caller may leave, and a message that is found last:
        // its attachments would fit, had nothing been read before it.
        const { inComponent, cleanup } = await setup({ databaseQueries: 302 });
        await inComponent((ctx) =>
          message(
            ctx,
            { attachments: 6 },
            { status: "rejected", updatedAt: Date.now() + 9 * DAY },
          ),
        );
        vi.advanceTimersByTime(2 * DAY);
        await drain(async () => {
          const call = await cleanup(DAY, true, DAY);
          expect(call.removed).toBeGreaterThan(0);
          return call;
        });
        expect(await files(inComponent)).toBe(0);
      });

      test("large messages that both passes of a purge meet stay within the bytes", async () => {
        const { inComponent, cleanup } = await setup(true);
        // The last by age is the first by its last change, so the passes come
        // from both ends. When they meet, little is left, and the one for the
        // bodies still has the rows that the other deleted to pass over.
        for (let i = 0; i < 13; i++) {
          await inComponent((ctx) =>
            insertMessage(ctx, {
              status: "sent",
              updatedAt: 13 - i,
              subject: "x".repeat(MIB / 2),
            }),
          );
        }
        vi.advanceTimersByTime(2 * DAY);
        await drain(() => cleanup(DAY, true));
        expect(await rows(inComponent, "messages")).toHaveLength(0);
      });

      test("a message that goes while its files are taken in parts is no error", async () => {
        const { inComponent, cleanup } = await setup(QUARTER);
        await inComponent(async (ctx) => {
          // The first by age, so its files are the first to go, and the last by
          // its last change, so the purge begins with the other message.
          const first = await insertMessage(ctx, {
            status: "sent",
            updatedAt: 1,
          });
          const other = await insertMessage(ctx, { status: "sent" });
          // More than a turn of the purge.
          for (let i = 0; i < 120; i++) {
            await ctx.db.insert("events", event(other));
          }
          // More than a call has room for, if each had a file of its own. They
          // share one, so the rest of them fit when the purge comes to them.
          const storageId = await ctx.storage.store(new Blob(["file"]));
          for (let i = 0; i < 300; i++) {
            await ctx.db.insert("attachments", {
              messageId: first,
              storageId,
              filename: "a.txt",
              contentType: "text/plain",
              size: 4,
              disposition: "attachment",
            });
          }
        });
        vi.advanceTimersByTime(2 * DAY);
        expect(await cleanup(DAY, true)).toEqual({ removed: 1, more: false });
        for (const table of ["messages", "attachments", "events"]) {
          expect(await rows(inComponent, table)).toHaveLength(0);
        }
      });

      test("every kind of clean-up moves in one call", async () => {
        const { inComponent, cleanup } = await setup(QUARTER);
        // Kept by the purge, since they changed after the cut-off. Their status
        // comes first, so the first bodies to go are theirs.
        await seed(inComponent, 100, (ctx) =>
          message(
            ctx,
            { attachments: 1 },
            { status: "test", updatedAt: Date.now() + 9 * DAY },
          ),
        );
        await seed(inComponent, 100, (ctx) =>
          message(ctx, { attachments: 1, events: 1 }, { status: "sent" }),
        );
        await seed(inComponent, 200, async (ctx) =>
          ctx.db.insert("inbound", {
            provider: "raw",
            state: "handled",
            rawStorageId: await ctx.storage.store(new Blob(["raw"])),
          }),
        );
        await seed(inComponent, 200, async (ctx) =>
          ctx.db.insert("attachments", {
            storageId: await ctx.storage.store(new Blob(["loose"])),
            filename: "a.txt",
            contentType: "text/plain",
            size: 5,
            disposition: "attachment",
          }),
        );
        await seedOrphans(inComponent, 800);
        vi.advanceTimersByTime(2 * DAY);
        expect((await cleanup(DAY, true)).more).toBe(true);
        const messages = await rows(inComponent, "messages");
        const kept = messages.filter((m) => m.status === "test");
        expect(kept).toHaveLength(100);
        expect(kept.some((m) => m.bodiesPurgedAt !== undefined)).toBe(true);
        expect(messages.length - kept.length).toBeLessThan(100);
        expect((await rows(inComponent, "inbound")).length).toBeLessThan(200);
        const loose = (await rows(inComponent, "attachments")).filter(
          (a) => a.messageId === undefined,
        );
        expect(loose.length).toBeLessThan(200);
        expect(await orphans(inComponent)).toBeLessThan(800);
        await drain(() => cleanup(DAY, true));
        expect(await rows(inComponent, "messages")).toHaveLength(100);
        expect(await files(inComponent)).toBe(0);
        expect(await orphans(inComponent)).toBe(0);
      });
    });

    describe("orphanedEventsOlderThanMs", () => {
      const YEAR = 365 * DAY;
      const insertOrphans = (inComponent: InComponentFn, count: number) =>
        inComponent(async (ctx) => {
          for (let i = 0; i < count; i++) {
            await ctx.db.insert("events", orphan(`o${i}`));
          }
        });

      test("an orphan event past its own age goes while an old message stays", async () => {
        const { inComponent, cleanup } = await setup();
        const id = await inComponent(async (ctx) => {
          const id = await insertMessage(ctx, { status: "delivered" }, true);
          await ctx.db.insert("events", event(id));
          await ctx.db.insert("events", orphan("gone"));
          return id;
        });
        vi.advanceTimersByTime(2 * DAY);
        expect(await cleanup(YEAR, undefined, DAY)).toEqual({
          removed: 0,
          more: false,
        });
        expect(await ids(inComponent, "messages")).toEqual([id]);
        expect(await files(inComponent)).toBe(1);
        // The message keeps its own event, just as old as the orphan.
        expect(
          (await rows(inComponent, "events")).map((r) => r.messageId),
        ).toEqual([id]);
      });

      test("without the option nothing changes", async () => {
        const { inComponent, cleanup } = await setup();
        await insertOrphans(inComponent, 1);
        vi.advanceTimersByTime(2 * DAY);
        expect(await cleanup(DAY)).toEqual({ removed: 0, more: false });
        expect(await cleanup(YEAR, true)).toEqual({ removed: 0, more: false });
        expect(await rows(inComponent, "events")).toHaveLength(1);
        expect(await cleanup(DAY, true)).toEqual({ removed: 0, more: false });
        expect(await rows(inComponent, "events")).toHaveLength(0);
      });

      test("an orphan too young stays", async () => {
        const { inComponent, cleanup } = await setup();
        await insertOrphans(inComponent, 1);
        vi.advanceTimersByTime(DAY / 2);
        expect(await cleanup(0, undefined, DAY)).toEqual({
          removed: 0,
          more: false,
        });
        expect(await rows(inComponent, "events")).toHaveLength(1);
      });

      test("with purge the shorter of the two ages applies to orphans", async () => {
        const { inComponent, cleanup } = await setup();
        await insertOrphans(inComponent, 1);
        vi.advanceTimersByTime(2 * DAY);
        expect(await cleanup(DAY, true, YEAR)).toEqual({
          removed: 0,
          more: false,
        });
        expect(await rows(inComponent, "events")).toHaveLength(0);

        await insertOrphans(inComponent, 1);
        vi.advanceTimersByTime(2 * DAY);
        expect(await cleanup(YEAR, true, DAY)).toEqual({
          removed: 0,
          more: false,
        });
        expect(await rows(inComponent, "events")).toHaveLength(0);
      });

      test("orphans of every tenant go", async () => {
        const { inComponent, cleanup } = await setup();
        await inComponent(async (ctx) => {
          await ctx.db.insert("events", { ...orphan("a"), tenant: "t1" });
          await ctx.db.insert("events", { ...orphan("b"), tenant: "t2" });
          await ctx.db.insert("events", orphan("c"));
        });
        vi.advanceTimersByTime(2 * DAY);
        expect(await cleanup(YEAR, undefined, DAY)).toEqual({
          removed: 0,
          more: false,
        });
        expect(await rows(inComponent, "events")).toHaveLength(0);
      });

      test("more is true while old orphans remain, and false once they are gone", async () => {
        const { inComponent, cleanup } = await setup(QUARTER);
        await insertOrphans(inComponent, 900);
        vi.advanceTimersByTime(2 * DAY);
        await insertOrphans(inComponent, 1);
        expect(await cleanup(YEAR, undefined, DAY)).toEqual({
          removed: 0,
          more: true,
        });
        const left = (await rows(inComponent, "events")).length;
        expect(left).toBeGreaterThan(1);
        expect(left).toBeLessThan(901);
        expect(await cleanup(YEAR, undefined, DAY)).toEqual({
          removed: 0,
          more: false,
        });
        expect(await rows(inComponent, "events")).toHaveLength(1);
      });

      test("old orphans go even when the messages fill the call", async () => {
        const { inComponent, cleanup } = await setup(QUARTER);
        await inComponent(async (ctx) => {
          for (let i = 0; i < 900; i++) {
            await insertMessage(ctx, { status: "sent" });
          }
        });
        await insertOrphans(inComponent, 1);
        vi.advanceTimersByTime(2 * DAY);
        expect(await cleanup(DAY, undefined, DAY)).toEqual({
          removed: 0,
          more: true,
        });
        expect(await rows(inComponent, "events")).toHaveLength(0);
      });

      test("orphans and a purge share a call, and the calls end", async () => {
        const { inComponent, cleanup } = await setup(QUARTER);
        const id = await inComponent(async (ctx) => {
          const id = await insertMessage(ctx, {
            status: "sent",
            bodiesPurgedAt: 1,
          });
          for (let i = 0; i < 600; i++) {
            await ctx.db.insert("events", event(id));
          }
          return id;
        });
        await insertOrphans(inComponent, 600);
        vi.advanceTimersByTime(2 * DAY);
        expect(await cleanup(DAY, true, DAY)).toEqual({
          removed: 0,
          more: true,
        });
        // Neither waited for the other.
        const left = await rows(inComponent, "events");
        const own = left.filter((r) => r.messageId === id).length;
        expect(own).toBeGreaterThan(0);
        expect(own).toBeLessThan(600);
        expect(left.length - own).toBeGreaterThan(0);
        expect(left.length - own).toBeLessThan(600);
        expect(await cleanup(DAY, true, DAY)).toEqual({
          removed: 0,
          more: false,
        });
        expect(await rows(inComponent, "messages")).toHaveLength(0);
        expect(await rows(inComponent, "events")).toHaveLength(0);
      });

      test("an early event reaches its message when the age is longer than the wait, and is lost when it is not", async () => {
        for (const [age, status] of [
          [DAY, "delivered"],
          [0, "sent"],
        ] as const) {
          const { inComponent, cleanup, enqueue, drain, message } =
            await sending();
          const a = await enqueue();
          // Stored before the send has recorded its provider id.
          await inComponent((ctx) =>
            ctx.db.insert("events", { ...orphan("fake-1"), recipients: [] }),
          );
          // Moves the clock without starting the queued send.
          vi.setSystemTime(Date.now() + 1000);
          await cleanup(YEAR, undefined, age);
          await drain();
          expect(await message(a)).toMatchObject({
            providerId: "fake-1",
            status,
          });
        }
      });

      test("an age that is not a non-negative number is refused", async () => {
        const { inComponent, cleanup } = await setup();
        await insertOrphans(inComponent, 1);
        vi.advanceTimersByTime(2 * DAY);
        for (const age of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
          await expect(cleanup(DAY, true, age)).rejects.toThrow(
            "orphanedEventsOlderThanMs must be a non-negative number",
          );
        }
        expect(await rows(inComponent, "events")).toHaveLength(1);
      });
    });
  });
  describe("shared attachment blobs", () => {
    type InComponentFn = <T>(f: (ctx: Ctx) => Promise<T>) => Promise<T>;
    type Row = Record<string, unknown> & { _id: string };
    const table = async (inComponent: InComponentFn, name: string) =>
      (await inComponent((ctx) => ctx.db.query(name).collect())) as Row[];
    const files = async (inComponent: InComponentFn) =>
      (await inComponent((ctx) => ctx.db.system.query("_storage").collect()))
        .length;
    const attachOn = (ctx: Ctx, messageId: string, storageId: string) =>
      ctx.db.insert("attachments", {
        messageId,
        storageId,
        filename: "a.txt",
        contentType: "text/plain",
        size: 4,
        disposition: "attachment",
      });
    /** A sent message from the epoch with an attachment row on a fresh blob. */
    const oldWithBlob = (inComponent: InComponentFn) =>
      inComponent(async (ctx) => {
        const storageId = await ctx.storage.store(new Blob(["file"]));
        const first = await insertMessage(ctx, { status: "sent" });
        const firstRow = await attachOn(ctx, first, storageId);
        return { storageId, first, firstRow };
      });
    const addSecond = (inComponent: InComponentFn, storageId: string) =>
      inComponent(async (ctx) => {
        const second = await insertMessage(ctx, {
          status: "sent",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
        const secondRow = await attachOn(ctx, second, storageId);
        return { second, secondRow };
      });

    test("the body pass keeps a blob another attachment row still uses", async () => {
      const { inComponent, cleanup } = await setup();
      const a = await oldWithBlob(inComponent);
      vi.advanceTimersByTime(3 * DAY);
      const b = await addSecond(inComponent, a.storageId);
      // Only the first message is past the cut-off.
      expect(await cleanup(DAY)).toEqual({ removed: 0, more: false });
      const rows = await table(inComponent, "attachments");
      expect(rows.map((r) => r._id)).toEqual([b.secondRow]);
      expect(await files(inComponent)).toBe(1);
    });

    test("the blob goes with the last row that used it", async () => {
      const { inComponent, cleanup } = await setup();
      const a = await oldWithBlob(inComponent);
      vi.advanceTimersByTime(3 * DAY);
      await addSecond(inComponent, a.storageId);
      await cleanup(DAY);
      expect(await files(inComponent)).toBe(1);
      vi.advanceTimersByTime(3 * DAY);
      expect(await cleanup(DAY)).toEqual({ removed: 1, more: false });
      expect(await table(inComponent, "attachments")).toHaveLength(0);
      expect(await files(inComponent)).toBe(0);
    });

    test("purge keeps a shared blob", async () => {
      const { inComponent, cleanup } = await setup();
      const a = await oldWithBlob(inComponent);
      vi.advanceTimersByTime(3 * DAY);
      const b = await addSecond(inComponent, a.storageId);
      expect(await cleanup(DAY, true)).toEqual({ removed: 0, more: false });
      const messages = await table(inComponent, "messages");
      expect(messages.map((m) => m._id)).toEqual([b.second]);
      const rows = await table(inComponent, "attachments");
      expect(rows.map((r) => r._id)).toEqual([b.secondRow]);
      expect(await files(inComponent)).toBe(1);
    });
  });
});
