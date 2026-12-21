/// <reference types="vite/client" />
import { defineSchema } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  createFakeAdapter,
  type FakeScript,
} from "../../../src/adapters/fake.js";
import {
  resetAdaptersForTesting,
  setAdapterForTesting,
} from "../../../src/adapters/registry.js";
import { register } from "../../../src/test.js";
import { api, internal } from "../_generated/api.js";
import { mail } from "../email.js";
import exampleSchema from "../schema.js";
import {
  auditEvents,
  auditedMessages,
  sendAudited,
  staff,
} from "./auditTrail.js";

// `../email` and `../http` read these when the modules load, before any hook
// runs. Test mode lets only the customer's address through.
vi.hoisted(() => {
  process.env.CONVEX_SITE_URL ??= "https://example.convex.site";
  process.env.EMAIL_OWN_DOMAINS ??= "example.com";
  process.env.EMAIL_APP_URL ??= "https://app.example.com";
  process.env.EMAIL_TEST_ALLOWLIST = "customer@example.org";
});

// From the project root: a glob through `../` keys this folder as `./`.
const modules = import.meta.glob([
  "/example/convex/**/*.*s",
  "!/example/convex/**/*.test.ts",
]);

// The guide's tables, next to the example app's own.
const schema = defineSchema({
  ...exampleSchema.tables,
  staff,
  auditedMessages,
  auditEvents,
});

type InComponent = {
  runInComponent: <T>(
    path: string,
    fn: (ctx: {
      db: { query: (table: string) => { collect: () => Promise<unknown[]> } };
    }) => Promise<T>,
  ) => Promise<T>;
};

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

/** Ann is staff with no tenant; Bob works for acme; Mallory is a customer. */
async function setup() {
  const script: Partial<FakeScript> = {};
  const fake = createFakeAdapter(script);
  setAdapterForTesting("resend", fake);
  const t = convexTest(schema, modules);
  register(t);
  await t.run(async (ctx) => {
    await ctx.db.insert("staff", { tokenIdentifier: "https://issuer|ann" });
    await ctx.db.insert("staff", {
      tokenIdentifier: "https://issuer|bob",
      tenant: "acme",
    });
  });
  /** The component's rows of one table. */
  const inComponent = async (table: string) =>
    await (t as unknown as InComponent).runInComponent("email", (ctx) =>
      ctx.db.query(table).collect(),
    );
  /** Sends a receipt through `sendAudited` and delivers it to the provider. */
  const sendReceipt = async () => {
    const messageId = await t.run(async (ctx) =>
      sendAudited(ctx, {
        from: "Shop <shop@example.com>",
        to: "customer@example.org",
        subject: "Your receipt",
        text: "Thanks for your order.",
      }),
    );
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const row = await t.run(async (ctx) =>
      ctx.db
        .query("auditedMessages")
        .withIndex("by_message", (q) => q.eq("messageId", messageId))
        .unique(),
    );
    if (!row) throw new Error("sendAudited wrote no row");
    return { messageId, rowId: row._id };
  };
  /** The provider reports events for the fake's first send, by webhook. */
  const webhook = async (
    events: { type: "sent" | "delivered"; at: number }[],
  ) => {
    script.parsed = {
      events: events.map((e, i) => ({
        providerId: "fake-1",
        providerEventId: `evt-${e.type}-${i}`,
        type: e.type,
        at: e.at,
        recipients: ["customer@example.org"],
        recipientsNamed: true,
      })),
      inbound: [],
      ignored: 0,
    };
    const res = await t.fetch("/email/webhook/resend", {
      method: "POST",
      body: "{}",
    });
    expect(res.status).toBe(200);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
  };
  return {
    t,
    fake,
    inComponent,
    sendReceipt,
    webhook,
    ann: t.withIdentity({ tokenIdentifier: "https://issuer|ann" }),
    bob: t.withIdentity({ tokenIdentifier: "https://issuer|bob" }),
    // Signed in, but a customer: no `staff` row.
    mallory: t.withIdentity({ tokenIdentifier: "https://issuer|mallory" }),
  };
}

