import { afterEach, describe, expect, it } from "vitest";
import type { OutboundPayload } from "../shared/types.js";
import { createFakeAdapter } from "./fake.js";
import {
  getAdapter,
  registerAdapter,
  resetAdaptersForTesting,
  setAdapterForTesting,
} from "./registry.js";

const payload: OutboundPayload = {
  from: "a@x.io",
  to: ["b@y.io"],
  cc: [],
  bcc: [],
  replyTo: [],
  subject: "hi",
  text: "hello",
  headers: [],
  attachments: [],
  stream: "transactional",
  tags: {},
};

afterEach(() => resetAdaptersForTesting());

describe("fake adapter", () => {
  it("records each send and returns scripted results in order", async () => {
    const fake = createFakeAdapter({
      sendResults: [
        { ok: false, retryable: true, error: "429" },
        { ok: true, providerId: "p1" },
      ],
    });
    const creds = { provider: "fake" as const };
    expect(await fake.send(creds, payload)).toEqual({
      ok: false,
      retryable: true,
      error: "429",
    });
    expect(await fake.send(creds, payload)).toEqual({
      ok: true,
      providerId: "p1",
    });
    expect(fake.sent).toHaveLength(2);
    expect(fake.sent[0]).toBe(payload);
  });

  it("defaults to successful sends with distinct ids", async () => {
    const fake = createFakeAdapter();
    const creds = { provider: "fake" as const };
    const a = await fake.send(creds, payload);
    const b = await fake.send(creds, payload);
    expect(a).toMatchObject({ ok: true });
    expect(b).toMatchObject({ ok: true });
    expect(a).not.toEqual(b);
  });

  it("returns the scripted verification and canned parse", async () => {
    const parsed = {
      events: [],
      inbound: [],
      ignored: 3,
    };
    const fake = createFakeAdapter({
      verify: { ok: false, status: 401, reason: "bad signature" },
      parsed,
    });
    expect(
      await fake.verifyWebhook({ provider: "fake" }, { headers: {}, body: "" }),
    ).toEqual({ ok: false, status: 401, reason: "bad signature" });
    expect(fake.parseWebhook({}, "d1", {})).toBe(parsed);
  });

  it("exposes scripted capabilities", () => {
    const fake = createFakeAdapter({ capabilities: { inbound: false } });
    expect(fake.capabilities.inbound).toBe(false);
    expect(fake.capabilities.events).toContain("delivered");
  });
});

describe("registry", () => {
  it("throws for an unregistered adapter", () => {
    expect(() => getAdapter("resend")).toThrow("adapter not available: resend");
  });

  it("keys by provider name, not adapter name", () => {
    const fake = createFakeAdapter();
    setAdapterForTesting("resend", fake);
    expect(getAdapter("resend")).toBe(fake);
    expect(() => getAdapter("ses")).toThrow("adapter not available: ses");
    resetAdaptersForTesting();
    expect(() => getAdapter("resend")).toThrow();
  });

  it("registers real adapters and lets test overrides win", () => {
    const real = { ...createFakeAdapter(), name: "ses" as const };
    registerAdapter(real);
    expect(getAdapter("ses")).toBe(real);
    const fake = createFakeAdapter();
    setAdapterForTesting("ses", fake);
    expect(getAdapter("ses")).toBe(fake);
    resetAdaptersForTesting();
    expect(getAdapter("ses")).toBe(real);
  });
});
