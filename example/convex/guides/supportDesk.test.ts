/// <reference types="vite/client" />
import { defineSchema } from "convex/server";
import { convexTest } from "convex-test";
import { describe, expect, test, vi } from "vitest";
import { createFakeAdapter } from "../../../src/adapters/fake.js";
import {
  resetAdaptersForTesting,
  setAdapterForTesting,
} from "../../../src/adapters/registry.js";
import type { InboundForApp } from "../../../src/client/index.js";
import { register } from "../../../src/test.js";
import { api, internal } from "../_generated/api.js";
import {
  staff,
  supportHeld,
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
  supportHeld,
  staff,
});

type InComponent = {
  runInComponent: <T>(
    path: string,
    fn: (ctx: {
      db: {
        query: (table: string) => { collect: () => Promise<unknown[]> };
        patch: (id: string, value: object) => Promise<void>;
        insert: (table: string, value: object) => Promise<string>;
      };
    }) => Promise<T>,
  ) => Promise<T>;
};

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

  type T = Awaited<ReturnType<typeof twoTickets>>["t"];
  /** Files a message the customer sent in the victim's thread. */
  const arrive = async (
    t: T,
    messageId: string,
    over: Partial<InboundForApp> = {},
  ) =>
    await t.mutation(internal.guides.supportDesk.fileSupportMail, {
      ...inbound(messageId, "victim@example.org", "victim-thread"),
      ...over,
    });
  const filed = async (t: T) =>
    await t.run(async (ctx) =>
      (await ctx.db.query("supportMessages").collect())
        .filter((m) => m.direction === "inbound")
        .map((m) => [m.messageId, m.verified]),
    );

  test("a mail delivered to two addresses is on the ticket once", async () => {
    const { t, victim } = await twoTickets();
    await arrive(t, "m1", { deliveredTo: ["support@example.com"] });
    await t.run(async (ctx) => {
      await ctx.db.patch(victim, { status: "closed" });
    });
    expect(
      await arrive(t, "m2", {
        deliveredTo: ["sales@example.com"],
        copies: ["m1"],
      }),
    ).toEqual({ handled: true, note: "already on the ticket" });
    expect(await filed(t)).toEqual([["m1", true]]);
    // The second delivery says nothing new: the ticket stays closed.
    const ticket = await t.run(async (ctx) => await ctx.db.get(victim));
    expect(ticket).toMatchObject({
      status: "closed",
      latestFromCustomer: "m1",
    });
  });

  test("the mail that opens a ticket is on it once", async () => {
    const { t } = await twoTickets();
    await arrive(t, "m1", { threadId: "new-thread" });
    await arrive(t, "m2", { threadId: "new-thread", copies: ["m1"] });
    expect(await filed(t)).toEqual([["m1", true]]);
  });

  test("a mail that is handed over again is on the ticket once", async () => {
    const { t } = await twoTickets();
    await arrive(t, "m1");
    expect(await arrive(t, "m1")).toEqual({
      handled: true,
      note: "already on the ticket",
    });
    expect(await filed(t)).toEqual([["m1", true]]);
  });

  test("a verified copy is filed after an unverified one", async () => {
    const { t, victim } = await twoTickets();
    const none = { verdicts: { dmarc: "none" as const } };
    await arrive(t, "m1", none);
    await arrive(t, "m2", { copies: ["m1"] });
    await arrive(t, "m3", { ...none, copies: ["m1", "m2"] });
    expect(await filed(t)).toEqual([
      ["m1", false],
      ["m2", true],
    ]);
    const ticket = await t.run(async (ctx) => await ctx.db.get(victim));
    expect(ticket).toMatchObject({ status: "open", latestFromCustomer: "m2" });
  });

  test("malformed headers count as no DMARC pass", async () => {
    const { t, victim } = await twoTickets();
    await arrive(t, "m1", { malformedHeaders: true });
    await arrive(t, "m2", { malformedHeaders: true, threadId: "new-thread" });
    expect(await filed(t)).toEqual([["m1", false]]);
    const { ticket, held } = await t.run(async (ctx) => ({
      ticket: await ctx.db.get(victim),
      held: await ctx.db.query("supportHeld").collect(),
    }));
    expect(ticket).toMatchObject({ status: "pending" });
    expect(held).toMatchObject([{ messageId: "m2" }]);
  });

  test("with tenants of the app's own, each customer's ticket gets the mail", async () => {
    // As in an app that serves several customers from one shared account: the
    // component knows no tenant, so `copies` crosses them, and the app's own
    // tenant, from `deliveredTo`, stands in for `m.tenant`.
    const { t } = await twoTickets();
    const from = (tenant: string, messageId: string, ...copies: string[]) =>
      arrive(t, messageId, { tenant, threadId: "shared", copies });
    await from("acme", "m1");
    await from("other", "m2", "m1");
    // Each has a ticket on the thread now, and the customer writes again.
    await from("acme", "m3");
    expect(await from("other", "m4", "m3")).toEqual({ handled: true });
    // One delivery for both is filed for each, and is a copy to each.
    await from("acme", "m5");
    await from("other", "m5");
    for (const tenant of ["acme", "other"]) {
      expect(await from(tenant, "m6", "m5")).toEqual({
        handled: true,
        note: "already on the ticket",
      });
    }
    const messages = await t.run(async (ctx) => {
      const tickets = await ctx.db.query("supportTickets").collect();
      const all = await ctx.db.query("supportMessages").collect();
      return ["acme", "other"].map((tenant) => {
        const ticket = tickets.find((row) => row.tenant === tenant);
        return all
          .filter((m) => m.ticketId === ticket?._id)
          .map((m) => m.messageId);
      });
    });
    expect(messages).toEqual([
      ["m1", "m3", "m5"],
      ["m2", "m4", "m5"],
    ]);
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

  test("a Reply-To is answered only when the sender is proved", async () => {
    const { t, victim, ann } = await desk();
    const { runInComponent } = t as unknown as {
      runInComponent: <T>(
        path: string,
        fn: (ctx: {
          db: {
            insert: (table: string, row: object) => Promise<string>;
            get: (id: string) => Promise<{ to: string[] } | null>;
          };
        }) => Promise<T>,
      ) => Promise<T>;
    };
    const answeredTo = async (over: object) => {
      const original = await runInComponent("email", (ctx) =>
        ctx.db.insert("messages", {
          direction: "inbound",
          provider: "ses",
          stream: "transactional",
          rfcMessageId: "<help@example.org>",
          status: "received",
          from: "victim@example.org",
          to: ["support@example.com"],
          cc: [],
          bcc: [],
          replyTo: ["else@example.net"],
          subject: "help",
          threadId: "victim-thread",
          references: [],
          headers: [],
          tags: {},
          suppressedRecipients: [],
          createdAt: 0,
          updatedAt: 0,
          verdicts: { dmarc: "pass" },
          ...over,
        }),
      );
      await t.run(async (ctx) => {
        await ctx.db.patch(victim, { latestFromCustomer: original });
      });
      const id = await ann.mutation(api.guides.supportDesk.reply, {
        ticketId: victim,
        text: "hi",
      });
      const sent = await runInComponent("email", (ctx) => ctx.db.get(id));
      return [...(sent?.to ?? [])].sort();
    };
    expect(await answeredTo({})).toEqual([
      "else@example.net",
      "victim@example.org",
    ]);
    expect(await answeredTo({ malformedHeaders: true })).toEqual([
      "victim@example.org",
    ]);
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

  test("an attachment that is not on the message is refused", async () => {
    const { ann } = await desk();
    await expect(
      ann.query(api.guides.supportDesk.attachmentLink, {
        messageId: "reply-v",
        attachmentId: "someone-elses",
      }),
    ).rejects.toThrow("not an attachment of this message");
  });
});

describe("support-desk guide: held mail", () => {
  /**
   * A real message held for tenant acme: received, its component rows put
   * in acme (as a tenant route would), and filed by `fileSupportMail`
   * without a DMARC pass. Bob works for acme, Ann has no tenant.
   * `olderHeld` acme rows are held before it, so it sorts after them in
   * `listUnhandled`.
   */
  async function held(olderHeld = 0) {
    vi.useFakeTimers();
    setAdapterForTesting("resend", createFakeAdapter());
    const t = convexTest(schema, modules);
    register(t);
    const inComponent = (t as unknown as InComponent).runInComponent;
    await inComponent("email", async (ctx) => {
      for (let i = 0; i < olderHeld; i++) {
        await ctx.db.insert("inbound", {
          provider: "resend",
          providerId: `older-${i}`,
          tenant: "acme",
          state: "unhandled",
        });
      }
    });
    const text =
      "From: New Customer <new@example.net>\r\n" +
      "To: support@example.com\r\n" +
      "Subject: help\r\n" +
      "Message-ID: <held-1@example.net>\r\n" +
      "MIME-Version: 1.0\r\n" +
      "Content-Type: text/plain; charset=utf-8\r\n\r\n" +
      "Please help.\r\n";
    await t.action(internal.readmeExamples.receiveFromRouter, {
      mime: new TextEncoder().encode(text).buffer as ArrayBuffer,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const messageId = await inComponent("email", async (ctx) => {
      const [message] = (await ctx.db.query("messages").collect()) as {
        _id: string;
      }[];
      // The received row: the only one with a stored message.
      const row = (
        (await ctx.db.query("inbound").collect()) as {
          _id: string;
          messageId?: string;
        }[]
      ).find((r) => r.messageId !== undefined);
      if (!message || !row) throw new Error("nothing received");
      await ctx.db.patch(message._id, { tenant: "acme" });
      await ctx.db.patch(row._id, { tenant: "acme" });
      return message._id;
    });
    const arrival: InboundForApp = {
      ...inbound(messageId, "new@example.net", "held-thread"),
      tenant: "acme",
      verdicts: {},
    };
    const out = await t.mutation(
      internal.guides.supportDesk.fileSupportMail,
      arrival,
    );
    expect(out.handled).toBe(false);
    const heldId = await t.run(async (ctx) => {
      await ctx.db.insert("staff", { tokenIdentifier: "https://issuer|ann" });
      await ctx.db.insert("staff", {
        tokenIdentifier: "https://issuer|bob",
        tenant: "acme",
      });
      const [row] = await ctx.db.query("supportHeld").collect();
      if (!row) throw new Error("not held");
      return row._id;
    });
    return {
      t,
      messageId,
      heldId,
      arrival,
      ann: t.withIdentity({ tokenIdentifier: "https://issuer|ann" }),
      bob: t.withIdentity({ tokenIdentifier: "https://issuer|bob" }),
      mallory: t.withIdentity({ tokenIdentifier: "https://issuer|mallory" }),
    };
  }

  test("only the message's tenant sees, reads, reviews and reprocesses it", async () => {
    try {
      const { t, messageId, heldId, arrival, ann, bob, mallory } = await held();
      const sd = api.guides.supportDesk;
      expect(await ann.query(sd.heldMail, {})).toHaveLength(0);
      expect(
        (await bob.query(sd.heldMail, {})).map((r) => r.messageId),
      ).toEqual([messageId]);

      const calls = [
        (c: typeof ann) => c.query(sd.messageBody, { messageId }),
        (c: typeof ann) =>
          c.query(sd.attachmentLink, { messageId, attachmentId: "x" }),
        (c: typeof ann) => c.mutation(sd.review, { heldId, outcome: "ticket" }),
        (c: typeof ann) => c.action(sd.processAgain, { heldId }),
      ];
      for (const call of calls) {
        await expect(call(mallory)).rejects.toThrow("not a staff member");
        await expect(call(ann)).rejects.toThrow("not your tenant");
      }

      expect(
        (await bob.query(sd.messageBody, { messageId })).textUrl,
      ).not.toBeNull();
      await expect(
        bob.query(sd.attachmentLink, { messageId, attachmentId: "x" }),
      ).rejects.toThrow("not an attachment of this message");
      await bob.mutation(sd.review, { heldId, outcome: "ticket" });
      expect(await bob.action(sd.processAgain, { heldId })).toEqual({
        acted: true,
        state: "unhandled",
      });

      // Filed again with the decision: a ticket, and no longer held.
      expect(
        await t.mutation(internal.guides.supportDesk.fileSupportMail, arrival),
      ).toEqual({ handled: true });
      const after = await t.run(async (ctx) => ({
        held: await ctx.db.query("supportHeld").collect(),
        tickets: await ctx.db.query("supportTickets").collect(),
      }));
      expect(after.held).toHaveLength(0);
      expect(after.tickets.map((x) => x.tenant)).toEqual(["acme"]);
    } finally {
      vi.useRealTimers();
      resetAdaptersForTesting();
    }
  });

  test("processAgain finds a message held behind more than a page of others", async () => {
    try {
      // 250 older rows: the message is on the third page of 100.
      const { heldId, bob } = await held(250);
      const sd = api.guides.supportDesk;
      await bob.mutation(sd.review, { heldId, outcome: "ticket" });
      expect(await bob.action(sd.processAgain, { heldId })).toEqual({
        acted: true,
        state: "unhandled",
      });
    } finally {
      vi.useRealTimers();
      resetAdaptersForTesting();
    }
  });
});
