/// <reference types="vite/client" />
import { defineSchema } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createFakeAdapter } from "../../../src/adapters/fake.js";
import {
  resetAdaptersForTesting,
  setAdapterForTesting,
} from "../../../src/adapters/registry.js";
import { signUnsubToken } from "../../../src/shared/unsubToken.js";
import { register } from "../../../src/test.js";
import { api, internal } from "../_generated/api.js";
import { mail } from "../email.js";
import exampleSchema from "../schema.js";
import { subscribers } from "./newsletter.js";

// `../email` and `../http` read these when the modules load, before any hook
// runs. Test mode lets only Ann's and Bob's addresses through.
vi.hoisted(() => {
  process.env.CONVEX_SITE_URL ??= "https://example.convex.site";
  process.env.EMAIL_OWN_DOMAINS ??= "example.com";
  process.env.EMAIL_APP_URL ??= "https://app.example.com";
  process.env.EMAIL_TEST_ALLOWLIST = "ann@example.org,bob@example.org";
});

const SECRET = "example-unsubscribe-secret";

// From the project root: a glob through `../` keys this folder as `./`.
const modules = import.meta.glob([
  "/example/convex/**/*.*s",
  "!/example/convex/**/*.test.ts",
]);

// The guide's table, next to the example app's own.
const schema = defineSchema({ ...exampleSchema.tables, subscribers });

type InComponent = {
  runInComponent: <T>(
    path: string,
    fn: (ctx: {
      db: { query: (table: string) => { collect: () => Promise<unknown[]> } };
    }) => Promise<T>,
  ) => Promise<T>;
};

type Outbound = {
  _id: string;
  direction: string;
  to: string[];
  stream: string;
  category?: string;
  status: string;
  suppressedRecipients: string[];
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("RESEND_API_KEY", "re_example_key");
  vi.stubEnv("RESEND_WEBHOOK_SECRET", "whsec_example");
  vi.stubEnv("EMAIL_UNSUBSCRIBE_SECRET", SECRET);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  resetAdaptersForTesting();
});

function setup() {
  const fake = createFakeAdapter();
  setAdapterForTesting("resend", fake);
  const t = convexTest(schema, modules);
  const component = register(t);
  /** The component's outbound message rows. */
  const outbound = async () =>
    (
      (await (t as unknown as InComponent).runInComponent("email", (ctx) =>
        ctx.db.query("messages").collect(),
      )) as Outbound[]
    ).filter((m) => m.direction === "outbound");
  /** A signed-in person with a verified address. */
  const person = (email: string) =>
    t.withIdentity({ email, emailVerified: true });
  const issue = { subject: "This month", html: "<p>News.</p>" };
  const sendIssue = () =>
    t.mutation(internal.guides.newsletter.sendIssue, issue);
  /** Runs delivery; returns the recipients of what reached the provider. */
  const deliver = async () => {
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    return fake.sent.map((m) => m.to);
  };
  return { t, component, outbound, person, sendIssue, deliver };
}

