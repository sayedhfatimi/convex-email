/// <reference types="vite/client" />
import { defineSchema } from "convex/server";
import { convexTest } from "convex-test";
import { describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api.js";
import {
  inboxMessages,
  staff,
  tenantInboxes,
  unroutedMail,
} from "./teamInbox.js";

// `../email` reads these when the module loads, before any hook runs.
vi.hoisted(() => {
  process.env.CONVEX_SITE_URL ??= "https://example.convex.site";
  process.env.EMAIL_OWN_DOMAINS ??= "example.com";
});

// From the project root: a glob through `../` keys this folder as `./`.
const modules = import.meta.glob([
  "/example/convex/**/*.*s",
  "!/example/convex/**/*.test.ts",
]);

// The guide's tables, which the example app's own schema does not have.
const schema = defineSchema({
  tenantInboxes,
  inboxMessages,
  unroutedMail,
  staff,
});

/** One acme message; Ann works acme's inbox, Bob globex's, Mallory none. */
async function setup() {
  const t = convexTest(schema, modules);
  const rowId = await t.run(async (ctx) => {
    await ctx.db.insert("staff", {
      tokenIdentifier: "https://issuer|ann",
      tenant: "acme",
    });
    await ctx.db.insert("staff", {
      tokenIdentifier: "https://issuer|bob",
      tenant: "globex",
    });
    return await ctx.db.insert("inboxMessages", {
      tenant: "acme",
      inbox: "acme@inbox.example.com",
      messageId: "m1",
      threadId: "t1",
      direction: "inbound",
      from: "customer@example.net",
      subject: "Hello",
      text: "Hi",
      bodyByReference: false,
      verified: true,
      attachments: [{ id: "a1", filename: "a.pdf" }],
      at: 0,
    });
  });
  return {
    t,
    rowId,
    ann: t.withIdentity({ tokenIdentifier: "https://issuer|ann" }),
    bob: t.withIdentity({ tokenIdentifier: "https://issuer|bob" }),
    // Signed in, with a `tenant` claim, but no `staff` row: refused.
    mallory: t.withIdentity({
      tokenIdentifier: "https://issuer|mallory",
      tenant: "acme",
    }),
  };
}

describe("team-inbox guide: fileTeamMail", () => {
  test("a mail with malformed headers is filed unverified", async () => {
    const { t, ann } = await setup();
    await t.run(async (ctx) => {
      await ctx.db.insert("tenantInboxes", {
        address: "acme@inbox.example.com",
        tenant: "acme",
      });
    });
    const arrive = async (messageId: string, malformedHeaders?: true) =>
      await t.mutation(internal.guides.teamInbox.fileTeamMail, {
        messageId,
        provider: "ses",
        from: { address: "customer@example.net" },
        to: [{ address: "acme@inbox.example.com" }],
        cc: [],
        subject: "Hello",
        text: "Hi",
        bodyByReference: false,
        hasRemoteImages: false,
        attachments: [],
        verdicts: { dmarc: "pass" },
        threadId: messageId,
        headers: [],
        malformedHeaders,
      });
    await arrive("well");
    await arrive("odd", true);
    const verified = async (threadId: string) =>
      (await ann.query(api.guides.teamInbox.thread, { threadId })).map(
        (m) => m.verified,
      );
    expect(await verified("well")).toEqual([true]);
    expect(await verified("odd")).toEqual([false]);
    // Handed over again, it is still there once.
    expect(await arrive("well")).toMatchObject({ handled: true });
    expect(await verified("well")).toEqual([true]);
  });
});

describe("team-inbox guide: who may read and answer", () => {
  test("the lists refuse non-members and show only the caller's tenant", async () => {
    const { t, ann, bob, mallory } = await setup();
    const ti = api.guides.teamInbox;
    await expect(t.query(ti.inbox, {})).rejects.toThrow("not signed in");
    await expect(mallory.query(ti.inbox, {})).rejects.toThrow(
      "not a member of a tenant",
    );
    await expect(mallory.query(ti.thread, { threadId: "t1" })).rejects.toThrow(
      "not a member of a tenant",
    );
    expect(await ann.query(ti.inbox, {})).toHaveLength(1);
    expect(await bob.query(ti.inbox, {})).toHaveLength(0);
    expect(await ann.query(ti.thread, { threadId: "t1" })).toHaveLength(1);
    expect(await bob.query(ti.thread, { threadId: "t1" })).toHaveLength(0);
  });

  test("a row refuses non-members and members of another tenant", async () => {
    const { rowId, bob, mallory } = await setup();
    const ti = api.guides.teamInbox;
    const calls = [
      (c: typeof bob) => c.query(ti.messageBody, { rowId }),
      (c: typeof bob) =>
        c.query(ti.attachmentLink, { rowId, attachmentId: "a1" }),
      (c: typeof bob) => c.mutation(ti.reply, { rowId, text: "hi" }),
    ];
    for (const call of calls) {
      await expect(call(mallory)).rejects.toThrow("not a member of a tenant");
      await expect(call(bob)).rejects.toThrow("no such message");
    }
  });

  test("an attachment that is not on the row is refused", async () => {
    const { rowId, ann } = await setup();
    await expect(
      ann.query(api.guides.teamInbox.attachmentLink, {
        rowId,
        attachmentId: "someone-elses",
      }),
    ).rejects.toThrow("not an attachment of this message");
  });
});
