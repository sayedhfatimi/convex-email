/// <reference types="vite/client" />
import { defineSchema } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createFakeAdapter } from "../../src/adapters/fake.js";
import {
  resetAdaptersForTesting,
  setAdapterForTesting,
} from "../../src/adapters/registry.js";
import { signUnsubToken } from "../../src/shared/unsubToken.js";
import { register } from "../../src/test.js";
import { internal } from "./_generated/api.js";

const modules = import.meta.glob(["./**/*.*s", "!./**/*.test.ts"]);

const SECRET = "example-unsubscribe-secret";

type Db = {
  query: (table: string) => { collect: () => Promise<unknown[]> };
  system: { query: (table: string) => { collect: () => Promise<unknown[]> } };
};
type InComponent = {
  runInComponent: <T>(
    path: string,
    fn: (ctx: { db: Db }) => Promise<T>,
  ) => Promise<T>;
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("EMAIL_OWN_DOMAINS", "example.com");
  vi.stubEnv("EMAIL_TEST_ALLOWLIST", "tester@example.org");
  vi.stubEnv("RESEND_API_KEY", "re_example_key");
  vi.stubEnv("RESEND_WEBHOOK_SECRET", "whsec_example");
  vi.stubEnv("EMAIL_UNSUBSCRIBE_SECRET", SECRET);
  vi.stubEnv("AWS_REGION", "eu-west-1");
  vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIAEXAMPLE");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "aws_example_secret");
  vi.stubEnv("SES_CONFIGURATION_SET", "example-set");
  vi.stubEnv("CONVEX_SITE_URL", "https://example.convex.site");
  vi.stubEnv("EMAIL_APP_URL", "https://app.example.com");
  vi.stubEnv("SES_TOPIC_ARNS", "arn:aws:sns:eu-west-1:1:topic");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  resetAdaptersForTesting();
});

function setup() {
  const fake = createFakeAdapter();
  setAdapterForTesting("resend", fake);
  const t = convexTest(defineSchema({}), modules);
  const component = register(t);
  const all = async <T>(table: string) =>
    await (t as unknown as InComponent)
      .runInComponent("email", (ctx) => ctx.db.query(table).collect())
      .then((rows) => rows as T[]);
  return { t, fake, component, all };
}

