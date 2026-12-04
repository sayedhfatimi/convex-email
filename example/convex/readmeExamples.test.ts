/// <reference types="vite/client" />
import { defineSchema } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createFakeAdapter } from "../../src/adapters/fake.js";
import {
  resetAdaptersForTesting,
  setAdapterForTesting,
} from "../../src/adapters/registry.js";
import { register } from "../../src/test.js";
import { api, internal } from "./_generated/api.js";
import { mailbox, notificationPreferences, staff } from "./readmeExamples.js";
import exampleSchema from "./schema.js";

// `./email` reads these when the module loads, before any hook runs.
vi.hoisted(() => {
  process.env.CONVEX_SITE_URL ??= "https://example.convex.site";
  process.env.EMAIL_OWN_DOMAINS ??= "example.com";
});

const modules = import.meta.glob(["./**/*.*s", "!./**/*.test.ts"]);

// The README's tables, next to the example app's own.
const schema = defineSchema({
  ...exampleSchema.tables,
  mailbox,
  staff,
  notificationPreferences,
});

const ANN = "https://issuer|ann"; // staff, no tenant (single-tenant rows)
const BOB = "https://issuer|bob"; // staff of another tenant
const MALLORY = "https://issuer|mallory"; // signed in, not staff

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

type InComponent = {
  runInComponent: <T>(
    path: string,
    fn: (ctx: {
      db: { query: (table: string) => { collect: () => Promise<unknown[]> } };
    }) => Promise<T>,
  ) => Promise<T>;
};

function mime(): ArrayBuffer {
  const text =
    "From: Customer <customer@example.net>\r\n" +
    "To: support@example.com\r\n" +
    "Subject: Where is my order?\r\n" +
    "Message-ID: <order-1@example.net>\r\n" +
    "MIME-Version: 1.0\r\n" +
    "Content-Type: text/plain; charset=utf-8\r\n\r\n" +
    "It has not arrived.\r\n";
  return new TextEncoder().encode(text).buffer as ArrayBuffer;
}

async function setup() {
  setAdapterForTesting("resend", createFakeAdapter());
  const t = convexTest(schema, modules);
  const component = register(t);
  // A received message, filed as the README's `fileInbound` would file it.
  await t.action(internal.readmeExamples.receiveFromRouter, { mime: mime() });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  const messages = await (t as unknown as InComponent).runInComponent(
    "email",
    (ctx) => ctx.db.query("messages").collect(),
  );
  const messageId = (messages as { _id: string }[])[0]?._id as string;
  const rowId = await t.run(async (ctx) => {
    await ctx.db.insert("staff", {
      tokenIdentifier: ANN,
      email: "ann@example.org",
    });
    await ctx.db.insert("staff", {
      tokenIdentifier: BOB,
      tenant: "acme",
      email: "bob@example.org",
    });
    return await ctx.db.insert("mailbox", {
      threadId: "t1",
      messageId,
      direction: "inbound",
      from: "customer@example.net",
      subject: "Where is my order?",
      text: "It has not arrived.",
      attachments: [{ id: "a1", filename: "receipt.pdf" }],
      at: 0,
    });
  });
  const view = async (id: string) =>
    await t.run(async (ctx) =>
      ctx.runQuery(component.queries.get, { messageId: id }),
    );
  return {
    t,
    messageId,
    rowId,
    view,
    ann: t.withIdentity({ tokenIdentifier: ANN }),
    bob: t.withIdentity({ tokenIdentifier: BOB }),
    mallory: t.withIdentity({ tokenIdentifier: MALLORY }),
  };
}