describe("newsletter guide: setSubscribed", () => {
  test("rejects a signed-out caller", async () => {
    const { t } = setup();
    await expect(
      t.mutation(api.guides.newsletter.setSubscribed, { on: true }),
    ).rejects.toThrow("not signed in");
  });

  test("rejects an unverified email", async () => {
    const { t } = setup();
    await expect(
      t
        .withIdentity({ email: "victim@example.org" })
        .mutation(api.guides.newsletter.setSubscribed, { on: true }),
    ).rejects.toThrow("email not verified");
    expect(
      await t.run(async (ctx) => ctx.db.query("subscribers").collect()),
    ).toEqual([]);
  });

  test("stores the caller's own lower-cased address", async () => {
    const { t, person } = setup();
    await person(" Ann@Example.ORG ").mutation(
      api.guides.newsletter.setSubscribed,
      { on: true },
    );
    await person("ann@example.org").mutation(
      api.guides.newsletter.setSubscribed,
      { on: false },
    );
    const rows = await t.run(async (ctx) =>
      ctx.db.query("subscribers").collect(),
    );
    expect(rows).toEqual([
      expect.objectContaining({
        address: "ann@example.org",
        subscribed: false,
      }),
    ]);
  });

  test("re-subscribing after a one-click unsubscribe clears the component's opt-out", async () => {
    const { t, component, outbound, person, sendIssue, deliver } = setup();
    const ann = person("ann@example.org");
    await ann.mutation(api.guides.newsletter.setSubscribed, { on: true });

    // Ann presses Unsubscribe in her mail client: the component records the
    // opt-out, then calls `onUnsubscribe` (here, directly).
    const token = await signUnsubToken(SECRET, {
      address: "ann@example.org",
      category: "newsletter",
    });
    const res = await t.fetch(`/email/unsubscribe?t=${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
    });
    expect(res.status).toBe(200);
    await t.mutation(internal.guides.newsletter.onNewsletterUnsubscribe, {
      address: "ann@example.org",
      category: "newsletter",
      at: Date.now(),
    });
    expect(await sendIssue()).toBe(0);

    // Turning the row on alone is not enough: the component still drops her.
    await t.run(async (ctx) => {
      const row = await ctx.db.query("subscribers").first();
      if (row) await ctx.db.patch(row._id, { subscribed: true });
    });
    expect(await sendIssue()).toBe(1);
    expect((await outbound()).map((m) => m.status)).toEqual(["suppressed"]);

    // `setSubscribed` clears the component's opt-out too.
    await ann.mutation(api.guides.newsletter.setSubscribed, { on: true });
    expect(
      await t.run(async (ctx) =>
        ctx.runQuery(component.unsubscribe.list, {
          address: "ann@example.org",
        }),
      ),
    ).toEqual([]);
    expect(await sendIssue()).toBe(1);
    expect((await outbound()).map((m) => m.status)).toEqual([
      "suppressed",
      "queued",
    ]);
    expect(await deliver()).toEqual([["ann@example.org"]]);
  });
});

describe("newsletter guide: sendIssue", () => {
  test("queues one bulk message per subscribed row and skips unsubscribed rows", async () => {
    const { outbound, person, sendIssue, deliver } = setup();
    await person("ann@example.org").mutation(
      api.guides.newsletter.setSubscribed,
      { on: true },
    );
    await person("bob@example.org").mutation(
      api.guides.newsletter.setSubscribed,
      { on: true },
    );
    await person("dan@example.org").mutation(
      api.guides.newsletter.setSubscribed,
      { on: false },
    );

    expect(await sendIssue()).toBe(2);
    const messages = await outbound();
    expect(messages.map((m) => m.to).sort()).toEqual([
      ["ann@example.org"],
      ["bob@example.org"],
    ]);
    for (const m of messages) {
      expect(m.stream).toBe("bulk");
      expect(m.category).toBe("newsletter");
      expect(m.status).toBe("queued");
    }
    expect((await deliver()).sort()).toEqual([
      ["ann@example.org"],
      ["bob@example.org"],
    ]);
  });

  test("onNewsletterUnsubscribe turns the row off", async () => {
    const { t, outbound, person, sendIssue } = setup();
    await person("ann@example.org").mutation(
      api.guides.newsletter.setSubscribed,
      { on: true },
    );
    await person("bob@example.org").mutation(
      api.guides.newsletter.setSubscribed,
      { on: true },
    );
    await t.mutation(internal.guides.newsletter.onNewsletterUnsubscribe, {
      address: "bob@example.org",
      category: "newsletter",
      at: Date.now(),
    });
    // Another category's opt-out leaves the newsletter alone.
    await t.mutation(internal.guides.newsletter.onNewsletterUnsubscribe, {
      address: "ann@example.org",
      category: "product-updates",
      at: Date.now(),
    });

    expect(await sendIssue()).toBe(1);
    expect((await outbound()).map((m) => m.to)).toEqual([["ann@example.org"]]);
  });

  test("onNewsletterUnsubscribe inserts an off row for an address it has not seen", async () => {
    const { t, sendIssue } = setup();
    await t.mutation(internal.guides.newsletter.onNewsletterUnsubscribe, {
      address: "eve@example.org",
      category: "newsletter",
      at: Date.now(),
    });
    expect(
      await t.run(async (ctx) => ctx.db.query("subscribers").collect()),
    ).toEqual([
      expect.objectContaining({
        address: "eve@example.org",
        subscribed: false,
      }),
    ]);
    expect(await sendIssue()).toBe(0);
  });

  test("a suppressed address is dropped", async () => {
    const { t, outbound, person, sendIssue, deliver } = setup();
    await person("ann@example.org").mutation(
      api.guides.newsletter.setSubscribed,
      { on: true },
    );
    await person("bob@example.org").mutation(
      api.guides.newsletter.setSubscribed,
      { on: true },
    );
    // What an admin action of your app would call.
    await t.run(async (ctx) =>
      mail.suppressions.add(ctx, { address: "bob@example.org" }),
    );

    expect(await sendIssue()).toBe(2);
    const messages = await outbound();
    expect(
      messages.map(({ to, status, suppressedRecipients }) => ({
        to,
        status,
        suppressedRecipients,
      })),
    ).toEqual(
      expect.arrayContaining([
        { to: ["ann@example.org"], status: "queued", suppressedRecipients: [] },
        {
          to: [],
          status: "suppressed",
          suppressedRecipients: ["bob@example.org"],
        },
      ]),
    );
    expect(messages).toHaveLength(2);
    expect(await deliver()).toEqual([["ann@example.org"]]);
  });

  test("in test mode, a subscriber outside the allowlist is stored as test", async () => {
    const { outbound, person, sendIssue, deliver } = setup();
    await person("carol@example.org").mutation(
      api.guides.newsletter.setSubscribed,
      { on: true },
    );
    expect(await sendIssue()).toBe(1);
    expect((await outbound()).map((m) => m.status)).toEqual(["test"]);
    expect(await deliver()).toEqual([]);
  });
});