describe("audit-trail guide: timeline", () => {
  test("timeline rejects non-staff", async () => {
    const { t, mallory, sendReceipt } = await setup();
    const { rowId } = await sendReceipt();
    await expect(
      t.query(api.guides.auditTrail.timeline, { id: rowId }),
    ).rejects.toThrow("not signed in");
    await expect(
      mallory.query(api.guides.auditTrail.timeline, { id: rowId }),
    ).rejects.toThrow("not a staff member");
  });

  test("timeline refuses a row of another tenant", async () => {
    const { t, ann, bob, sendReceipt } = await setup();
    // Ann's row (no tenant): Bob, who works for acme, may not read it.
    const { rowId } = await sendReceipt();
    // A row that existed once and is gone.
    const goneId = await t.run(async (ctx) => {
      const id = await ctx.db.insert("auditedMessages", {
        messageId: "gone",
        subject: "gone",
        at: 0,
      });
      await ctx.db.delete(id);
      return id;
    });
    const error = async (p: Promise<unknown>) =>
      await p.then(
        () => "no error",
        (e: Error) => e.message,
      );
    const missing = await error(
      ann.query(api.guides.auditTrail.timeline, { id: goneId }),
    );
    expect(missing).toContain("no such message");
    const otherTenant = await error(
      bob.query(api.guides.auditTrail.timeline, { id: rowId }),
    );
    expect(otherTenant).toBe(missing);
    // Ann, of the row's tenant, may.
    expect(
      await ann.query(api.guides.auditTrail.timeline, { id: rowId }),
    ).toEqual([]);
  });

  test("duplicate events appear once in timeline", async () => {
    const { t, ann, sendReceipt, webhook } = await setup();
    const { messageId, rowId } = await sendReceipt();
    // The component stores both events. `sent` came before `onEvent` was
    // wired, so only `delivered` reached the app, and it reached it twice.
    await webhook([
      { type: "sent", at: 1_000 },
      { type: "delivered", at: 2_000 },
    ]);
    for (let i = 0; i < 2; i++) {
      await t.mutation(internal.guides.auditTrail.recordEvent, {
        messageId,
        type: "delivered",
        at: 2_000,
        tags: {},
      });
    }
    expect(
      await ann.query(api.guides.auditTrail.timeline, { id: rowId }),
    ).toEqual([
      { type: "sent", at: 1_000 },
      { type: "delivered", at: 2_000 },
    ]);
  });
});

describe("audit-trail guide: recordEvent", () => {
  test("recordEvent ignores a message the app didn't audit", async () => {
    const { t } = await setup();
    const messageId = await t.run(async (ctx) =>
      mail.send(ctx, {
        from: "Shop <shop@example.com>",
        to: "customer@example.org",
        subject: "Not audited",
        text: "Sent with mail.send directly.",
      }),
    );
    await t.mutation(internal.guides.auditTrail.recordEvent, {
      messageId,
      type: "delivered",
      at: 2_000,
      tags: {},
    });
    expect(
      await t.run(async (ctx) => ctx.db.query("auditEvents").collect()),
    ).toEqual([]);
  });

  test("recordEvent copies the tenant from the app's row", async () => {
    const { t } = await setup();
    const messageId = await t.run(async (ctx) =>
      sendAudited(ctx, {
        tenant: "acme",
        from: "Shop <shop@example.com>",
        to: "customer@example.org",
        subject: "Your receipt",
        text: "Thanks for your order.",
      }),
    );
    // What `onEvent` receives: no tenant on the event.
    await t.mutation(internal.guides.auditTrail.recordEvent, {
      messageId,
      type: "delivered",
      at: 2_000,
      tags: {},
    });
    expect(
      await t.run(async (ctx) => ctx.db.query("auditEvents").collect()),
    ).toEqual([
      expect.objectContaining({
        tenant: "acme",
        messageId,
        type: "delivered",
      }),
    ]);
  });

  test("recordEvent rows survive a purge", async () => {
    const { t, ann, inComponent, sendReceipt, webhook } = await setup();
    const { messageId, rowId } = await sendReceipt();
    await webhook([{ type: "delivered", at: 2_000 }]);
    // What `onEvent` receives for that event.
    await t.mutation(internal.guides.auditTrail.recordEvent, {
      messageId,
      type: "delivered",
      at: 2_000,
      tags: {},
    });
    expect(await inComponent("events")).toHaveLength(1);

    // The purge deletes the component's message and its events.
    vi.advanceTimersByTime(1_000);
    const { more } = await t.run(async (ctx) =>
      mail.cleanup(ctx, { olderThanMs: 0, purge: true }),
    );
    expect(more).toBe(false);
    expect(await t.run(async (ctx) => mail.get(ctx, messageId))).toBeNull();
    expect(await inComponent("messages")).toEqual([]);
    expect(await inComponent("events")).toEqual([]);

    // The app's rows remain, and so does the timeline.
    expect(
      await ann.query(api.guides.auditTrail.timeline, { id: rowId }),
    ).toEqual([{ type: "delivered", at: 2_000 }]);
    const kept = await t.run(async (ctx) =>
      ctx.db.query("auditEvents").collect(),
    );
    expect(kept).toEqual([
      expect.objectContaining({ messageId, type: "delivered", at: 2_000 }),
    ]);
  });
});
