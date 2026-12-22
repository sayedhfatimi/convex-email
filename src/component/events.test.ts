/// <reference types="vite/client" />
import { createFunctionHandle, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import appSchema from "../../test/app/schema.js";
import { received, resetScript, script } from "../../test/app/script.js";
import resendDelivered from "../../test/fixtures/resend/email-delivered.json";
import resendReceived from "../../test/fixtures/resend/email-received.json";
import { createFakeAdapter } from "../adapters/fake.js";
import {
  resetAdaptersForTesting,
  setAdapterForTesting,
} from "../adapters/registry.js";
import { resendAdapter } from "../adapters/resend/index.js";
import { sesAdapter } from "../adapters/ses/index.js";
import type {
  InboundNotification,
  NormalizedEvent,
  ParsedInbound,
  ParsedWebhook,
  RuntimeConfig,
  VerifyResult,
  WebhookRequest,
} from "../shared/types.js";
import { register } from "../test.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import type { SendInput } from "./send.js";

const appModules = import.meta.glob("../../test/app/**/*.*s");

const RESEND = {
  provider: "resend",
  apiKey: "re_secret_key",
  webhookSecret: "whsec_secret",
};

const ev = (over: Partial<NormalizedEvent> = {}): NormalizedEvent => ({
  providerId: "p1",
  providerEventId: "e1",
  type: "delivered",
  at: 1000,
  recipients: ["a@x.io"],
  recipientsNamed: true,
  ...over,
});

type Db = {
  query: (table: string) => {
    collect: () => Promise<unknown[]>;
  };
  get: (id: Id<"messages">) => Promise<Doc<"messages"> | null>;
};

async function setup(opts: { onEvent?: boolean; defaultTenant?: string } = {}) {
  vi.useFakeTimers();
  resetScript();
  script.respond = () => RESEND;
  let parsed: ParsedWebhook = { events: [], inbound: [], ignored: 0 };
  let verify: VerifyResult | undefined;
  const fake = createFakeAdapter();
  fake.parseWebhook = () => parsed;
  const originalVerify = fake.verifyWebhook;
  fake.verifyWebhook = async (creds, req) =>
    verify ? verify : await originalVerify(creds, req);
  setAdapterForTesting("resend", fake);

  const t = convexTest(appSchema, appModules);
  const email = register(t);
  const handle = await t.run(
    async () =>
      await createFunctionHandle(
        makeFunctionReference<"action">("credentials:get"),
      ),
  );
  const onEventHandle = opts.onEvent
    ? await t.run(
        async () =>
          await createFunctionHandle(
            makeFunctionReference<"mutation">("recorder:record"),
          ),
      )
    : undefined;
  const config: RuntimeConfig = {
    providers: ["resend"],
    sendVia: "resend",
    credentialsHandle: handle,
    onEventHandle,
    defaultTenant: opts.defaultTenant,
    testMode: false,
    testAllowlist: [],
    adapterOptions: {},
    keepRawMime: false,
  };
  const inComponent = async <R>(fn: (ctx: { db: Db }) => Promise<R>) =>
    await (
      t as unknown as {
        runInComponent: (path: string, f: typeof fn) => Promise<R>;
      }
    ).runInComponent("email", fn);
  const all = async <T>(table: string) =>
    (await inComponent((ctx) => ctx.db.query(table).collect())) as T[];
  const sendMessage = async (
    message: Partial<SendInput> = {},
    opts: { drain?: boolean } = {},
  ): Promise<Id<"messages">> => {
    const r = await t.run(async (ctx) =>
      ctx.runMutation(email.send.enqueue, {
        config,
        message: {
          from: "Example <support@example.com>",
          to: "a@x.io",
          subject: "s",
          text: "t",
          ...message,
        },
      }),
    );
    // The delivery worker is not under test: park it as already sent.
    if (opts.drain ?? true) {
      await t.finishAllScheduledFunctions(vi.runAllTimers);
    }
    return r.messageId as unknown as Id<"messages">;
  };
  const setProvider = async (id: Id<"messages">, providerId = "p1") => {
    await inComponent(async (ctx) => {
      const db = ctx.db as unknown as {
        patch: (id: Id<"messages">, f: object) => Promise<void>;
      };
      await db.patch(id, { providerId, status: "sent" });
    });
  };
  const get = async (id: Id<"messages">) => {
    const m = await inComponent((ctx) => ctx.db.get(id));
    if (!m) throw new Error("no such message");
    return m;
  };
  const ingest = async (
    events: NormalizedEvent[],
    request: WebhookRequest = { headers: {}, body: "{}" },
    inbound: InboundNotification[] = [],
  ) => {
    parsed = { events, inbound, ignored: 0 };
    return (await t.action(makeFunctionReference<"action">("webhook:hit"), {
      config,
      provider: "resend",
      request,
    })) as { status: number; body: string };
  };
  const drain = () => t.finishAllScheduledFunctions(vi.runAllTimers);
  return {
    t,
    email,
    fake,
    config,
    sendMessage,
    setProvider,
    get,
    all,
    ingest,
    drain,
    inComponent,
    setVerify: (v: VerifyResult) => {
      verify = v;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  resetAdaptersForTesting();
  resetScript();
});

/** A sent message with provider id p1. */
async function withMessage(
  opts: {
    onEvent?: boolean;
    defaultTenant?: string;
    message?: Partial<SendInput>;
  } = {},
) {
  const s = await setup(opts);
  const id = await s.sendMessage(opts.message);
  await s.setProvider(id);
  return { ...s, id };
}

describe("webhooks.ingest and events.apply", () => {
  test('without "resend" in providers or ownDomains, Resend events still apply and inbound is dropped with a logged error', async () => {
    // An app that moved sending to SES and removed "resend" from providers:
    // late events for its old Resend sends must keep working.
    const s = await withMessage();
    s.config.providers = ["ses"];
    s.config.sendVia = "ses";
    s.fake.parseWebhook = resendAdapter.parseWebhook;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    const delivered = structuredClone(resendDelivered);
    delivered.data.email_id = "p1";
    s.setVerify({ ok: true, payload: delivered, deliveryId: "msg_1" });
    expect(await s.ingest([])).toEqual({ status: 200, body: "ok" });
    expect((await s.get(s.id)).status).toBe("delivered");
    expect(await s.all("events")).toHaveLength(1);
    expect(logged).not.toHaveBeenCalled();

    s.setVerify({ ok: true, payload: resendReceived, deliveryId: "msg_2" });
    expect(await s.ingest([])).toEqual({ status: 200, body: "ok" });
    expect(await s.all("inbound")).toHaveLength(0);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(String(logged.mock.calls[0]?.[0])).toContain("resend.ownDomains");
    logged.mockRestore();
  });

  test("delivered event advances status", async () => {
    const { ingest, get, id, all } = await withMessage();
    const r = await ingest([ev()]);
    expect(r).toEqual({ status: 200, body: "ok" });
    expect((await get(id)).status).toBe("delivered");
    const rows = await all<Doc<"events">>("events");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      messageId: id,
      type: "delivered",
      orphan: false,
    });
  });

  test("status never regresses", async () => {
    const { ingest, get, id, all } = await withMessage();
    await ingest([
      ev({ providerEventId: "e1", type: "bounced", bounceType: "soft" }),
    ]);
    await ingest([ev({ providerEventId: "e2", type: "delivered" })]);
    expect((await get(id)).status).toBe("bounced");
    expect(await all("events")).toHaveLength(2);
  });

  test("complained outranks bounced; sent never overwrites delivered", async () => {
    const { ingest, get, id } = await withMessage();
    await ingest([ev({ providerEventId: "e1", type: "delivered" })]);
    await ingest([ev({ providerEventId: "e2", type: "sent" })]);
    expect((await get(id)).status).toBe("delivered");
    await ingest([ev({ providerEventId: "e3", type: "bounced" })]);
    await ingest([ev({ providerEventId: "e4", type: "complained" })]);
    expect((await get(id)).status).toBe("complained");
  });

  test("duplicate event delivery is applied once", async () => {
    const { ingest, all, drain } = await withMessage({ onEvent: true });
    await ingest([ev()]);
    await ingest([ev()]);
    await ingest([ev(), ev()]);
    await drain();
    expect(await all("events")).toHaveLength(1);
    expect(received).toHaveLength(1);
  });

  test("hard bounce suppresses, soft bounce does not", async () => {
    const { ingest, all } = await withMessage({
      message: { to: ["a@x.io", "soft@x.io", "und@x.io", "hard@x.io"] },
    });
    await ingest([
      ev({
        providerEventId: "soft",
        type: "bounced",
        bounceType: "soft",
        recipients: ["soft@x.io"],
      }),
      ev({
        providerEventId: "und",
        type: "bounced",
        bounceType: "undetermined",
        recipients: ["und@x.io"],
      }),
    ]);
    expect(await all("suppressions")).toHaveLength(0);
    await ingest([
      ev({
        providerEventId: "hard",
        type: "bounced",
        bounceType: "hard",
        recipients: ["Hard <HARD@x.io>"],
      }),
    ]);
    const rows = await all<Doc<"suppressions">>("suppressions");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      address: "hard@x.io",
      reason: "hard_bounce",
    });
  });

  test("complaint suppresses", async () => {
    const { ingest, all, id } = await withMessage({
      message: { to: ["a@x.io", "complainer@x.io"] },
    });
    await ingest([ev({ type: "complained", recipients: ["complainer@x.io"] })]);
    const rows = await all<Doc<"suppressions">>("suppressions");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      address: "complainer@x.io",
      reason: "complaint",
      sourceMessageId: id,
    });
  });

  test("an unattributed bounce suppresses nothing on a message with several recipients", async () => {
    const { ingest, all, get, id } = await withMessage({
      message: { tenant: "t1", to: "To@x.io", cc: "cc@x.io" },
    });
    await ingest([ev({ type: "bounced", bounceType: "hard", recipients: [] })]);
    expect(await all("suppressions")).toHaveLength(0);
    expect((await get(id)).status).toBe("bounced");
  });

  test("suppression is per tenant and attributes a single-recipient message", async () => {
    const { ingest, all } = await withMessage({
      message: { tenant: "t1", to: "To@x.io" },
    });
    await ingest([ev({ type: "bounced", bounceType: "hard", recipients: [] })]);
    const rows = await all<Doc<"suppressions">>("suppressions");
    expect(rows.map((r) => r.address)).toEqual(["to@x.io"]);
    expect(rows.every((r) => r.tenant === "t1")).toBe(true);
  });

  test("an existing suppression is not duplicated", async () => {
    const { ingest, all } = await withMessage();
    await ingest([
      ev({
        providerEventId: "e1",
        type: "bounced",
        bounceType: "hard",
        recipients: ["a@x.io", "A@x.io"],
      }),
    ]);
    await ingest([
      ev({
        providerEventId: "e2",
        type: "complained",
        recipients: ["a@x.io"],
      }),
    ]);
    expect(await all("suppressions")).toHaveLength(1);
  });

  test("orphan event is stored and changes nothing", async () => {
    const { ingest, all, get, id, drain } = await withMessage({
      onEvent: true,
    });
    await ingest([
      ev({
        providerId: "someone-elses",
        type: "bounced",
        bounceType: "hard",
        recipients: ["a@x.io"],
      }),
    ]);
    await drain();
    const rows = await all<Doc<"events">>("events");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ orphan: true });
    expect(rows[0]?.messageId).toBeUndefined();
    expect((await get(id)).status).toBe("sent");
    expect(await all("suppressions")).toHaveLength(0);
    expect(received).toHaveLength(0);
  });

  test("an event's rfcMessageId replaces the message's, even without advancing", async () => {
    const { ingest, get, id } = await withMessage();
    await ingest([ev({ providerEventId: "e1", type: "delivered" })]);
    await ingest([
      ev({
        providerEventId: "e2",
        type: "sent",
        rfcMessageId: "<ses-id@email.amazonses.com>",
      }),
    ]);
    const m = await get(id);
    expect(m.status).toBe("delivered");
    expect(m.rfcMessageId).toBe("<ses-id@email.amazonses.com>");
  });

  test("an event whose rfcMessageId lacks @ never replaces a stored id that has one", async () => {
    const { ingest, get, id } = await withMessage();
    await ingest([ev({ providerEventId: "e1", type: "delivered" })]);
    const stored = (await get(id)).rfcMessageId;
    expect(stored).toContain("@");
    await ingest([
      ev({
        providerEventId: "e2",
        type: "sent",
        rfcMessageId: "<0100bare-id-000000>",
      }),
    ]);
    expect((await get(id)).rfcMessageId).toBe(stored);
  });

  test("a bare id still fills a stored id that has no @", async () => {
    const { ingest, get, id, t } = await withMessage();
    await t.run(async () => undefined);
    const inC = (
      t as unknown as {
        runInComponent: (
          path: string,
          f: (ctx: {
            db: { patch: (...a: unknown[]) => Promise<void> };
          }) => Promise<void>,
        ) => Promise<void>;
      }
    ).runInComponent;
    await inC.call(t, "email", async (ctx) => {
      await ctx.db.patch(id, { rfcMessageId: "<odd>" });
    });
    await ingest([
      ev({ providerEventId: "e3", type: "sent", rfcMessageId: "<other>" }),
    ]);
    expect((await get(id)).rfcMessageId).toBe("<other>");
  });

  test("a real-shaped SES Send event keeps the send-time id, and a reply threads to the message", async () => {
    const sesId =
      "011001a23c7d488d-5173bb7b-1a36-4dd9-a11d-6516b8a83eb8-000000";
    const sesHeader = `<${sesId}@eu-north-1.amazonses.com>`;
    const s = await setup();
    const id = await s.sendMessage();
    await s.setProvider(id, sesId);
    await s.t.run(async () => undefined);
    await (
      s.t as unknown as {
        runInComponent: (
          path: string,
          f: (ctx: {
            db: { patch: (...a: unknown[]) => Promise<void> };
          }) => Promise<void>,
        ) => Promise<void>;
      }
    ).runInComponent("email", async (ctx) => {
      await ctx.db.patch(id, { rfcMessageId: sesHeader });
    });
    const parsedEvents = sesAdapter.parseWebhook(
      {
        eventType: "Send",
        mail: {
          timestamp: "2026-12-03T10:00:00.000Z",
          messageId: sesId,
          destination: ["a@x.io"],
          commonHeaders: { messageId: sesId, subject: "s" },
        },
        send: {},
      },
      "d1",
      {},
    ).events;
    expect(parsedEvents).toHaveLength(1);
    s.fake.fetchInbound = async (): Promise<ParsedInbound> => ({
      messageId: "<reply1@example.com>",
      inReplyTo: sesHeader,
      references: [sesHeader],
      from: { address: "a@x.io" },
      to: [{ address: "support@example.com" }],
      cc: [],
      replyTo: [],
      subject: "Re: s",
      text: "hi",
      headers: [],
      attachments: [],
    });
    await s.ingest(parsedEvents, { headers: {}, body: "{}" }, [
      {
        providerId: "in1",
        recipients: ["support@example.com"],
        location: { kind: "resend", emailId: "em-in1" },
      },
    ]);
    await s.drain();
    const m = await s.get(id);
    expect(m.rfcMessageId).toBe(sesHeader);
    const reply = ((await s.all("messages")) as Doc<"messages">[]).filter(
      (x) => x.direction === "inbound",
    );
    expect(reply).toHaveLength(1);
    expect(reply[0]?.threadId).toBe(m.threadId);
  });

  test("verification failure returns 401 and stores nothing", async () => {
    const { ingest, setVerify, all } = await withMessage();
    setVerify({ ok: false, status: 401, reason: "bad signature whsec_secret" });
    const r = await ingest([ev()], undefined, [
      {
        providerId: "in1",
        recipients: ["x@y.io"],
        location: { kind: "resend", emailId: "e" },
      },
    ]);
    expect(r.status).toBe(401);
    expect(r.body).not.toContain("whsec_secret");
    expect(await all("events")).toHaveLength(0);
    expect(await all("inbound")).toHaveLength(0);
  });

  test("a throwing verifyWebhook returns a fixed 500 and stores nothing", async () => {
    const { ingest, fake, all } = await withMessage();
    fake.verifyWebhook = async () => {
      throw new Error("boom re_secret_key");
    };
    const r = await ingest([ev()]);
    expect(r).toEqual({ status: 500, body: "verification error" });
    expect(await all("events")).toHaveLength(0);
  });

  test("a failing credentials callback returns the same fixed 500", async () => {
    const { ingest, all } = await withMessage();
    script.respond = () => {
      throw new Error("vault down re_secret_key");
    };
    const r = await ingest([ev()]);
    expect(r).toEqual({ status: 500, body: "verification error" });
    expect(await all("events")).toHaveLength(0);
  });

  test("a handled verification (subscription confirmation) stores nothing", async () => {
    const { ingest, setVerify, all } = await withMessage();
    setVerify({ ok: true, handled: true, status: 202 });
    const r = await ingest([ev()]);
    expect(r.status).toBe(202);
    expect(await all("events")).toHaveLength(0);
  });

  test("credentials for another provider are refused at ingest without verifying", async () => {
    const { ingest, fake, all } = await withMessage();
    script.respond = () => ({
      provider: "ses",
      accessKeyId: "AK",
      secretAccessKey: "s",
      region: "us-east-1",
    });
    const verify = vi.spyOn(fake, "verifyWebhook");
    const r = await ingest([ev()]);
    expect(r).toEqual({ status: 500, body: "verification error" });
    expect(verify).not.toHaveBeenCalled();
    expect(await all("events")).toHaveLength(0);
  });

  test("a handled verification stores no config", async () => {
    const { ingest, setVerify, all } = await setup();
    setVerify({ ok: true, handled: true, status: 202 });
    expect((await ingest([])).status).toBe(202);
    expect(await all("config")).toHaveLength(0);
  });

  test("a parse failure stores no config", async () => {
    const { ingest, fake, all } = await setup();
    fake.parseWebhook = () => {
      throw new Error("bad payload");
    };
    expect(await ingest([])).toEqual({
      status: 500,
      body: "webhook parse error",
    });
    expect(await all("config")).toHaveLength(0);
  });

  test("onEvent is called through the callbacks pool", async () => {
    const { ingest, drain, id } = await withMessage({
      onEvent: true,
      message: { tags: { ticket: "T-1" } },
    });
    await ingest([ev({ type: "bounced", bounceType: "hard", at: 4242 })]);
    expect(received).toHaveLength(0);
    await drain();
    expect(received).toEqual([
      {
        messageId: id,
        type: "bounced",
        bounceType: "hard",
        at: 4242,
        tags: { ticket: "T-1" },
        recipients: ["a@x.io"],
      },
    ]);
  });

  test("tenant comes from the request, not the payload", async () => {
    const { ingest, fake } = await withMessage();
    script.calls = [];
    const original = fake.verifyWebhook;
    fake.verifyWebhook = async (creds, req) => {
      const r = await original(creds, req);
      return r.ok && "payload" in r ? { ...r, payload: { tenant: "t2" } } : r;
    };
    await ingest([ev()], {
      headers: {},
      body: '{"tenant":"t2"}',
      tenant: "t1",
    });
    expect(script.calls).toEqual([
      { provider: "resend", tenant: "t1", purpose: "verifyWebhook" },
    ]);
  });

  test("inbound notifications are accepted once per provider id", async () => {
    const { ingest, all } = await withMessage();
    const n: InboundNotification = {
      providerId: "in1",
      recipients: ["support@example.com"],
      location: { kind: "resend", emailId: "em1" },
    };
    await ingest([], { headers: {}, body: "{}", tenant: "t1" }, [n]);
    await ingest([], { headers: {}, body: "{}", tenant: "t1" }, [n]);
    const rows = await all<Doc<"inbound">>("inbound");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      provider: "resend",
      providerId: "in1",
      tenant: "t1",
      state: "received",
    });
  });

  test("ingest upserts the runtime config", async () => {
    const { ingest, all, config } = await withMessage();
    await ingest([]);
    const rows = await all<Doc<"config">>("config");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.credentialsHandle).toBe(config.credentialsHandle);
  });

  test("a request that fails verification stores no config", async () => {
    const { ingest, setVerify, all } = await setup();
    setVerify({ ok: false, status: 401, reason: "x" });
    expect((await ingest([])).status).toBe(401);
    expect(await all("config")).toHaveLength(0);
  });

  test("a throwing parseWebhook returns the fixed parse error and stores nothing", async () => {
    const { ingest, fake, all } = await withMessage();
    fake.parseWebhook = () => {
      throw new Error("bad payload re_secret_key");
    };
    const r = await ingest([ev()]);
    expect(r).toEqual({ status: 500, body: "webhook parse error" });
    expect(await all("events")).toHaveLength(0);
    expect(await all("inbound")).toHaveLength(0);
  });

  test("an out-of-range verify status is clamped to 400", async () => {
    const { ingest, setVerify } = await withMessage();
    setVerify({
      ok: false,
      status: 500,
      reason: "x",
    } as unknown as VerifyResult);
    expect((await ingest([ev()])).status).toBe(400);
    setVerify({ ok: false, status: 401, reason: "x" });
    expect((await ingest([ev()])).status).toBe(401);
  });

  test("the default tenant scopes credentials and inbound when the request has none", async () => {
    const { ingest, all } = await withMessage({ defaultTenant: "t1" });
    script.calls = [];
    await ingest([], undefined, [
      {
        providerId: "in1",
        recipients: ["s@x.io"],
        location: { kind: "resend", emailId: "em1" },
      },
    ]);
    expect(script.calls).toEqual([
      { provider: "resend", tenant: "t1", purpose: "verifyWebhook" },
    ]);
    const rows = await all<Doc<"inbound">>("inbound");
    expect(rows[0]?.tenant).toBe("t1");
  });

  test("the inbound row keeps the notification", async () => {
    const { ingest, all } = await withMessage();
    const n: InboundNotification = {
      providerId: "in1",
      recipients: ["s@x.io"],
      from: "f@y.io",
      location: { kind: "s3", bucket: "b", key: "k" },
      verdicts: { spf: "pass" },
    };
    await ingest([], undefined, [n]);
    const rows = await all<Doc<"inbound">>("inbound");
    expect(rows[0]?.notification).toEqual(n);
  });

  test("a route for one tenant cannot touch another tenant's message", async () => {
    const { ingest, all, get, id } = await withMessage({
      message: { tenant: "b" },
    });
    await ingest(
      [
        ev({
          type: "bounced",
          bounceType: "hard",
          recipients: ["a@x.io"],
        }),
      ],
      { headers: {}, body: "{}", tenant: "a" },
    );
    const rows = await all<Doc<"events">>("events");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ orphan: true });
    expect((await get(id)).status).toBe("sent");
    expect(await all("suppressions")).toHaveLength(0);
  });

  test("a route for the message's own tenant matches it", async () => {
    const { ingest, get, id } = await withMessage({ message: { tenant: "b" } });
    await ingest([ev()], { headers: {}, body: "{}", tenant: "b" });
    expect((await get(id)).status).toBe("delivered");
  });

  test("only addresses on the message are suppressed", async () => {
    const { ingest, all } = await withMessage();
    await ingest([
      ev({
        type: "bounced",
        bounceType: "hard",
        recipients: ["a@x.io", "victim@elsewhere.io"],
      }),
    ]);
    const rows = await all<Doc<"suppressions">>("suppressions");
    expect(rows.map((r) => r.address)).toEqual(["a@x.io"]);
  });

  test("the same inbound provider id for two tenants makes two rows", async () => {
    const { ingest, all } = await withMessage();
    const n: InboundNotification = {
      providerId: "in1",
      recipients: ["s@x.io"],
      location: { kind: "resend", emailId: "em1" },
    };
    await ingest([], { headers: {}, body: "{}", tenant: "a" }, [n]);
    await ingest([], { headers: {}, body: "{}", tenant: "b" }, [n]);
    await ingest([], { headers: {}, body: "{}", tenant: "b" }, [n]);
    expect(await all("inbound")).toHaveLength(2);
  });

  test("the same delivery id on two tenant routes is applied once per route", async () => {
    const { ingest, all } = await withMessage({ message: { tenant: "a" } });
    const req = (tenant: string) => ({ headers: {}, body: "{}", tenant });
    await ingest([ev()], req("a"));
    await ingest([ev()], req("b"));
    await ingest([ev()], req("a"));
    await ingest([ev()], req("b"));
    expect(await all("events")).toHaveLength(2);
  });

  test("the default tenant scopes event matching when the request has none", async () => {
    const other = await withMessage({
      defaultTenant: "t1",
      message: { tenant: "b" },
    });
    await other.ingest([
      ev({ type: "bounced", bounceType: "hard", recipients: ["a@x.io"] }),
    ]);
    const rows = await other.all<Doc<"events">>("events");
    expect(rows[0]).toMatchObject({ orphan: true });
    expect((await other.get(other.id)).status).toBe("sent");
    expect(await other.all("suppressions")).toHaveLength(0);

    const own = await withMessage({
      defaultTenant: "t1",
      message: { tenant: "t1" },
    });
    await own.ingest([ev()]);
    expect((await own.get(own.id)).status).toBe("delivered");
  });

  test("a colliding provider id in another tenant does not orphan this tenant's event", async () => {
    const { ingest, sendMessage, setProvider, get, all, id } =
      await withMessage({ message: { tenant: "a" } });
    const idB = await sendMessage({ tenant: "b" });
    await setProvider(idB, "p1");
    await ingest([ev()], { headers: {}, body: "{}", tenant: "b" });
    expect((await get(idB)).status).toBe("delivered");
    expect((await get(id)).status).toBe("sent");
    expect((await all<Doc<"events">>("events"))[0]?.orphan).toBe(false);
  });
});

