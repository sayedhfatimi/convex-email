/// <reference types="vite/client" />
import { defineSchema } from "convex/server";
import { convexTest } from "convex-test";
import { describe, expect, test, vi } from "vitest";
import type { InboundForApp } from "../../../src/client/index.js";
import { register } from "../../../src/test.js";
import { api, internal } from "../_generated/api.js";
import {
  staff,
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
  staff,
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
  register(t);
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

describe("support-desk guide: who may work tickets", () => {
  /** Ann is staff with no tenant, like the tickets; Bob works for another. */
  async function desk() {
    const { t, victim } = await twoTickets();
    const annId = await t.run(async (ctx) => {
      await ctx.db.insert("staff", {
        tokenIdentifier: "https://issuer|bob",
        tenant: "acme",
      });
      await ctx.db.insert("supportSpam", {
        messageId: "spam-1",
        from: "spammer@example.net",
        subject: "win",
        reason: "DMARC failed",
        at: 0,
      });
      return await ctx.db.insert("staff", {
        tokenIdentifier: "https://issuer|ann",
      });
    });
    return {
      t,
      victim,
      annId,
      ann: t.withIdentity({ tokenIdentifier: "https://issuer|ann" }),
      bob: t.withIdentity({ tokenIdentifier: "https://issuer|bob" }),
      // Signed in, but a customer: no `staff` row.
      mallory: t.withIdentity({ tokenIdentifier: "https://issuer|mallory" }),
    };
  }

  test("the lists refuse non-staff and show only the caller's tenant", async () => {
    const { t, ann, bob, mallory } = await desk();
    const sd = api.guides.supportDesk;
    await expect(t.query(sd.tickets, { status: "pending" })).rejects.toThrow(
      "not signed in",
    );
    for (const list of [
      () => mallory.query(sd.tickets, { status: "pending" }),
      () => mallory.query(sd.heldMail, {}),
      () => mallory.query(sd.spam, {}),
    ]) {
      await expect(list()).rejects.toThrow("not a staff member");
    }
    expect(await ann.query(sd.tickets, { status: "pending" })).toHaveLength(2);
    expect(await bob.query(sd.tickets, { status: "pending" })).toHaveLength(0);
    expect(await ann.query(sd.spam, {})).toHaveLength(1);
    expect(await bob.query(sd.spam, {})).toHaveLength(0);
    expect(await bob.query(sd.heldMail, {})).toHaveLength(0);
  });

  test("a ticket refuses non-staff and staff of another tenant", async () => {
    const { victim, ann, annId, bob, mallory } = await desk();
    const sd = api.guides.supportDesk;
    const calls = [
      (c: typeof ann) => c.query(sd.ticket, { ticketId: victim }),
      (c: typeof ann) =>
        c.mutation(sd.assign, { ticketId: victim, take: true }),
      (c: typeof ann) =>
        c.mutation(sd.setStatus, { ticketId: victim, status: "closed" }),
      (c: typeof ann) => c.mutation(sd.reply, { ticketId: victim, text: "hi" }),
      (c: typeof ann) => c.query(sd.messageBody, { messageId: "reply-v" }),
      (c: typeof ann) =>
        c.query(sd.attachmentLink, { messageId: "reply-v", attachmentId: "x" }),
    ];
    for (const call of calls) {
      await expect(call(mallory)).rejects.toThrow("not a staff member");
      await expect(call(bob)).rejects.toThrow("not your tenant");
    }
    await ann.mutation(sd.assign, { ticketId: victim, take: true });
    const { ticket } = await ann.query(sd.ticket, { ticketId: victim });
    expect(ticket.assignee).toBe(annId);
  });

  test("review and processAgain refuse non-staff and another tenant's queue", async () => {
    const { bob, mallory } = await desk();
    const sd = api.guides.supportDesk;
    const review = { inboundId: "held-1", outcome: "ticket" as const };
    await expect(mallory.mutation(sd.review, review)).rejects.toThrow(
      "not a staff member",
    );
    await expect(
      mallory.action(sd.processAgain, { inboundId: "held-1" }),
    ).rejects.toThrow("not a staff member");
    await expect(bob.mutation(sd.review, review)).rejects.toThrow(
      "not a held message of this tenant",
    );
    await expect(
      bob.action(sd.processAgain, { inboundId: "held-1" }),
    ).rejects.toThrow("not a held message of this tenant");
  });
});
