/// <reference types="vite/client" />
import { defineSchema } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createFakeAdapter } from "../../../src/adapters/fake.js";
import {
  resetAdaptersForTesting,
  setAdapterForTesting,
} from "../../../src/adapters/registry.js";
import type { InboundForApp } from "../../../src/client/index.js";
import { register } from "../../../src/test.js";
import { api, internal } from "../_generated/api.js";
import exampleSchema from "../schema.js";
import { forwardRoutes, people } from "./forwardToPerson.js";

// `../email` reads these when the module loads, before any hook runs. Test
// mode lets only Ann's address through.
vi.hoisted(() => {
  process.env.CONVEX_SITE_URL ??= "https://example.convex.site";
  process.env.EMAIL_OWN_DOMAINS ??= "example.com";
  process.env.EMAIL_TEST_ALLOWLIST = "ann@example.org";
});

// From the project root: a glob through `../` keys this folder as `./`.
const modules = import.meta.glob([
  "/example/convex/**/*.*s",
  "!/example/convex/**/*.test.ts",
]);

// The guide's tables, next to the example app's own.
const schema = defineSchema({ ...exampleSchema.tables, people, forwardRoutes });

type InComponent = {
  runInComponent: <T>(
    path: string,
    fn: (ctx: {
      db: {
        query: (table: string) => { collect: () => Promise<unknown[]> };
        patch: (id: string, value: object) => Promise<void>;
      };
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

/** A received message to `to`, stored by the component. */
function mime(to: string, extra: string[] = []): ArrayBuffer {
  const text =
    "From: Customer <customer@example.net>\r\n" +
    `To: ${to}\r\n` +
    "Subject: Where is my order?\r\n" +
    "Message-ID: <order-1@example.net>\r\n" +
    extra.map((h) => `${h}\r\n`).join("") +
    "MIME-Version: 1.0\r\n" +
    "Content-Type: text/plain; charset=utf-8\r\n\r\n" +
    "It has not arrived.\r\n";
  return new TextEncoder().encode(text).buffer as ArrayBuffer;
}

async function setup() {
  const fake = createFakeAdapter();
  setAdapterForTesting("resend", fake);
  const t = convexTest(schema, modules);
  const component = register(t);
  const rows = async <T>(table: string) =>
    (await (t as unknown as InComponent).runInComponent("email", (ctx) =>
      ctx.db.query(table).collect(),
    )) as T[];
  const ann = await t.run(async (ctx) => {
    const personId = await ctx.db.insert("people", {
      tokenIdentifier: "https://issuer|ann",
      email: "ann@example.org",
      name: "Ann",
    });
    await ctx.db.insert("forwardRoutes", {
      address: "billing@example.com",
      personId,
    });
    return personId;
  });
  /** Receive a message and return the component's id for it. */
  const receive = async (to: string, extra: string[] = []) => {
    await t.action(internal.readmeExamples.receiveFromRouter, {
      mime: mime(to, extra),
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const inbound = (
      await rows<{ _id: string; direction: string }>("messages")
    ).find((r) => r.direction === "inbound");
    if (!inbound) throw new Error("nothing received");
    return inbound._id;
  };
  /** The message as `onInbound` receives it. */
  const arrival = (
    messageId: string,
    to: string,
    headers: InboundForApp["headers"] = [],
    deliveredTo?: string[],
  ): InboundForApp => ({
    messageId,
    provider: "raw",
    from: { address: "customer@example.net" },
    to: [{ address: to }],
    cc: [],
    subject: "Where is my order?",
    text: "It has not arrived.",
    bodyByReference: false,
    hasRemoteImages: false,
    attachments: [],
    verdicts: {},
    threadId: "t",
    headers,
    ...(deliveredTo ? { deliveredTo } : {}),
  });
  return { t, fake, component, rows, ann, receive, arrival };
}

describe("forward-to-a-person guide: forwardReserved", () => {
  test("mail to a reserved address queues one forward, delivered to the person", async () => {
    const { t, fake, component, rows, receive, arrival } = await setup();
    const id = await receive("billing@example.com");
    const out = await t.mutation(
      internal.guides.forwardToPerson.forwardReserved,
      arrival(id, "billing@example.com"),
    );
    expect(out).toEqual({ handled: true });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const forwards = (
      await rows<{ _id: string; direction: string }>("messages")
    ).filter((r) => r.direction === "outbound");
    expect(forwards).toHaveLength(1);
    const view = await t.run(async (ctx) =>
      ctx.runQuery(component.queries.get, {
        messageId: forwards[0]?._id as string,
      }),
    );
    expect(view?.forwardOf).toBe(id);
    expect(view?.to).toEqual(["ann@example.org"]);
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]?.headers).toContainEqual({
      name: "Auto-Submitted",
      value: "auto-forwarded",
    });
  });

  test("running the handler again queues no second forward", async () => {
    const { t, rows, receive, arrival } = await setup();
    const id = await receive("billing@example.com");
    const args = arrival(id, "billing@example.com");
    await t.mutation(internal.guides.forwardToPerson.forwardReserved, args);
    await t.mutation(internal.guides.forwardToPerson.forwardReserved, args);
    const forwards = (await rows<{ direction: string }>("messages")).filter(
      (r) => r.direction === "outbound",
    );
    expect(forwards).toHaveLength(1);
  });

  test("mail to another address is kept unhandled and forwards nothing", async () => {
    const { t, rows, receive, arrival } = await setup();
    const id = await receive("sales@example.com");
    const out = await t.mutation(
      internal.guides.forwardToPerson.forwardReserved,
      arrival(id, "sales@example.com"),
    );
    expect(out.handled).toBe(false);
    expect(
      (await rows<{ direction: string }>("messages")).filter(
        (r) => r.direction === "outbound",
      ),
    ).toHaveLength(0);
  });

  test("an auto-forwarded message is not forwarded again", async () => {
    const { t, rows, receive, arrival } = await setup();
    const id = await receive("billing@example.com");
    const out = await t.mutation(
      internal.guides.forwardToPerson.forwardReserved,
      arrival(id, "billing@example.com", [
        { name: "Auto-Submitted", value: "auto-forwarded" },
      ]),
    );
    expect(out).toEqual({
      handled: false,
      note: "auto-forwarded: not forwarded again",
    });
    expect(
      (await rows<{ direction: string }>("messages")).filter(
        (r) => r.direction === "outbound",
      ),
    ).toHaveLength(0);
  });

  test("routes by the delivered-to addresses, not the To header", async () => {
    const { t, rows, receive, arrival } = await setup();
    const id = await receive("sales@example.com");
    // Bcc: the header names sales@, the provider delivered to billing@.
    const out = await t.mutation(
      internal.guides.forwardToPerson.forwardReserved,
      arrival(id, "sales@example.com", [], ["billing@example.com"]),
    );
    expect(out).toEqual({ handled: true });
    expect(
      (await rows<{ direction: string }>("messages")).filter(
        (r) => r.direction === "outbound",
      ),
    ).toHaveLength(1);
  });

  test("an empty delivered-to list routes nothing, whatever To says", async () => {
    const { t, receive, arrival } = await setup();
    const id = await receive("billing@example.com");
    const out = await t.mutation(
      internal.guides.forwardToPerson.forwardReserved,
      arrival(id, "billing@example.com", [], []),
    );
    expect(out.handled).toBe(false);
  });
});

describe("forward-to-a-person guide: forwardToMe", () => {
  test("forwards to the signed-in user's own address", async () => {
    const { t, component, receive } = await setup();
    const id = await receive("billing@example.com");
    const forwarded = await t
      .withIdentity({ tokenIdentifier: "https://issuer|ann" })
      .mutation(api.guides.forwardToPerson.forwardToMe, {
        messageId: id,
      });
    const view = await t.run(async (ctx) =>
      ctx.runQuery(component.queries.get, { messageId: forwarded as string }),
    );
    expect(view?.to).toEqual(["ann@example.org"]);
    expect(view?.forwardOf).toBe(id);
  });
  test("refuses a caller who is not signed in, or not in the table", async () => {
    const { t, receive } = await setup();
    const id = await receive("sales@example.com");
    await expect(
      t.mutation(api.guides.forwardToPerson.forwardToMe, { messageId: id }),
    ).rejects.toThrow("not signed in");
    await expect(
      t
        .withIdentity({ tokenIdentifier: "https://issuer|nobody" })
        .mutation(api.guides.forwardToPerson.forwardToMe, { messageId: id }),
    ).rejects.toThrow("no such user");
  });

  test("refuses a message from another tenant", async () => {
    const { t, rows, receive } = await setup();
    const id = await receive("billing@example.com");
    await (t as unknown as InComponent).runInComponent("email", (ctx) =>
      ctx.db.patch(id, { tenant: "other" }),
    );
    await expect(
      t
        .withIdentity({ tokenIdentifier: "https://issuer|ann" })
        .mutation(api.guides.forwardToPerson.forwardToMe, { messageId: id }),
    ).rejects.toThrow("not your message");
    expect(
      (await rows<{ direction: string }>("messages")).filter(
        (r) => r.direction === "outbound",
      ),
    ).toHaveLength(0);
  });

  test("refuses a message that is not routed to the caller", async () => {
    const { t, rows, receive } = await setup();
    // Bob is in the same tenant, but billing@ goes to Ann.
    await t.run(async (ctx) => {
      await ctx.db.insert("people", {
        tokenIdentifier: "https://issuer|bob",
        email: "bob@example.org",
        name: "Bob",
      });
    });
    const billing = await receive("billing@example.com");
    const bob = t.withIdentity({ tokenIdentifier: "https://issuer|bob" });
    await expect(
      bob.mutation(api.guides.forwardToPerson.forwardToMe, {
        messageId: billing,
      }),
    ).rejects.toThrow("not your message");
    expect(
      (await rows<{ direction: string }>("messages")).filter(
        (r) => r.direction === "outbound",
      ),
    ).toHaveLength(0);
  });

  test("refuses a message routed to nobody, even for a person in its tenant", async () => {
    const { t, receive } = await setup();
    const id = await receive("sales@example.com");
    await expect(
      t
        .withIdentity({ tokenIdentifier: "https://issuer|ann" })
        .mutation(api.guides.forwardToPerson.forwardToMe, { messageId: id }),
    ).rejects.toThrow("not your message");
  });
});
