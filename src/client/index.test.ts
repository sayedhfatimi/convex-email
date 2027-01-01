/// <reference types="vite/client" />
import { readFileSync } from "node:fs";
import { makeFunctionReference } from "convex/server";
import { getConvexSize } from "convex/values";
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
import { signUnsubToken } from "../shared/unsubToken.js";
import { register } from "../test.js";
import { Email, type EmailOptions } from "./index.js";

const appModules = import.meta.glob("../../test/app/**/*.*s");

const runtimeConfig = (mail: Email) =>
  (mail as unknown as { config: () => Promise<RuntimeConfig> }).config();

const credentials = makeFunctionReference<"action", Record<string, never>>(
  "credentials:get",
) as unknown as EmailOptions["credentials"];

afterEach(() => {
  vi.useRealTimers();
  resetAdaptersForTesting();
  resetScript();
});

describe("Email", () => {
  test("constructor rejects sendVia outside providers", () => {
    const t = convexTest(appSchema, appModules);
    const component = register(t);
    expect(
      () =>
        new Email(component, {
          providers: ["resend"],
          sendVia: "ses",
          credentials,
        }),
    ).toThrow(/sendVia "ses"/);
  });

  test.each([0, 40])(
    "receiveRaw takes all the mail that Convex passes on, and no more (%i addresses)",
    async (count) => {
      const t = convexTest(appSchema, appModules);
      const email = new Email(register(t), {
        providers: ["resend"],
        sendVia: "resend",
        credentials,
        testAllowlist: Array.from(
          { length: count },
          (_, i) => `somebody.with.a.long.name.${i}@example.com`,
        ),
      });
      const runAction = vi.fn();
      const handIn = (bytes: number) =>
        t.run(async () => {
          await email.receiveRaw({ runAction } as never, {
            mime: new ArrayBuffer(bytes),
            source: "test",
          });
          return null;
        });
      const refused = await handIn(16 * 1024 * 1024).catch(String);
      expect(refused).toMatch(/this one is 16777216 bytes/);
      const max = Number(/can take (\d+) bytes/.exec(String(refused))?.[1]);
      await expect(handIn(max + 1)).rejects.toThrow(`can take ${max} bytes`);
      expect(runAction).not.toHaveBeenCalled();
      await handIn(max);
      // Convex counts the list that the arguments are in.
      const passed = runAction.mock.calls[0]?.[1];
      expect(getConvexSize([passed])).toBe(16 * 1024 * 1024);
    },
  );

  test("constructor rejects Resend inbound without ownDomains", () => {
    const t = convexTest(appSchema, appModules);
    const component = register(t);
    const onInbound = makeFunctionReference<"mutation">(
      "inbound:route",
    ) as unknown as EmailOptions["onInbound"];
    const base = {
      providers: ["resend" as const],
      sendVia: "resend" as const,
      credentials,
      onInbound,
    };
    expect(() => new Email(component, base)).toThrow(/ownDomains/);
    expect(
      () => new Email(component, { ...base, resend: { ownDomains: [] } }),
    ).toThrow(/ownDomains/);
    expect(
      () =>
        new Email(component, {
          ...base,
          resend: { ownDomains: ["example.com"] },
        }),
    ).not.toThrow();
    // No inbound handler, or no Resend: nothing to filter.
    expect(
      () => new Email(component, { ...base, onInbound: undefined }),
    ).not.toThrow();
    expect(
      () =>
        new Email(component, {
          ...base,
          providers: ["ses"],
          sendVia: "ses",
        }),
    ).not.toThrow();
  });

  test("constructor rejects an invalid inboundFetchRate", () => {
    const component = register(convexTest(appSchema, appModules));
    const base = {
      providers: ["resend" as const, "ses" as const],
      sendVia: "resend" as const,
      credentials,
    };
    for (const resend of [
      { perSecond: 0 },
      { perSecond: -1 },
      { perSecond: Number.NaN },
      { perSecond: Number.POSITIVE_INFINITY },
      { perSecond: 1, burst: 1.5 },
      { perSecond: 1, burst: 0 },
    ]) {
      expect(
        () => new Email(component, { ...base, inboundFetchRate: { resend } }),
      ).toThrow(/inboundFetchRate\.resend/);
    }
    expect(
      () =>
        new Email(component, {
          ...base,
          inboundFetchRate: { ses: { perSecond: 0 } },
        }),
    ).toThrow(/inboundFetchRate\.ses/);
    expect(
      () =>
        new Email(component, { ...base, inboundFetchRate: { resend: false } }),
    ).not.toThrow();
    expect(
      () =>
        new Email(component, {
          ...base,
          inboundFetchRate: { ses: { perSecond: 10, burst: 5 } },
        }),
    ).not.toThrow();
  });

  test("constructor rejects an inboundFetchRate key that is not a provider", () => {
    const component = register(convexTest(appSchema, appModules));
    // A plain-JS caller, past the types: the component validator would
    // otherwise refuse every call.
    for (const inboundFetchRate of [
      { postmark: { perSecond: 1 } },
      { postmark: false },
      { resend: { perSecond: 1 }, Resend: { perSecond: 1 } },
    ]) {
      expect(
        () =>
          new Email(component, {
            providers: ["resend"],
            sendVia: "resend",
            credentials,
            inboundFetchRate,
          } as never),
      ).toThrow(/inboundFetchRate: unknown provider "(postmark|Resend)"/);
    }
  });

  test("config() carries inboundFetchRate through unchanged", async () => {
    const t = convexTest(appSchema, appModules);
    const inboundFetchRate = {
      resend: { perSecond: 2, burst: 3 },
      ses: false as const,
    };
    const mail = new Email(register(t), {
      providers: ["resend", "ses"],
      sendVia: "resend",
      credentials,
      inboundFetchRate,
    });
    const config = await t.run(async () => await runtimeConfig(mail));
    expect(config.inboundFetchRate).toEqual(inboundFetchRate);
  });

  test("testMode defaults to true: a send with no options is `test`", async () => {
    vi.useFakeTimers();
    resetScript();
    script.respond = () => ({
      provider: "resend",
      apiKey: "k",
      webhookSecret: "w",
    });
    const fake = createFakeAdapter();
    setAdapterForTesting("resend", fake);
    const t = convexTest(appSchema, appModules);
    const component = register(t);
    const mail = new Email(component, {
      providers: ["resend"],
      sendVia: "resend",
      credentials,
    });
    const id = await t.run(async (ctx) =>
      mail.send(ctx, {
        from: "Me <me@example.com>",
        to: "someone@example.org",
        subject: "hi",
        text: "hello",
      }),
    );
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.run(async (ctx) => mail.status(ctx, id))).toBe("test");
    expect(fake.sent).toHaveLength(0);
  });

  test("forward passes the config and returns the message id", async () => {
    vi.useFakeTimers();
    resetScript();
    script.respond = () => ({
      provider: "resend",
      apiKey: "k",
      webhookSecret: "w",
    });
    setAdapterForTesting("resend", createFakeAdapter());
    const t = convexTest(appSchema, appModules);
    const component = register(t);
    const mail = new Email(component, {
      providers: ["resend"],
      sendVia: "resend",
      credentials,
      testMode: false,
    });
    const buf = readFileSync(
      new URL("../../test/fixtures/multipart-attachment.eml", import.meta.url),
    );
    const config = await t.run(async () => await runtimeConfig(mail));
    await t.action(component.inbound.receiveRaw, {
      config,
      mime: buf.buffer.slice(
        buf.byteOffset,
        buf.byteOffset + buf.byteLength,
      ) as ArrayBuffer,
      source: "router",
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const inbound = await (
      t as unknown as {
        runInComponent: (
          p: string,
          f: (ctx: {
            db: { query: (n: string) => { first: () => Promise<unknown> } };
          }) => Promise<unknown>,
        ) => Promise<unknown>;
      }
    ).runInComponent("email", (ctx) => ctx.db.query("messages").first());
    const inboundId = (inbound as { _id: string })._id;
    const id = await t.run(async (ctx) =>
      mail.forward(ctx, {
        inbound: inboundId,
        from: "Support <support@example.com>",
        to: "ann@x.io",
      }),
    );
    expect(typeof id).toBe("string");
    const view = await t.run(async (ctx) => mail.get(ctx, id));
    expect(view).toMatchObject({ direction: "outbound", forwardOf: inboundId });
  });

  test("purgeInbound passes the default tenant", async () => {
    vi.useFakeTimers();
    resetScript();
    setAdapterForTesting("resend", createFakeAdapter());
    const t = convexTest(appSchema, appModules);
    const component = register(t);
    const options = {
      providers: ["resend" as const],
      sendVia: "resend" as const,
      credentials,
    };
    const mail = new Email(component, { ...options, tenant: "t1" });
    const other = new Email(component, { ...options, tenant: "t2" });
    const config = await t.run(async () => await runtimeConfig(mail));
    const inboundId = await t.action(component.inbound.receiveRaw, {
      config,
      mime: new TextEncoder().encode(
        "From: a@example.com\r\nTo: b@example.com\r\nSubject: s\r\n\r\nhi\r\n",
      ).buffer as ArrayBuffer,
      source: "router",
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    // The component would fall back to its stored default, `t1`: only the
    // client's own tenant can make this miss.
    expect(
      await t.run(async (ctx) => other.purgeInbound(ctx, { id: inboundId })),
    ).toEqual({ purged: false });
    expect(
      await t.run(async (ctx) => mail.purgeInbound(ctx, { id: inboundId })),
    ).toEqual({ purged: true });
  });

  test("cleanup passes orphanedEventsOlderThanMs", async () => {
    const t = convexTest(appSchema, appModules);
    const mail = new Email(register(t), {
      providers: ["resend"],
      sendVia: "resend",
      credentials,
    });
    expect(
      await t.run(async (ctx) =>
        mail.cleanup(ctx, { olderThanMs: 0, orphanedEventsOlderThanMs: 0 }),
      ),
    ).toEqual({ removed: 0, more: false });
    // Only the component checks the value, so a refusal proves it arrived.
    await expect(
      t.run(async (ctx) =>
        mail.cleanup(ctx, { olderThanMs: 0, orphanedEventsOlderThanMs: -1 }),
      ),
    ).rejects.toThrow("orphanedEventsOlderThanMs");
  });

  test("purgeMessage passes the default tenant", async () => {
    vi.useFakeTimers();
    const t = convexTest(appSchema, appModules);
    const component = register(t);
    const options = {
      providers: ["resend" as const],
      sendVia: "resend" as const,
      credentials,
    };
    // Test mode is on by default: the message is stored as `test`, which is final.
    const mail = new Email(component, { ...options, tenant: "t1" });
    const other = new Email(component, { ...options, tenant: "t2" });
    const id = await t.run(async (ctx) =>
      mail.send(ctx, {
        from: "Me <me@example.com>",
        to: "someone@example.org",
        subject: "hi",
        text: "hello",
      }),
    );
    // The component would fall back to its stored default, `t1`: only the
    // client's own tenant can make this miss.
    expect(await t.run(async (ctx) => other.purgeMessage(ctx, { id }))).toEqual(
      { purged: false },
    );
    expect(
      await t.run(async (ctx) => other.purgeMessage(ctx, { id, tenant: "t1" })),
    ).toEqual({ purged: true });
    expect(await t.run(async (ctx) => mail.get(ctx, id))).toBeNull();
  });

  test("testMode: false sends for real", async () => {
    vi.useFakeTimers();
    resetScript();
    script.respond = () => ({
      provider: "resend",
      apiKey: "k",
      webhookSecret: "w",
    });
    const fake = createFakeAdapter();
    setAdapterForTesting("resend", fake);
    const t = convexTest(appSchema, appModules);
    const mail = new Email(register(t), {
      providers: ["resend"],
      sendVia: "resend",
      credentials,
      testMode: false,
    });
    const id = await t.run(async (ctx) =>
      mail.send(ctx, {
        from: "Me <me@example.com>",
        to: "someone@example.org",
        subject: "hi",
        text: "hello",
      }),
    );
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.run(async (ctx) => mail.status(ctx, id))).toBe("sent");
    expect(fake.sent).toHaveLength(1);
  });

  test("resend.ownDomains are trimmed, lower-cased and lose a leading @", async () => {
    vi.useFakeTimers();
    resetScript();
    setAdapterForTesting("resend", createFakeAdapter());
    const t = convexTest(appSchema, appModules);
    const mail = new Email(register(t), {
      providers: ["resend"],
      sendVia: "resend",
      credentials,
      resend: { ownDomains: [" @Mail.Example.COM ", "Other.io", "  "] },
    });
    await t.run(async (ctx) =>
      mail.send(ctx, {
        from: "me@mail.example.com",
        to: "someone@example.org",
        subject: "hi",
        text: "hello",
      }),
    );
    const config = (await (
      t as unknown as {
        runInComponent: (
          path: string,
          fn: (ctx: {
            db: { query: (t: "config") => { first: () => Promise<unknown> } };
          }) => Promise<unknown>,
        ) => Promise<unknown>;
      }
    ).runInComponent("email", (ctx) => ctx.db.query("config").first())) as {
      adapterOptions: { resend?: { ownDomains: string[] } };
    };
    expect(config.adapterOptions.resend?.ownDomains).toEqual([
      "mail.example.com",
      "other.io",
    ]);
    // Entries that normalise to nothing do not satisfy the inbound check.
    const onInbound = makeFunctionReference<"mutation">(
      "inbound:route",
    ) as unknown as EmailOptions["onInbound"];
    expect(
      () =>
        new Email(register(convexTest(appSchema, appModules)), {
          providers: ["resend"],
          sendVia: "resend",
          credentials,
          onInbound,
          resend: { ownDomains: [" ", "@"] },
        }),
    ).toThrow(/ownDomains/);
  });

  test("tenantPathPrefix must start and end with a slash", () => {
    const t = convexTest(appSchema, appModules);
    const mail = new Email(register(t), {
      providers: ["resend"],
      sendVia: "resend",
      credentials,
    });
    expect(() =>
      mail.webhookHandler("ses", { tenantPathPrefix: "/email/webhook/ses" }),
    ).toThrow(/start and end with/);
  });
});

describe("unsubscribe confirm page (no redirectTo)", () => {
  const SECRET = "page-secret";
  async function app() {
    vi.useFakeTimers();
    resetScript();
    script.respond = () => ({ unsubscribeSecret: SECRET });
    const t = convexTest(appSchema, appModules);
    const component = register(t);
    return { t, component };
  }
  const unsubs = (t: Awaited<ReturnType<typeof app>>, address: string) =>
    t.t.run(async (ctx) =>
      ctx.runQuery(t.component.unsubscribe.list, { address }),
    );

  test("GET renders one confirm form posting the token back; POSTing it records", async () => {
    const a = await app();
    const token = await signUnsubToken(SECRET, {
      address: "page@example.org",
      category: "news",
    });
    const res = await a.t.fetch(`/unsub?t=${token}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain('<form method="post" action="/unsub">');
    expect(html.match(/<form/g)).toHaveLength(1);
    expect(html.match(/<button/g)).toHaveLength(1);
    // Nothing from the request but the token; nothing about the address.
    expect(html).not.toContain("page@example.org");
    expect(html).not.toContain("news");
    expect(await unsubs(a, "page@example.org")).toHaveLength(0);

    const posted = /name="t" value="([^"]*)"/.exec(html)?.[1] ?? "";
    expect(posted).toBe(token);
    const post = await a.t.fetch("/unsub", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ t: posted }).toString(),
    });
    expect(post.status).toBe(200);
    expect(await unsubs(a, "page@example.org")).toHaveLength(1);
  });

  test("an invalid link is a 400 that echoes nothing", async () => {
    const a = await app();
    const bad = '"><script>alert(1)</script>';
    const res = await a.t.fetch(`/unsub?t=${encodeURIComponent(bad)}`);
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).not.toContain("script");
    expect(text).not.toContain("<");
  });
});

describe("webhook entry points", () => {
  const event = {
    providerId: "p-hook",
    providerEventId: "e-hook",
    type: "delivered" as const,
    at: 1000,
    recipients: ["a@x.io"],
    recipientsNamed: true,
  };
  async function app() {
    vi.useFakeTimers();
    resetScript();
    script.respond = () => ({
      provider: "resend",
      apiKey: "k",
      webhookSecret: "w",
    });
    setAdapterForTesting(
      "resend",
      createFakeAdapter({
        parsed: { events: [event], inbound: [], ignored: 0 },
      }),
    );
    const t = convexTest(appSchema, appModules);
    register(t);
    const events = async () =>
      (await (
        t as unknown as {
          runInComponent: (
            path: string,
            fn: (ctx: {
              db: {
                query: (t: "events") => { collect: () => Promise<unknown[]> };
              };
            }) => Promise<unknown[]>,
          ) => Promise<unknown[]>;
        }
      ).runInComponent("email", (ctx) => ctx.db.query("events").collect())) as {
        providerEventId: string;
        tenant?: string;
      }[];
    return { t, events };
  }
  const post = (t: Awaited<ReturnType<typeof app>>["t"], path: string) =>
    t.fetch(path, { method: "POST", body: "{}" });

  test("webhookHandler still rejects a bad tenant path with 400", async () => {
    const a = await app();
    const res = await post(a.t, "/webhook/one/two");
    expect(res.status).toBe(400);
    expect(await res.text()).toBe("invalid tenant");
    expect(await a.events()).toHaveLength(0);
  });

  test("handleWebhook processes a verified event like webhookHandler", async () => {
    const viaHandler = await app();
    const r1 = await post(viaHandler.t, "/webhook");
    const viaOwn = await app();
    const r2 = await post(viaOwn.t, "/own/webhook");
    expect(r2.status).toBe(r1.status);
    expect(r2.status).toBe(200);
    expect(await r2.text()).toBe(await r1.text());
    expect(await viaOwn.events()).toEqual(await viaHandler.events());
    expect(await viaOwn.events()).toHaveLength(1);
  });

  test("handleWebhook with tenant scopes like the prefix route", async () => {
    const own = await app();
    expect((await post(own.t, "/own/webhook-t1")).status).toBe(200);
    const prefixed = await app();
    expect((await post(prefixed.t, "/webhook/t1")).status).toBe(200);
    const stored = await own.events();
    expect(stored).toHaveLength(1);
    expect(stored[0]?.tenant).toBe("t1");
    expect(await prefixed.events()).toEqual(stored);
  });
});