describe("event recipients: onEvent and suppression agree", () => {
  /** The addresses suppressed so far, sorted. */
  const suppressed = async (all: <T>(table: string) => Promise<T[]>) =>
    (await all<Doc<"suppressions">>("suppressions"))
      .map((r) => r.address)
      .sort();

  test("a named hard bounce on a message with several recipients names only that address", async () => {
    const { ingest, all, drain } = await withMessage({
      onEvent: true,
      message: { to: ["a@x.io", "b@x.io"] },
    });
    await ingest([
      ev({ type: "bounced", bounceType: "hard", recipients: ["B <B@x.io>"] }),
    ]);
    await drain();
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ recipients: ["b@x.io"] });
    expect(await suppressed(all)).toEqual(["b@x.io"]);
  });

  test("a named Bcc address is attributed", async () => {
    const { ingest, all, drain } = await withMessage({
      onEvent: true,
      message: { to: "a@x.io", bcc: "hidden@x.io" },
    });
    await ingest([ev({ type: "complained", recipients: ["hidden@x.io"] })]);
    await drain();
    expect(received[0]).toMatchObject({ recipients: ["hidden@x.io"] });
    expect(await suppressed(all)).toEqual(["hidden@x.io"]);
  });

  test("an unnamed hard bounce on a message with several recipients has no recipients and suppresses nothing", async () => {
    const { ingest, all, get, id, drain } = await withMessage({
      onEvent: true,
      message: { to: "a@x.io", cc: "b@x.io" },
    });
    await ingest([
      ev({
        type: "bounced",
        bounceType: "hard",
        recipients: ["a@x.io"],
        recipientsNamed: false,
      }),
    ]);
    await drain();
    expect(received).toHaveLength(1);
    expect(received[0]).not.toHaveProperty("recipients");
    expect(received[0]).toMatchObject({ type: "bounced", bounceType: "hard" });
    expect(await suppressed(all)).toEqual([]);
    expect((await get(id)).status).toBe("bounced");
  });

  test.each([
    ["bounced", "hard"],
    ["complained", undefined],
  ] as const)(
    "an unnamed %s on a single-recipient message is attributed and suppressed",
    async (type, bounceType) => {
      const { ingest, all, drain } = await withMessage({
        onEvent: true,
        message: { to: "Solo@X.io" },
      });
      await ingest([
        ev({
          type,
          bounceType,
          recipients: ["solo@x.io"],
          recipientsNamed: false,
        }),
      ]);
      await drain();
      expect(received[0]).toMatchObject({ recipients: ["solo@x.io"] });
      expect(await suppressed(all)).toEqual(["solo@x.io"]);
    },
  );

  test("an address the message didn't go to is left out", async () => {
    const { ingest, all, drain } = await withMessage({
      onEvent: true,
      message: { to: ["a@x.io", "b@x.io"] },
    });
    await ingest([
      ev({
        type: "bounced",
        bounceType: "hard",
        recipients: ["a@x.io", "victim@elsewhere.io"],
      }),
    ]);
    await drain();
    expect(received[0]).toMatchObject({ recipients: ["a@x.io"] });
    expect(await suppressed(all)).toEqual(["a@x.io"]);
  });

  test.each([
    ["several recipients", ["a@x.io", "b@x.io"]],
    ["one recipient", ["a@x.io"]],
  ])(
    "an event naming only outsiders, on a message with %s, has no recipients and suppresses nothing",
    async (_label, to) => {
      const { ingest, all, drain } = await withMessage({
        onEvent: true,
        message: { to },
      });
      await ingest([
        ev({
          type: "bounced",
          bounceType: "hard",
          recipients: ["victim@elsewhere.io"],
        }),
      ]);
      await drain();
      expect(received[0]).not.toHaveProperty("recipients");
      expect(await suppressed(all)).toEqual([]);
    },
  );

  test("named duplicates in another case are one entry", async () => {
    const { ingest, drain } = await withMessage({
      onEvent: true,
      message: { to: ["a@x.io", "b@x.io"] },
    });
    await ingest([ev({ type: "bounced", recipients: ["a@x.io", " A@X.IO "] })]);
    await drain();
    expect(received[0]).toMatchObject({ recipients: ["a@x.io"] });
  });

  test("an address in both To and Cc counts once, so the message has one recipient", async () => {
    const { ingest, all, drain } = await withMessage({
      onEvent: true,
      message: { to: "a@x.io", cc: "A@x.io" },
    });
    await ingest([
      ev({
        type: "bounced",
        bounceType: "hard",
        recipients: [],
        recipientsNamed: false,
      }),
    ]);
    await drain();
    expect(received[0]).toMatchObject({ recipients: ["a@x.io"] });
    expect(await suppressed(all)).toEqual(["a@x.io"]);
  });

  test.each([
    ["an empty list", []],
    ["only blank entries", ["", "  "]],
  ])(
    "a named event with %s is treated as naming nothing",
    async (_label, recipients) => {
      const several = await withMessage({
        onEvent: true,
        message: { to: ["a@x.io", "b@x.io"] },
      });
      await several.ingest([
        ev({ type: "bounced", bounceType: "hard", recipients }),
      ]);
      await several.drain();
      expect(received[0]).not.toHaveProperty("recipients");
      expect(await suppressed(several.all)).toEqual([]);
    },
  );

  test("a named event listing only blank entries on a single-recipient message is attributed", async () => {
    const { ingest, all, drain } = await withMessage({
      onEvent: true,
      message: { to: "a@x.io" },
    });
    await ingest([
      ev({ type: "bounced", bounceType: "hard", recipients: [" "] }),
    ]);
    await drain();
    expect(received[0]).toMatchObject({ recipients: ["a@x.io"] });
    expect(await suppressed(all)).toEqual(["a@x.io"]);
  });

  test("a delivered event carries its recipients and suppresses nothing", async () => {
    const { ingest, all, drain } = await withMessage({
      onEvent: true,
      message: { to: ["a@x.io", "b@x.io"] },
    });
    await ingest([ev({ type: "delivered", recipients: ["b@x.io"] })]);
    await drain();
    expect(received[0]).toMatchObject({
      type: "delivered",
      recipients: ["b@x.io"],
    });
    expect(await suppressed(all)).toEqual([]);
  });
});