describe("README samples: who may call them", () => {
  test("thread: staff only, and only their own tenant's rows", async () => {
    const { t, ann, bob, mallory } = await setup();
    await expect(
      t.query(api.readmeExamples.thread, { threadId: "t1" }),
    ).rejects.toThrow("not signed in");
    await expect(
      mallory.query(api.readmeExamples.thread, { threadId: "t1" }),
    ).rejects.toThrow("not a staff member");
    expect(
      await ann.query(api.readmeExamples.thread, { threadId: "t1" }),
    ).toHaveLength(1);
    expect(
      await bob.query(api.readmeExamples.thread, { threadId: "t1" }),
    ).toHaveLength(0);
  });

  test("messageBody: refuses a non-staff caller and another tenant's row", async () => {
    const { rowId, ann, bob, mallory } = await setup();
    await expect(
      mallory.action(api.readmeExamples.messageBody, { rowId }),
    ).rejects.toThrow("not a staff member");
    await expect(
      bob.action(api.readmeExamples.messageBody, { rowId }),
    ).rejects.toThrow("no such message");
    expect(
      (await ann.action(api.readmeExamples.messageBody, { rowId })).text,
    ).toContain("It has not arrived.");
  });

  test("attachmentLink: refuses a non-staff caller and another tenant's row", async () => {
    const { rowId, bob, mallory } = await setup();
    const args = { rowId, attachmentId: "a1" };
    await expect(
      mallory.query(api.readmeExamples.attachmentLink, args),
    ).rejects.toThrow("not a staff member");
    await expect(
      bob.query(api.readmeExamples.attachmentLink, args),
    ).rejects.toThrow("no such message");
  });

  test("replyInThread: answers the stored sender; refuses others", async () => {
    const { rowId, view, ann, bob, mallory } = await setup();
    const args = { rowId, text: "On its way." };
    await expect(
      mallory.mutation(api.readmeExamples.replyInThread, args),
    ).rejects.toThrow("not a staff member");
    await expect(
      bob.mutation(api.readmeExamples.replyInThread, args),
    ).rejects.toThrow("no such message");
    const id = await ann.mutation(api.readmeExamples.replyInThread, args);
    expect((await view(id))?.to).toEqual(["customer@example.net"]);
  });

  test("sendTicketReply: answers the stored sender; refuses others", async () => {
    const { rowId, view, ann, bob, mallory } = await setup();
    const args = { rowId, replyId: "r1" };
    await expect(
      mallory.mutation(api.readmeExamples.sendTicketReply, args),
    ).rejects.toThrow("not a staff member");
    await expect(
      bob.mutation(api.readmeExamples.sendTicketReply, args),
    ).rejects.toThrow("no such message");
    const id = await ann.mutation(api.readmeExamples.sendTicketReply, args);
    const sent = await view(id);
    expect(sent?.to).toEqual(["customer@example.net"]);
    expect(sent?.tags).toEqual({ ticket: rowId });
  });

  test("sendFromAction: sends to the caller's own address; refuses non-staff", async () => {
    const { t, view, ann, mallory } = await setup();
    await expect(
      t.action(api.readmeExamples.sendFromAction, {}),
    ).rejects.toThrow("not signed in");
    await expect(
      mallory.action(api.readmeExamples.sendFromAction, {}),
    ).rejects.toThrow("not a staff member");
    const id = await ann.action(api.readmeExamples.sendFromAction, {});
    expect((await view(id))?.to).toEqual(["ann@example.org"]);
  });

  test("startUpload and finishUpload: refuse a non-staff caller", async () => {
    const { mallory } = await setup();
    await expect(
      mallory.mutation(api.readmeExamples.startUpload, {}),
    ).rejects.toThrow("not a staff member");
    await expect(
      mallory.mutation(api.readmeExamples.finishUpload, {
        storageId: "kg2abc",
        filename: "a.pdf",
        contentType: "application/pdf",
      }),
    ).rejects.toThrow("not a staff member");
  });

  test("myMessageStatus: through the caller's row only", async () => {
    const { rowId, ann, bob, mallory } = await setup();
    await expect(
      mallory.query(api.readmeExamples.myMessageStatus, { rowId }),
    ).rejects.toThrow("not a staff member");
    await expect(
      bob.query(api.readmeExamples.myMessageStatus, { rowId }),
    ).rejects.toThrow("no such message");
    expect(await ann.query(api.readmeExamples.myMessageStatus, { rowId })).toBe(
      "received",
    );
  });

  test("forwardToMe: refuses a non-staff caller and another tenant's message", async () => {
    const { messageId, view, ann, bob, mallory } = await setup();
    await expect(
      mallory.mutation(api.readmeExamples.forwardToMe, { messageId }),
    ).rejects.toThrow("not a staff member");
    await expect(
      bob.mutation(api.readmeExamples.forwardToMe, { messageId }),
    ).rejects.toThrow("not your tenant");
    const id = await ann.mutation(api.readmeExamples.forwardToMe, {
      messageId,
    });
    expect((await view(id))?.to).toEqual(["ann@example.org"]);
  });

  test("setNewsletter: refuses an unverified address", async () => {
    const { t } = await setup();
    await expect(
      t.mutation(api.readmeExamples.setNewsletter, { on: true }),
    ).rejects.toThrow("not signed in");
    await expect(
      t
        .withIdentity({ email: "victim@example.org" })
        .mutation(api.readmeExamples.setNewsletter, { on: true }),
    ).rejects.toThrow("email not verified");
    await t
      .withIdentity({ email: "me@example.org", emailVerified: true })
      .mutation(api.readmeExamples.setNewsletter, { on: false });
    const rows = await t.run(async (ctx) =>
      ctx.db.query("notificationPreferences").collect(),
    );
    expect(rows).toEqual([
      expect.objectContaining({ address: "me@example.org", newsletter: false }),
    ]);
  });
});
