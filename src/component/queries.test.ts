/// <reference types="vite/client" />
import { readFileSync } from "node:fs";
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

const fixture = (name: string): ArrayBuffer => {
  const buf = readFileSync(
    new URL(`../../test/fixtures/${name}`, import.meta.url),
  );
  return buf.buffer.slice(
    buf.byteOffset,
    buf.byteOffset + buf.byteLength,
  ) as ArrayBuffer;
};

type Ctx = { db: { insert: (t: string, d: unknown) => Promise<string> } };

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
  const handle = async (name: string, kind: "action" | "mutation") =>
    await t.run(
      async () =>
        await createFunctionHandle(makeFunctionReference<typeof kind>(name)),
    );
  const config: RuntimeConfig = {
    providers: ["resend"],
    sendVia: "resend",
    credentialsHandle: await handle("credentials:get", "action"),
    onInboundHandle: await handle("recorder:inbound", "mutation"),
    testMode: false,
    testAllowlist: [],
    adapterOptions: {},
    keepRawMime: false,
  };
  const inComponent = <T>(f: (ctx: Ctx) => Promise<T>) =>
    (
      t as unknown as {
        runInComponent: (p: string, f: (ctx: Ctx) => Promise<T>) => Promise<T>;
      }
    ).runInComponent("email", f);
  const get = (messageId: string) =>
    t.run(async (ctx) => ctx.runQuery(email.queries.get, { messageId }));
  const body = (messageId: string) =>
    t.action(email.queries.body, { messageId });
  const attachmentUrl = (attachmentId: string) =>
    t.run(async (ctx) =>
      ctx.runQuery(email.queries.attachmentUrl, { attachmentId }),
    );
  const cleanup = (olderThanMs: number) =>
    t.run(async (ctx) => ctx.runMutation(email.cleanup.run, { olderThanMs }));
  return { t, email, config, inComponent, get, body, attachmentUrl, cleanup };
}

afterEach(() => {
  vi.useRealTimers();
  resetAdaptersForTesting();
  resetScript();
});

