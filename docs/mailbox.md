# Build a mailbox

This page builds a mailbox on the component: what your own tables hold, who may see what, and how received mail gets into them.

The [guides](guides/README.md) go further, starting with the [support desk walkthrough](guides/support-desk.md).

With the set-up from [What your app writes](what-your-app-writes.md), an inbox, a support desk or reply-by-email is a table of your own plus a few functions. Your `onInbound` mutation files each message under its `threadId`; your queries list a thread; replies go out with `inReplyTo`, which puts them in the same thread.

The table, and the `onInbound` mutation that fills it (set it as `onInbound` in the `Email` options):

```ts
/** Your table: add it to `defineSchema` in `convex/schema.ts` as `mailbox`. */
export const mailbox = defineTable({
  tenant: v.optional(v.string()),
  threadId: v.string(),
  messageId: v.string(), // the component's message id
  direction: v.union(v.literal("inbound"), v.literal("outbound")),
  from: v.string(),
  subject: v.string(),
  text: v.optional(v.string()), // absent when the body came by reference
  attachments: v.array(v.object({ id: v.string(), filename: v.string() })),
  at: v.number(),
})
  .index("by_thread", ["tenant", "threadId", "at"])
  .index("by_message", ["messageId"]);

/** Set as `onInbound`: file each message under its thread. */
export const fileInbound = internalMutation({
  args: vInboundForApp,
  handler: async (ctx, m): Promise<{ handled: boolean; note?: string }> => {
    if (m.verdicts.dmarc === "fail") {
      // Not handled: it stays in `listUnhandled` for a person to look at.
      return { handled: false, note: "DMARC failed" };
    }
    // A retry can hand over a message that is filed already.
    const filed = await ctx.db
      .query("mailbox")
      .withIndex("by_message", (q) => q.eq("messageId", m.messageId))
      .first();
    if (filed) return { handled: true };
    await ctx.db.insert("mailbox", {
      tenant: m.tenant,
      threadId: m.threadId,
      messageId: m.messageId,
      direction: "inbound",
      from: m.from.address,
      subject: m.subject,
      // HTML-only mail gets `text` derived from its HTML (`textFromHtml`).
      text: m.text,
      attachments: m.attachments.map(({ id, filename }) => ({ id, filename })),
      at: Date.now(),
    });
    return { handled: true };
  },
});
```

Returning `{ handled: true }` marks the message handled. Returning `handled: false`, or throwing, keeps it `unhandled`: `mail.listUnhandled` lists it, with the `note` you returned, and `mail.retryInbound` calls `onInbound` again (see [Inbound mail](inbound.md)). Only the `onInbound` result sets this flag; keep your own open or answered state in your table.

Who may read and answer this mail is your app's rule, not the component's. Here it is a `staff` table of your own, and two helpers that every public function on this page calls: `requireStaff` finds the caller's `staff` row (being signed in is not enough), and `rowOfCaller` loads a `mailbox` row only when it is in the caller's tenant. `staffOfCaller` and `rowForAction` are the same checks as internal queries, for actions. `Doc`, `Id` and `DatabaseReader` are the types from your `./_generated/dataModel` and `./_generated/server`.

```ts
/** Your table: add it to `defineSchema` in `convex/schema.ts` as `staff`. */
export const staff = defineTable({
  tokenIdentifier: v.string(), // from `ctx.auth.getUserIdentity()`
  tenant: v.optional(v.string()), // the tenant they work for, if you have tenants
  email: v.string(), // the member's own address, verified by your app
}).index("by_token", ["tokenIdentifier"]);

type Caller = { staff: Doc<"staff">; tenant: string | undefined };

/** Your app's rule for who may read, answer and send mail: a `staff` row. */
async function requireStaff(ctx: {
  auth: Auth;
  db: DatabaseReader;
}): Promise<Caller> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new Error("not signed in");
  // Signed in is not enough: your customers can sign in too.
  const staff = await ctx.db
    .query("staff")
    .withIndex("by_token", (q) =>
      q.eq("tokenIdentifier", identity.tokenIdentifier),
    )
    .unique();
  if (!staff) throw new Error("not a staff member");
  // The tenant comes from your row, never from an argument.
  return { staff, tenant: staff.tenant };
}

/** A mailbox row of the caller's tenant: the only way to a message. */
async function rowOfCaller(
  ctx: { auth: Auth; db: DatabaseReader },
  rowId: Id<"mailbox">,
): Promise<Doc<"mailbox">> {
  const { tenant } = await requireStaff(ctx);
  const row = await ctx.db.get(rowId);
  // The same error for another tenant's row as for none at all.
  if (!row || row.tenant !== tenant) throw new Error("no such message");
  return row;
}

/** Actions have no `ctx.db`, so they run the same checks as internal queries. */
export const staffOfCaller = internalQuery({
  args: {},
  handler: async (ctx): Promise<Caller> => await requireStaff(ctx),
});

export const rowForAction = internalQuery({
  args: { rowId: v.id("mailbox") },
  handler: async (ctx, { rowId }): Promise<Doc<"mailbox">> =>
    await rowOfCaller(ctx, rowId),
});
```

List a thread, and read what a row does not hold:

