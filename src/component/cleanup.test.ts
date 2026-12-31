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

async function setup() {
  vi.useFakeTimers();
  resetScript();
  script.respond = () => ({
    provider: "resend",
    apiKey: "k",
    webhookSecret: "w",
  });
  setAdapterForTesting("resend", createFakeAdapter());
  const t = convexTest(appSchema, appModules);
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

  test("is bounded per call: removes up to the batch and reports more", async () => {
    const { inComponent, cleanup } = await setup();
    await inComponent(async (ctx) => {
      for (let i = 0; i < 205; i++) {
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
    expect(await cleanup(DAY)).toEqual({ removed: 200, more: true });
    expect(await cleanup(DAY)).toEqual({ removed: 5, more: false });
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

  test("a run that spends the whole budget on outbound reports more", async () => {
    const { inComponent, cleanup } = await setup();
    await inComponent(async (ctx) => {
      // `rejected` is the last outbound status scanned: exactly the batch.
      for (let i = 0; i < 200; i++) {
        await insertMessage(ctx, { status: "rejected" }, true);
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
    expect(await cleanup(DAY)).toEqual({ removed: 200, more: true });
    expect(await cleanup(DAY)).toEqual({ removed: 1, more: false });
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
    test("purge waits for the next call when the body passes spend the budget", async () => {
      const { inComponent, cleanup } = await setup();
      // Ten messages with 100 attachments each spend the whole attachment
      // budget (1000) while the message budget is not touched.
      await inComponent(async (ctx) => {
        for (let i = 0; i < 10; i++) {
          const id = await insertMessage(ctx, { status: "rejected" }, true);
          for (let a = 0; a < 100; a++) await attach(ctx, id);
        }
      });
      vi.advanceTimersByTime(2 * DAY);
      expect(await cleanup(DAY, true)).toEqual({ removed: 1010, more: true });
      expect(await rows(inComponent, "messages")).toHaveLength(10);
      let more = true;
      for (let i = 0; i < 10 && more; i++) {
        more = (await cleanup(DAY, true)).more;
      }
      expect(more).toBe(false);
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
      const { inComponent, cleanup } = await setup();
      await inComponent(async (ctx) => {
        for (let i = 0; i < 250; i++) {
          // Bodies already gone, so the body pass leaves the row budget whole.
          const id = await insertMessage(ctx, {
            status: "sent",
            bodiesPurgedAt: 1,
          });
          await ctx.db.insert("events", event(id));
        }
      });
      vi.advanceTimersByTime(2 * DAY);
      expect(await cleanup(DAY, true)).toEqual({ removed: 0, more: true });
      expect(await rows(inComponent, "messages")).toHaveLength(50);
      expect(await rows(inComponent, "events")).toHaveLength(50);
      expect(await cleanup(DAY, true)).toEqual({ removed: 0, more: false });
      expect(await rows(inComponent, "messages")).toHaveLength(0);
      expect(await rows(inComponent, "events")).toHaveLength(0);
    });

    test("repeated calls drain with more: a message with more events than one call deletes", async () => {
      const { inComponent, cleanup } = await setup();
      await inComponent(async (ctx) => {
        const id = await insertMessage(ctx, {
          status: "sent",
          bodiesPurgedAt: 1,
        });
        for (let i = 0; i < 1500; i++) {
          await ctx.db.insert("events", event(id));
        }
      });
      vi.advanceTimersByTime(2 * DAY);
      expect(await cleanup(DAY, true)).toEqual({ removed: 0, more: true });
      // The events deleted so far stay deleted; the row waits for the rest.
      expect(await rows(inComponent, "messages")).toHaveLength(1);
      expect(await rows(inComponent, "events")).toHaveLength(500);
      expect(await cleanup(DAY, true)).toEqual({ removed: 0, more: false });
      expect(await rows(inComponent, "messages")).toHaveLength(0);
      expect(await rows(inComponent, "events")).toHaveLength(0);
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
        const { inComponent, cleanup } = await setup();
        await insertOrphans(inComponent, 2000);
        vi.advanceTimersByTime(2 * DAY);
        await insertOrphans(inComponent, 1);
        expect(await cleanup(YEAR, undefined, DAY)).toEqual({
          removed: 0,
          more: true,
        });
        expect(await rows(inComponent, "events")).toHaveLength(1001);
        // Exactly one call's worth is left: nothing old remains after it.
        expect(await cleanup(YEAR, undefined, DAY)).toEqual({
          removed: 0,
          more: false,
        });
        expect(await rows(inComponent, "events")).toHaveLength(1);
      });

      test("old orphans go even when the messages spend the whole budget", async () => {
        const { inComponent, cleanup } = await setup();
        await inComponent(async (ctx) => {
          for (let i = 0; i < 201; i++) {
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

      test("orphans and a purge share the event budget, and the calls end", async () => {
        const { inComponent, cleanup } = await setup();
        await inComponent(async (ctx) => {
          const id = await insertMessage(ctx, {
            status: "sent",
            bodiesPurgedAt: 1,
          });
          for (let i = 0; i < 600; i++) {
            await ctx.db.insert("events", event(id));
          }
        });
        await insertOrphans(inComponent, 1000);
        vi.advanceTimersByTime(2 * DAY);
        // The orphans take the whole budget; the message waits, untouched.
        expect(await cleanup(DAY, true, DAY)).toEqual({
          removed: 0,
          more: true,
        });
        expect(await rows(inComponent, "messages")).toHaveLength(1);
        expect(await rows(inComponent, "events")).toHaveLength(600);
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