describe("read surface", () => {
  test("get exposes deliveryAmbiguous and tenantAdopted, false by default", async () => {
    const s = await setup();
    const { messageId } = await s.t.run(async (ctx) =>
      ctx.runMutation(s.email.send.enqueue, {
        config: s.config,
        message: {
          from: "me@example.com",
          to: "a@example.org",
          subject: "Hello",
          text: "t",
        },
      } as never),
    );
    expect(await s.get(messageId)).toMatchObject({
      deliveryAmbiguous: false,
      tenantAdopted: false,
    });
    await s.inComponent((ctx) =>
      (
        ctx.db as unknown as {
          patch: (id: string, v: unknown) => Promise<void>;
        }
      ).patch(messageId, { deliveryAmbiguous: true, tenantAdopted: true }),
    );
    expect(await s.get(messageId)).toMatchObject({
      deliveryAmbiguous: true,
      tenantAdopted: true,
    });
  });

  test("a sent message with an attachment and events: get, body, attachmentUrl, then purged", async () => {
    const s = await setup();
    const attachmentId = await s.t.run(async (ctx) =>
      ctx.runMutation(s.email.attachments.store, {
        bytes: new TextEncoder().encode("file").buffer as ArrayBuffer,
        filename: "a.txt",
        contentType: "text/plain",
      }),
    );
    const { messageId } = await s.t.run(async (ctx) =>
      ctx.runMutation(s.email.send.enqueue, {
        config: s.config,
        message: {
          from: "me@example.com",
          to: "a@example.org",
          subject: "Hello",
          html: "<p>h</p>",
          text: "t",
          attachments: [attachmentId],
          tags: { k: "v" },
        },
      } as never),
    );
    await s.t.finishAllScheduledFunctions(vi.runAllTimers);
    await s.inComponent((ctx) =>
      ctx.db.insert("events", {
        messageId,
        provider: "resend",
        providerId: "p",
        providerEventId: "e2",
        type: "delivered",
        at: 2000,
        orphan: false,
      }),
    );
    await s.inComponent((ctx) =>
      ctx.db.insert("events", {
        messageId,
        provider: "resend",
        providerId: "p",
        providerEventId: "e1",
        type: "sent",
        at: 1000,
        orphan: false,
      }),
    );

    const view = await s.get(messageId);
    expect(view).toMatchObject({
      id: messageId,
      direction: "outbound",
      provider: "resend",
      subject: "Hello",
      status: "sent",
      to: ["a@example.org"],
      tags: { k: "v" },
      bodiesPurged: false,
      attachments: [
        {
          id: attachmentId,
          filename: "a.txt",
          contentType: "text/plain",
          size: 4,
        },
      ],
    });
    expect(view?.events.map((e) => e.type)).toEqual(["sent", "delivered"]);
    expect(typeof view?.htmlUrl).toBe("string");
    expect(typeof view?.textUrl).toBe("string");
    expect(await s.body(messageId)).toEqual({ text: "t", html: "<p>h</p>" });
    expect(typeof (await s.attachmentUrl(attachmentId))).toBe("string");
    expect(
      await s.t.run(async (ctx) =>
        ctx.runQuery(s.email.queries.status, { messageId }),
      ),
    ).toBe("sent");

    vi.advanceTimersByTime(3 * DAY);
    await s.cleanup(DAY);
    const purged = await s.get(messageId);
    expect(purged).toMatchObject({
      status: "sent",
      bodiesPurged: true,
      htmlUrl: null,
      textUrl: null,
      attachments: [],
    });
    expect(purged?.events).toHaveLength(2);
    expect(await s.body(messageId)).toEqual({});
    expect(await s.attachmentUrl(attachmentId)).toBeNull();
  });

  test("get returns forwardOf for a forward and undefined otherwise", async () => {
    const s = await setup();
    await s.t.action(s.email.inbound.receiveRaw, {
      config: s.config,
      mime: fixture("multipart-attachment.eml"),
      source: "router",
    });
    await s.t.finishAllScheduledFunctions(vi.runAllTimers);
    const [row] = (await s.inComponent((ctx) =>
      (
        ctx as unknown as {
          db: { query: (t: string) => { collect: () => Promise<unknown[]> } };
        }
      ).db
        .query("messages")
        .collect(),
    )) as { _id: string }[];
    const inboundId = row?._id as string;
    const { messageId } = await s.t.run(async (ctx) =>
      ctx.runMutation(s.email.forward.enqueue, {
        config: s.config,
        forward: {
          inbound: inboundId,
          from: "Support <support@example.com>",
          to: "ann@x.io",
        },
      } as never),
    );
    expect((await s.get(messageId))?.forwardOf).toBe(inboundId);
    expect((await s.get(inboundId))?.forwardOf).toBeUndefined();
  });

  test("a stored row from 0.2.0 without them still reads", async () => {
    const s = await setup();
    // The fields 0.2.0 wrote for an inbound message: no spam, no virus.
    const messageId = await s.inComponent((ctx) =>
      ctx.db.insert("messages", {
        direction: "inbound",
        provider: "ses",
        stream: "transactional",
        from: "bob@example.com",
        to: ["support@example.com"],
        cc: [],
        bcc: [],
        replyTo: [],
        subject: "Hello",
        headers: [],
        tags: {},
        rfcMessageId: "<m1@example.com>",
        references: [],
        threadId: "<m1@example.com>",
        status: "received",
        suppressedRecipients: [],
        createdAt: 1,
        updatedAt: 1,
        verdicts: { spf: "pass", dkim: "pass", dmarc: "fail" },
        verdictsSource: "provider",
      }),
    );
    expect((await s.get(messageId))?.verdicts).toEqual({
      spf: "pass",
      dkim: "pass",
      dmarc: "fail",
    });
  });

  test("an inbound message: get, body, attachmentUrl, then purged", async () => {
    const s = await setup();
    await s.t.action(s.email.inbound.receiveRaw, {
      config: s.config,
      mime: fixture("multipart-attachment.eml"),
      source: "router",
      verdicts: { spf: "pass" },
    });
    await s.t.finishAllScheduledFunctions(vi.runAllTimers);
    const [row] = (await s.inComponent((ctx) =>
      (
        ctx as unknown as {
          db: { query: (t: string) => { collect: () => Promise<unknown[]> } };
        }
      ).db
        .query("messages")
        .collect(),
    )) as { _id: string }[];
    const messageId = row?._id as string;

    const view = await s.get(messageId);
    expect(view).toMatchObject({
      direction: "inbound",
      provider: "raw",
      truncated: false,
      status: "received",
      subject: "With attachment",
      verdicts: { spf: "pass" },
      bodiesPurged: false,
      events: [],
    });
    expect(view?.attachments).toHaveLength(1);
    const attachmentId = view?.attachments[0]?.id as string;
    expect(view?.attachments[0]).toMatchObject({
      filename: "report.pdf",
      contentType: "application/pdf",
    });
    expect((await s.body(messageId)).text?.trim()).toBe("See attached.");
    expect(typeof (await s.attachmentUrl(attachmentId))).toBe("string");

    vi.advanceTimersByTime(3 * DAY);
    await s.cleanup(DAY);
    const purged = await s.get(messageId);
    expect(purged).toMatchObject({
      bodiesPurged: true,
      textUrl: null,
      htmlUrl: null,
      attachments: [],
    });
    expect(await s.body(messageId)).toEqual({});
    expect(await s.attachmentUrl(attachmentId)).toBeNull();
  });
});