```ts
/** One conversation of the caller's tenant, oldest first. */
export const thread = query({
  args: { threadId: v.string() },
  handler: async (ctx, { threadId }) => {
    const { tenant } = await requireStaff(ctx);
    return await ctx.db
      .query("mailbox")
      .withIndex("by_thread", (q) =>
        q.eq("tenant", tenant).eq("threadId", threadId),
      )
      .take(200);
  },
});

/** The full body: text and cleaned HTML, read from storage. */
export const messageBody = action({
  args: { rowId: v.id("mailbox") },
  handler: async (
    ctx,
    { rowId },
  ): Promise<{ text?: string; html?: string }> => {
    const row: Doc<"mailbox"> = await ctx.runQuery(
      internal.readmeExamples.rowForAction,
      { rowId },
    );
    return await mail.inboundBody(ctx, row.messageId);
  },
});

/** A download URL for one attachment, which serves it while it is stored. */
export const attachmentLink = query({
  args: { rowId: v.id("mailbox"), attachmentId: v.string() },
  handler: async (ctx, { rowId, attachmentId }): Promise<string | null> => {
    const row = await rowOfCaller(ctx, rowId);
    if (!row.attachments.some((a) => a.id === attachmentId)) {
      throw new Error("not an attachment of this message");
    }
    return await mail.attachmentUrl(ctx, attachmentId);
  },
});
```

The row keeps `text` for the thread view. `messageBody` reads the text and cleaned HTML from storage (as `get`'s `htmlUrl` and `textUrl` do), which you need when together they are over 256 KiB: `onInbound` then gets `bodyByReference: true` and no `text` or `html`. Show the HTML with remote images blocked by default (`hasRemoteImages` tells you there are some), and open stored bodies and attachment URLs away from your app's own origin (see [Inbound mail](inbound.md)).

Reply in the thread:

```ts
/** Answer a message in its thread. */
export const replyInThread = mutation({
  args: { rowId: v.id("mailbox"), text: v.string() },
  handler: async (ctx, { rowId, text }): Promise<string> => {
    const row = await rowOfCaller(ctx, rowId);
    if (row.direction !== "inbound") throw new Error("not a received message");
    const original = await mail.get(ctx, row.messageId);
    if (!original) throw new Error("no such message");
    const subject = /^re:/i.test(original.subject)
      ? original.subject
      : `Re: ${original.subject}`;
    const id = await mail.send(ctx, {
      from: "Support <support@example.com>",
      // From the stored message, never from an argument. Its Reply-To only
      // when the sender is proved: otherwise anyone could set it.
      to:
        original.verdicts?.dmarc === "pass" && !original.malformedHeaders
          ? [...new Set([...original.replyTo, original.from])]
          : original.from,
      subject,
      text,
      // Sets In-Reply-To and References, and joins the original's thread.
      inReplyTo: row.messageId,
      tenant: row.tenant,
    });
    await ctx.db.insert("mailbox", {
      tenant: row.tenant,
      threadId: row.threadId,
      messageId: id,
      direction: "outbound",
      from: "support@example.com",
      subject,
      text,
      attachments: [],
      at: Date.now(),
    });
    return id;
  },
});
```

The reply goes to the stored message's `From`, and also to its `Reply-To` only when the sender is proved, by a DMARC pass (`verdicts.dmarc === "pass"`) on a mail without [`malformedHeaders`](inbound.md): otherwise anyone could have written the `Reply-To`, and your answer would go to them. When the customer answers your reply, the answer arrives with the same `threadId` and a `parent` naming your message, so it lands in the same conversation.

What your app owns:

- **Auth.** `get`, `inboundBody`, `attachmentUrl` and `status` take bare ids, and the component has no notion of users. `requireStaff` and `rowOfCaller` stand in for your own rules. `thread` reads only the caller's tenant. The others take the id of a `mailbox` row, never a component message id, and reach the message only through a row of the caller's tenant, so a guessed id gets nothing. An action has no `ctx.db`, so `messageBody` runs the same check as the internal query `rowForAction`. The public samples on the other pages call the same helpers, apart from `setNewsletter` ([Unsubscribe](delivery-events.md#unsubscribe)), which acts only on the caller's own verified address; the admin ones, and `receiveFromRouter`, are `internal*` functions for you to call from your own authorised code.
- **Tenants.** The component threads within a tenant, but a thread id is a Message-ID, so two tenants can hold the same one: the table's index starts with the tenant, and the caller's tenant comes from their `staff` row, never from an argument. A single-tenant app has no tenant: its staff and mailbox rows have none, and they match. If you set a default `tenant` in the `Email` options, inbound mail carries it, so give your staff rows that tenant too.
- **Retention.** `cleanup` deletes stored bodies and attachment files past its cut-off, and with `purge: true` the messages too (see [Housekeeping](housekeeping.md)); keep in your table what you need for longer.
- **Trust.** Threading follows the `In-Reply-To` and `References` headers the sender wrote, so anyone who quotes a Message-ID joins its thread (which one, when several messages have that id, is under Threads in [Inbound mail](inbound.md)). Check `verdicts`, and `parent.senderWasRecipient` for a reply to your own mail, before you act on who a message claims to be from.
