/// <reference types="vite/client" />
import { defineSchema } from "convex/server";
import { convexTest } from "convex-test";
import { describe, expect, test, vi } from "vitest";
import type { InboundForApp } from "../../../src/client/index.js";
import { internal } from "../_generated/api.js";
import {
  supportMessages,
  supportReviews,
  supportSpam,
  supportTickets,
} from "./supportDesk.js";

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
  supportTickets,
  supportMessages,
  supportSpam,
  supportReviews,
});

/** A DMARC-passing message in `threadId`, answering `parent`. */
function inbound(
  messageId: string,
  from: string,
  threadId: string,
  parent?: InboundForApp["parent"],
): InboundForApp {
  return {
    messageId,
    provider: "resend",
    from: { address: from },
    to: [{ address: "support@example.com" }],
    cc: [],
    subject: "Re: help",
    text: "hello",
    bodyByReference: false,
    hasRemoteImages: false,
    attachments: [],
    verdicts: { dmarc: "pass" },
    threadId,
    parent,
    headers: [],
  };
}

/** Two pending tickets, each with one reply of ours on it. */
async function twoTickets() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const ticket = async (
      customer: string,
      threadId: string,
      reply: string,
    ) => {
      const ticketId = await ctx.db.insert("supportTickets", {
        threadId,
        customer,
        subject: "help",
        status: "pending",
        latestFromCustomer: `first-${threadId}`,
        lastMessageAt: 0,
      });
      await ctx.db.insert("supportMessages", {
        ticketId,
        messageId: reply,
        direction: "outbound",
        from: "support@example.com",
        verified: true,
        bodyByReference: false,
        attachments: [],
        at: 0,
      });
      return ticketId;
    };
    return {
      victim: await ticket("victim@example.org", "victim-thread", "reply-v"),
      attacker: await ticket("mallory@example.net", "other-thread", "reply-a"),
    };
  });
  return { t, ...ids };
}

describe("support-desk guide: fileSupportMail", () => {
  test("a parent from another ticket does not verify a follow-up", async () => {
    // A message in the victim's thread whose `parent` is the attacker's reply
    // on another ticket. The component no longer produces this pairing (it
    // sets `parent` only from the message's own thread); the test checks the
    // guide's own `threadId` comparison.
    const { t, victim } = await twoTickets();
    await t.mutation(
      internal.guides.supportDesk.fileSupportMail,
      inbound("hijack", "mallory@example.net", "victim-thread", {
        messageId: "reply-a",
        threadId: "other-thread",
        tags: {},
        senderWasRecipient: true,
      }),
    );
    const { ticket, filed } = await t.run(async (ctx) => ({
      ticket: await ctx.db.get(victim),
      filed: await ctx.db
        .query("supportMessages")
        .withIndex("by_message", (q) => q.eq("messageId", "hijack"))
        .unique(),
    }));
    expect(ticket?.status).toBe("pending");
    expect(ticket?.latestFromCustomer).toBe("first-victim-thread");
    expect(filed?.ticketId).toBe(victim);
    expect(filed?.verified).toBe(false);
  });

  test("an answer to our reply on the same ticket reopens it", async () => {
    const { t, victim } = await twoTickets();
    await t.mutation(
      internal.guides.supportDesk.fileSupportMail,
      inbound("answer", "victim@example.org", "victim-thread", {
        messageId: "reply-v",
        threadId: "victim-thread",
        tags: {},
        senderWasRecipient: true,
      }),
    );
    const ticket = await t.run(async (ctx) => await ctx.db.get(victim));
    expect(ticket?.status).toBe("open");
    expect(ticket?.latestFromCustomer).toBe("answer");
  });
});