describe("example app", () => {
  test("a mutation sends through the fake adapter and status reaches sent", async () => {
    // The app is in test mode with one allowlisted recipient, so it reaches the provider.
    const { t, fake } = setup();
    const id = await t.mutation(internal.email.sendHello, {
      to: "tester@example.org",
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.query(internal.email.status, { id })).toBe("sent");
    expect(fake.sent).toHaveLength(1);
  });

  test("a recipient outside the allowlist is held in test mode", async () => {
    const { t, fake } = setup();
    const id = await t.mutation(internal.email.sendHello, {
      to: "real@customer.io",
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.query(internal.email.status, { id })).toBe("test");
    expect(fake.sent).toHaveLength(0);
  });

  test("the resend webhook route returns 401 for a bad signature", async () => {
    const { t } = setup();
    setAdapterForTesting(
      "resend",
      createFakeAdapter({
        verify: { ok: false, status: 401, reason: "bad signature" },
      }),
    );
    const res = await t.fetch("/email/webhook/resend", {
      method: "POST",
      body: "{}",
      headers: { "svix-signature": "v1,bad" },
    });
    expect(res.status).toBe(401);
    expect(await res.text()).toBe("rejected");
  });

  test("a webhook route with a tenant prefix passes the path segment as the tenant", async () => {
    const { t } = setup();
    const seen: (string | undefined)[] = [];
    const inner = createFakeAdapter();
    setAdapterForTesting("ses", {
      ...inner,
      name: "ses",
      verifyWebhook: async (creds, req) => {
        seen.push(req.tenant);
        return await inner.verifyWebhook(creds, req);
      },
    });
    const res = await t.fetch("/email/webhook/ses/t1", {
      method: "POST",
      body: "{}",
    });
    expect(res.status).toBe(200);
    // The plain route has no tenant.
    await t.fetch("/email/webhook/ses", { method: "POST", body: "{}" });
    expect(seen).toEqual(["t1", undefined]);
  });

  test.each([
    ["no segment", "/email/webhook/ses/"],
    ["extra segments", "/email/webhook/ses/x/t1"],
    ["encoded slash", "/email/webhook/ses/a%2Fb"],
    ["NUL", "/email/webhook/ses/a%00b"],
    ["LF", "/email/webhook/ses/a%0Ab"],
    ["over-long", `/email/webhook/ses/${"x".repeat(129)}`],
    ["trailing slash", "/email/webhook/ses/t1/"],
  ])("a bad tenant path (%s) is rejected with 400", async (_name, path) => {
    const { t } = setup();
    const res = await t.fetch(path, { method: "POST", body: "{}" });
    expect(res.status).toBe(400);
  });

  test("a tenant the app does not know fails verification and nothing is stored", async () => {
    const { t, all } = setup();
    setAdapterForTesting("ses", createFakeAdapter());
    const res = await t.fetch("/email/webhook/ses/stranger", {
      method: "POST",
      body: "{}",
    });
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("verification error");
    expect(await all("events")).toHaveLength(0);
  });

  test("an unsubscribe POST with a valid token returns 200 and records it", async () => {
    const { t, component } = setup();
    const token = await signUnsubToken(SECRET, {
      address: "tester@example.org",
      category: "news",
    });
    const res = await t.fetch(`/email/unsubscribe?t=${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
    });
    expect(res.status).toBe(200);
    const rows = await t.run(async (ctx) =>
      ctx.runQuery(component.unsubscribe.list, {
        address: "tester@example.org",
      }),
    );
    expect(rows.map((r) => r.category)).toEqual(["news"]);
  });

  test("an unsubscribe POST with the token in the form body works; a bad token is 400", async () => {
    const { t, component } = setup();
    const token = await signUnsubToken(SECRET, {
      address: "form@example.org",
      category: "news",
    });
    const ok = await t.fetch("/email/unsubscribe", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ t: token }).toString(),
    });
    expect(ok.status).toBe(200);
    const bad = await t.fetch(`/email/unsubscribe?t=${token}x`, {
      method: "POST",
    });
    expect(bad.status).toBe(400);
    expect(await bad.text()).not.toContain(token);
    const none = await t.fetch("/email/unsubscribe", { method: "POST" });
    expect(none.status).toBe(400);
    const rows = await t.run(async (ctx) =>
      ctx.runQuery(component.unsubscribe.list, { address: "form@example.org" }),
    );
    expect(rows).toHaveLength(1);
  });

  test("an unsubscribe GET redirects with the outcome and token and records nothing", async () => {
    const { t, component } = setup();
    const token = await signUnsubToken(SECRET, {
      address: "get@example.org",
      category: "news",
    });
    const ok = await t.fetch(`/email/unsubscribe?t=${token}`, {
      method: "GET",
      redirect: "manual",
    });
    expect(ok.status).toBe(302);
    expect(ok.headers.get("location")).toBe(
      `https://app.example.com/unsubscribed?ok=1&category=news&t=${encodeURIComponent(token)}`,
    );
    const bad = await t.fetch("/email/unsubscribe?t=nope", {
      method: "GET",
      redirect: "manual",
    });
    expect(bad.status).toBe(302);
    expect(bad.headers.get("location")).toBe(
      "https://app.example.com/unsubscribed?ok=0",
    );
    const rows = await t.run(async (ctx) =>
      ctx.runQuery(component.unsubscribe.list, { address: "get@example.org" }),
    );
    expect(rows).toHaveLength(0);
  });

  test("cleanup removes bodies and attachment files but keeps the row and events", async () => {
    const { t, component, all } = setup();
    const id = await t.mutation(internal.email.sendHello, {
      to: "tester@example.org",
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const storage = () =>
      (t as unknown as InComponent).runInComponent("email", (ctx) =>
        ctx.db.system.query("_storage").collect(),
      );
    expect((await storage()).length).toBeGreaterThan(0);
    // A file stored but never sent, and a recent one that must survive.
    const loose = await t.run(async (ctx) =>
      ctx.runMutation(component.attachments.store, {
        bytes: new TextEncoder().encode("loose").buffer as ArrayBuffer,
        filename: "loose.txt",
        contentType: "text/plain",
      }),
    );
    vi.advanceTimersByTime(10 * 24 * 60 * 60 * 1000);
    const recent = await t.run(async (ctx) =>
      ctx.runMutation(component.attachments.store, {
        bytes: new TextEncoder().encode("recent").buffer as ArrayBuffer,
        filename: "recent.txt",
        contentType: "text/plain",
      }),
    );

    const result = await t.mutation(internal.email.cleanup, {});
    expect(result).toEqual({ removed: 0, more: false }); // 90 days: nothing yet
    const day = 24 * 60 * 60 * 1000;
    const out = await t.run(async (ctx) =>
      ctx.runMutation(component.cleanup.run, { olderThanMs: 5 * day }),
    );
    expect(out.more).toBe(false);
    // html + text of the message, plus the loose attachment.
    expect(out.removed).toBe(3);

    const rows = await all<{ _id: string; htmlStorageId?: string }>("messages");
    expect(rows).toHaveLength(1);
    expect(rows[0]?._id).toBe(id);
    expect(rows[0]?.htmlStorageId).toBeUndefined();
    expect(await t.query(internal.email.status, { id })).toBe("sent");
    const attachments = await all<{ _id: string }>("attachments");
    expect(attachments.map((a) => a._id)).toEqual([recent]);
    expect(attachments.some((a) => a._id === loose)).toBe(false);
    expect(await storage()).toHaveLength(1);

    // Running again finds nothing more to do.
    const again = await t.run(async (ctx) =>
      ctx.runMutation(component.cleanup.run, { olderThanMs: 5 * day }),
    );
    expect(again).toEqual({ removed: 0, more: false });
  });
});
