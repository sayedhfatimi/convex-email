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
  const cleanup = (olderThanMs: number) =>
    t.run(async (ctx) => ctx.runMutation(email.cleanup.run, { olderThanMs }));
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
});
