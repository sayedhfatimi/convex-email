/// <reference types="vite/client" />
import { defineSchema, httpRouter } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createFakeAdapter } from "../../src/adapters/fake.js";
import {
  resetAdaptersForTesting,
  setAdapterForTesting,
} from "../../src/adapters/registry.js";
import { register } from "../../src/test.js";
import {
  filteredResendWebhook,
  mailbox,
  notificationPreferences,
  staff,
} from "./readmeExamples.js";
import exampleSchema from "./schema.js";

// `./email` reads these when the module loads, before any hook runs.
vi.hoisted(() => {
  process.env.CONVEX_SITE_URL ??= "https://example.convex.site";
  process.env.EMAIL_OWN_DOMAINS ??= "example.com";
});

// The README mounts `filteredResendWebhook` in your own router; the example
// app's `http.ts` mounts the stock handler, so this test swaps its router.
const router = httpRouter();
router.route({
  path: "/email/webhook/resend",
  method: "POST",
  handler: filteredResendWebhook,
});
const modules = {
  ...import.meta.glob(["./**/*.*s", "!./**/*.test.ts"]),
  "./http.ts": async () => ({ default: router }),
};

// The README's tables, next to the example app's own.
const schema = defineSchema({
  ...exampleSchema.tables,
  mailbox,
  staff,
  notificationPreferences,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("RESEND_API_KEY", "re_example_key");
  vi.stubEnv("RESEND_WEBHOOK_SECRET", "whsec_example");
  vi.stubEnv("EMAIL_UNSUBSCRIBE_SECRET", "example-unsubscribe-secret");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  resetAdaptersForTesting();
});

function setup() {
  const fake = createFakeAdapter();
  const verify = vi.spyOn(fake, "verifyWebhook");
  setAdapterForTesting("resend", fake);
  const t = convexTest(schema, modules);
  register(t);
  const post = async (body: string) => {
    const res = await t.fetch("/email/webhook/resend", {
      method: "POST",
      body,
    });
    return { status: res.status, text: await res.text() };
  };
  return { verify, post };
}

const received = (data: Record<string, unknown>) =>
  JSON.stringify({ type: "email.received", data });

describe("filteredResendWebhook end to end", () => {
  test("mail for one of my domains reaches handleWebhook with the body intact", async () => {
    const { verify, post } = setup();
    const body = received({ to: ["Support <support@example.com>"] });
    expect(await post(body)).toEqual({ status: 200, text: "ok" });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(verify.mock.calls[0]?.[1].body).toBe(body);
  });

  test("another domain, a look-alike domain and a non-JSON body are ignored", async () => {
    const { verify, post } = setup();
    for (const [name, body] of [
      ["another domain", received({ to: ["a@other.org"] })],
      ["look-alike domain", received({ to: ["a@evil-example.com"] })],
      ["non-JSON body", "not json"],
    ] as const) {
      expect(await post(body), name).toEqual({ status: 200, text: "ignored" });
    }
    expect(verify).not.toHaveBeenCalled();
  });

  test("received_for alone is enough", async () => {
    const { verify, post } = setup();
    const body = received({
      to: ["a@other.org"],
      received_for: ["support@example.com"],
    });
    expect(await post(body)).toEqual({ status: 200, text: "ok" });
    expect(verify).toHaveBeenCalledTimes(1);
  });
});
