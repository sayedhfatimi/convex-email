/// <reference types="vite/client" />
import { defineSchema } from "convex/server";
import { convexTest } from "convex-test";
import { describe, expect, test, vi } from "vitest";
import type { InboundForApp } from "../../../src/client/index.js";
import { register } from "../../../src/test.js";
import { internal } from "../_generated/api.js";
import { issueComments, issueMembers, issues, users } from "./replyByEmail.js";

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
const schema = defineSchema({ users, issues, issueMembers, issueComments });

type InComponent = {
  runInComponent: <T>(
    path: string,
    fn: (ctx: {
      db: {
        query: (table: string) => { collect: () => Promise<unknown[]> };
      };
    }) => Promise<T>,
  ) => Promise<T>;
};

/** An issue with three members; `reply` is Bob answering his notification. */
async function setup() {
  const t = convexTest(schema, modules);
  register(t);
  const { runInComponent } = t as unknown as InComponent;
  const { issueId, bobId } = await t.run(async (ctx) => {
    const issueId = await ctx.db.insert("issues", {
      title: "It broke",
      locked: false,
    });
    const member = async (name: string) => {
      const userId = await ctx.db.insert("users", {
        tokenIdentifier: `https://issuer|${name}`,
        email: `${name}@example.org`,
        name,
      });
      await ctx.db.insert("issueMembers", { issueId, userId });
      return userId;
    };
    await member("ann");
    await member("cat");
    return { issueId, bobId: await member("bob") };
  });
  /** One delivery of a reply, as `onInbound` gets it. */
  const reply = async (messageId: string, over: Partial<InboundForApp> = {}) =>
    await t.mutation(internal.guides.replyByEmail.postReply, {
      messageId,
      provider: "ses",
      from: { address: "bob@example.org" },
      to: [{ address: "issues@example.com" }],
      cc: [{ address: "support@example.com" }],
      deliveredTo: ["issues@example.com"],
      subject: "Re: New comment",
      text: "I agree.",
      bodyByReference: false,
      hasRemoteImages: false,
      attachments: [],
      verdicts: { dmarc: "pass" },
      threadId: "thread",
      parent: {
        messageId: "notification",
        threadId: "thread",
        tags: { issue: issueId, user: bobId },
        senderWasRecipient: true,
      },
      headers: [],
      ...over,
    });
  const comments = async () =>
    await t.run(async (ctx) =>
      (await ctx.db.query("issueComments").collect()).map((c) => c.body),
    );
  const notifications = async () =>
    (
      (await runInComponent("email", (ctx) =>
        ctx.db.query("messages").collect(),
      )) as { direction: string }[]
    ).filter((m) => m.direction === "outbound").length;
  return { reply, comments, notifications };
}

describe("reply-by-email guide: postReply", () => {
  const atSupport = { deliveredTo: ["support@example.com"] };

  test("a reply delivered to two addresses is posted once", async () => {
    const { reply, comments, notifications } = await setup();
    expect(await reply("m1")).toEqual({ handled: true });
    expect(await reply("m2", { ...atSupport, copies: ["m1"] })).toEqual({
      handled: true,
      note: "already posted",
    });
    // Whichever is handled last names the other.
    expect(await reply("m0", { copies: ["m2", "m1"] })).toEqual({
      handled: true,
      note: "already posted",
    });
    expect(await comments()).toEqual(["I agree."]);
    // Ann and Cat, once each.
    expect(await notifications()).toBe(2);
  });

  test("a reply that is handed over again is posted once", async () => {
    const { reply, comments } = await setup();
    await reply("m1");
    expect(await reply("m1")).toEqual({
      handled: true,
      note: "already posted",
    });
    expect(await comments()).toEqual(["I agree."]);
  });

  test("it is posted when an earlier copy was not", async () => {
    const { reply, comments } = await setup();
    await reply("m1", { verdicts: { dmarc: "temperror" } });
    await reply("m2", { ...atSupport, copies: ["m1"] });
    expect(await comments()).toEqual(["I agree."]);
  });

  test("a reply with malformed headers is not posted", async () => {
    const { reply, comments } = await setup();
    expect(await reply("m1", { malformedHeaders: true })).toMatchObject({
      note: expect.stringContaining("malformed headers"),
    });
    expect(await comments()).toEqual([]);
  });

  test("another reply with the same words is posted", async () => {
    const { reply, comments } = await setup();
    await reply("m1");
    await reply("m2");
    expect(await comments()).toEqual(["I agree.", "I agree."]);
  });
});