describe("early events", () => {
  /** Enqueue without draining: the provider id is not recorded yet. */
  async function early(
    opts: { onEvent?: boolean; message?: Partial<SendInput> } = {},
  ) {
    const s = await setup({ onEvent: opts.onEvent });
    const id = await s.sendMessage(opts.message, { drain: false });
    return { ...s, id };
  }

  test("an event that arrives before the provider id is recorded is applied once the id is recorded", async () => {
    const { ingest, all, get, id, drain } = await early({ onEvent: true });
    await ingest([ev({ providerId: "fake-1", type: "delivered" })]);
    const before = await all<Doc<"events">>("events");
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ orphan: true });
    await drain();
    expect(await get(id)).toMatchObject({
      status: "delivered",
      providerId: "fake-1",
    });
    const rows = await all<Doc<"events">>("events");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ orphan: false, messageId: id });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ messageId: id, type: "delivered" });
  });

  test("an early event from the account-level route is adopted by a tenant's message", async () => {
    const { ingest, all, get, id, drain } = await early({
      message: { tenant: "t1" },
    });
    await ingest([ev({ providerId: "fake-1" })]);
    await drain();
    const rows = await all<Doc<"events">>("events");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ orphan: false, messageId: id });
    expect((await get(id)).status).toBe("delivered");
  });

  test("an early event from the same tenant's route is adopted", async () => {
    const { ingest, all, get, id, drain } = await early({
      message: { tenant: "t1" },
    });
    await ingest([ev({ providerId: "fake-1" })], {
      headers: {},
      body: "{}",
      tenant: "t1",
    });
    await drain();
    const rows = await all<Doc<"events">>("events");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ orphan: false, messageId: id });
    expect((await get(id)).status).toBe("delivered");
  });

  test("an early hard bounce suppresses only the recipients it named", async () => {
    const { ingest, all, get, id, drain } = await early({
      message: { to: ["a@x.io", "b@x.io"] },
    });
    await ingest([
      ev({
        providerId: "fake-1",
        type: "bounced",
        bounceType: "hard",
        recipients: ["b@x.io"],
      }),
    ]);
    await drain();
    const rows = await all<Doc<"suppressions">>("suppressions");
    expect(rows.map((r) => r.address)).toEqual(["b@x.io"]);
    expect((await get(id)).status).toBe("bounced");
  });

  test("an early event from another tenant's route is not adopted", async () => {
    const { ingest, all, get, id, drain } = await early({
      message: { tenant: "t1" },
    });
    await ingest([ev({ providerId: "fake-1", type: "delivered" })], {
      headers: {},
      body: "{}",
      tenant: "t2",
    });
    await drain();
    const rows = await all<Doc<"events">>("events");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ orphan: true });
    expect(rows[0]?.messageId).toBeUndefined();
    expect((await get(id)).status).toBe("sent");
  });

  test("an adopted early event redelivered later is applied once", async () => {
    const { ingest, all, drain } = await early({ onEvent: true });
    await ingest([ev({ providerId: "fake-1", type: "delivered" })]);
    await drain();
    await ingest([ev({ providerId: "fake-1", type: "delivered" })]);
    await drain();
    expect(await all("events")).toHaveLength(1);
    expect(received).toHaveLength(1);
  });

  test("an early unnamed bounce is stored with no recipients, so it stays unnamed when adopted", async () => {
    const { ingest, all, drain } = await early({
      onEvent: true,
      message: { to: ["a@x.io", "b@x.io"] },
    });
    await ingest([
      ev({
        providerId: "fake-1",
        type: "bounced",
        bounceType: "hard",
        recipients: ["a@x.io", "b@x.io"],
        recipientsNamed: false,
      }),
    ]);
    const before = await all<Doc<"events">>("events");
    // No field of its own: the schema stays what 0.1.x can load.
    expect(before[0]).toMatchObject({ orphan: true, recipients: [] });
    expect(before[0]).not.toHaveProperty("recipientsNamed");
    await drain();
    const after = await all<Doc<"events">>("events");
    expect(after[0]).toMatchObject({ orphan: false });
    expect(after[0]?.recipients).toBeUndefined();
    expect(received).toHaveLength(1);
    expect(received[0]).not.toHaveProperty("recipients");
    expect(await all("suppressions")).toHaveLength(0);
  });

  test("an early named bounce is attributed once it is adopted", async () => {
    const { ingest, drain } = await early({
      onEvent: true,
      message: { to: ["a@x.io", "b@x.io"] },
    });
    await ingest([
      ev({
        providerId: "fake-1",
        type: "bounced",
        bounceType: "hard",
        recipients: ["b@x.io"],
      }),
    ]);
    await drain();
    expect(received[0]).toMatchObject({ recipients: ["b@x.io"] });
  });

  test.each([
    ["several recipients", ["a@x.io", "b@x.io"], ["a@x.io"]],
    ["one recipient", ["a@x.io"], ["a@x.io"]],
    ["only another address", ["a@x.io", "b@x.io"], undefined],
  ])(
    "an orphan stored by 0.1.x is read as naming its recipients (%s)",
    async (label, to, expected) => {
      const { inComponent, drain } = await early({
        onEvent: true,
        message: { to },
      });
      await inComponent(async (ctx) => {
        const db = ctx.db as unknown as {
          insert: (table: string, doc: object) => Promise<unknown>;
        };
        await db.insert("events", {
          provider: "resend",
          providerId: "fake-1",
          providerEventId: "pre-upgrade",
          type: "delivered",
          at: 1000,
          orphan: true,
          recipients:
            label === "only another address"
              ? ["victim@elsewhere.io"]
              : ["a@x.io"],
        });
      });
      await drain();
      expect(received).toHaveLength(1);
      if (expected) {
        expect(received[0]).toMatchObject({ recipients: expected });
      } else {
        expect(received[0]).not.toHaveProperty("recipients");
      }
    },
  );
});
