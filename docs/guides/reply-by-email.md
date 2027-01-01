# Reply by email

Your app emails people when something happens, here a new comment on an issue. They answer the email, and the answer is posted as their comment, as if they had typed it in the app.

This guide is about doing that safely. Anyone can send your app an email that looks like a reply, with any `From` they like, so the reply is posted only when the component shows it answers a notification you sent to that person, and only as the user the notification names.

The live demo at [demo.convex-email.dev](https://demo.convex-email.dev) shows the receiving side of the component: incoming mail, grouped by thread.

Every code block here is copied from [`example/convex/guides/replyByEmail.ts`](../../example/convex/guides/replyByEmail.ts), which `bun run check` type-checks against the component's real API.

## Before you start

You need the set-up from these docs: the component installed, `convex/email.ts` with your `mail` client and [`credentials`](../reference/hooks.md#credentials) callback, and a provider receiving mail for the domain you send notifications from (see [What your app writes](../what-your-app-writes.md), [Inbound mail](../inbound.md), and [Resend set-up](../get-started/resend.md) or [Amazon SES set-up](../get-started/ses.md)).

In the samples, `mail` is the `Email` client from your `convex/email.ts`; `vInboundForApp` and the [`InboundForApp`](../reference/types.md#inboundforapp) type come from `@sayedhfatimi/convex-email`, `v` and `GenericId` from `convex/values`, and `defineTable`, `Auth`, `GenericDatabaseReader` and `GenericMutationCtx` from `convex/server`. In your app, put the code in `convex/replyByEmail.ts`, add the tables to `defineSchema` under their names, and use the builders from `./_generated/server` and `Doc` and `DataModel` from `./_generated/dataModel` (where `GenericMutationCtx<DataModel>` is `MutationCtx` from `./_generated/server`, and `GenericId<"issueComments">` is `Id<"issueComments">`).

## How it fits together

- When someone comments, the app sends each other member of the issue their own notification, with `tags` naming the issue and the member's user id.
- The member presses reply. The answer comes back to the notification's address, and the component calls your [`onInbound`](../reference/hooks.md#oninbound) mutation with a `parent`: the notification it answers, with the tags you set.
- Your `onInbound` mutation checks that the reply came from the person the notification went to, finds the issue and the user from the tags, checks that the user may still comment there, cuts the quoted text off, and posts the rest as that user's comment.

Nothing the sender wrote decides which issue the comment lands on or whose name it carries. Those come from the tags on your own outbound message.

## The tables

Four tables of your own. `users` stands in for the users table your app already has.

```ts
/** Stands in for your own users table. */
export const users = defineTable({
  tenant: v.optional(v.string()),
  tokenIdentifier: v.string(), // from `ctx.auth.getUserIdentity()`
  email: v.string(), // where notifications go: a bare address, no name
  name: v.string(),
}).index("by_token", ["tokenIdentifier"]);

/** The thing people comment on. */
export const issues = defineTable({
  tenant: v.optional(v.string()),
  title: v.string(),
  locked: v.boolean(), // no new comments, from the app or by email
});

/** Who may read and comment on an issue, and gets its notifications. */
export const issueMembers = defineTable({
  issueId: v.id("issues"),
  userId: v.id("users"),
}).index("by_issue", ["issueId", "userId"]);

export const issueComments = defineTable({
  issueId: v.id("issues"),
  authorId: v.id("users"),
  body: v.string(),
  messageId: v.optional(v.string()), // the reply it came from, if by email
  at: v.number(),
})
  .index("by_issue", ["issueId", "at"])
  .index("by_message", ["messageId"]);
```

## Who may comment

The component has no notion of users. Your app decides who may read an issue and who may comment on it, and the same two rules serve the app and email replies:

```ts
/** The signed-in user, from your own users table. */
async function requireUser(ctx: {
  auth: Auth;
  db: GenericDatabaseReader<DataModel>;
}): Promise<Doc<"users">> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new Error("not signed in");
  const user = await ctx.db
    .query("users")
    .withIndex("by_token", (q) =>
      q.eq("tokenIdentifier", identity.tokenIdentifier),
    )
    .unique();
  if (!user) throw new Error("no such user");
  return user;
}

/** Your rule for who may see an issue: a member, in the issue's tenant. */
async function isMember(
  db: GenericDatabaseReader<DataModel>,
  issue: Doc<"issues">,
  user: Doc<"users">,
): Promise<boolean> {
  if (user.tenant !== issue.tenant) return false;
  const row = await db
    .query("issueMembers")
    .withIndex("by_issue", (q) =>
      q.eq("issueId", issue._id).eq("userId", user._id),
    )
    .first();
  return row !== null;
}

/** Your rule for who may comment: a member, while the issue is unlocked. */
async function mayComment(
  db: GenericDatabaseReader<DataModel>,
  issue: Doc<"issues">,
  user: Doc<"users">,
): Promise<boolean> {
  return !issue.locked && (await isMember(db, issue, user));
}

const MAX_COMMENT = 10_000;

/** A comment's text, trimmed, or null when it is empty or too long. */
function commentBody(text: string): string | null {
  const body = text.trim();
  return body.length > 0 && body.length <= MAX_COMMENT ? body : null;
}

/** An issue's newest comments. */
export const comments = query({
  args: { issueId: v.id("issues") },
  handler: async (ctx, { issueId }) => {
    const user = await requireUser(ctx);
    const issue = await ctx.db.get(issueId);
    if (!issue || !(await isMember(ctx.db, issue, user))) {
      throw new Error("no such issue");
    }
    return await ctx.db
      .query("issueComments")
      .withIndex("by_issue", (q) => q.eq("issueId", issueId))
      .order("desc")
      .take(50);
  },
});

/** Comment from the app. */
export const addComment = mutation({
  args: { issueId: v.id("issues"), body: v.string() },
  handler: async (
    ctx,
    { issueId, body },
  ): Promise<GenericId<"issueComments">> => {
    const user = await requireUser(ctx);
    const issue = await ctx.db.get(issueId);
    if (!issue || !(await mayComment(ctx.db, issue, user))) {
      throw new Error("you may not comment on this issue");
    }
    const text = commentBody(body);
    if (text === null) {
      throw new Error("a comment needs 1 to 10,000 characters");
    }
    return await postComment(ctx, issue, user, text);
  },
});
```

`isMember` is where the tenant check goes: a user of one tenant is never a member of another tenant's issue, even if a membership row says so. `comments` and `addComment` load the issue by id and check membership before they read or write anything about it, so a guessed id gets nothing. A single-tenant app has no tenant, and `user.tenant !== issue.tenant` is then always false.

## Sending the notification

`postComment` stores the comment, then sends each other member of the issue their own notification.

```ts
/** The first line of every notification; a reply is cut where it appears. */
const REPLY_ABOVE = "Reply above this line to comment.";

/** Store a comment and email the issue's other members. Check first. */
async function postComment(
  ctx: GenericMutationCtx<DataModel>,
  issue: Doc<"issues">,
  author: Doc<"users">,
  body: string,
  messageId?: string,
): Promise<GenericId<"issueComments">> {
  const commentId = await ctx.db.insert("issueComments", {
    issueId: issue._id,
    authorId: author._id,
    body,
    messageId,
    at: Date.now(),
  });
  const members = await ctx.db
    .query("issueMembers")
    .withIndex("by_issue", (q) => q.eq("issueId", issue._id))
    .take(100);
  for (const { userId } of members) {
    if (userId === author._id) continue;
    const member = await ctx.db.get(userId);
    if (!member) continue;
    // One message per recipient, so the tags name the one person it went to.
    await mail.send(ctx, {
      from: "Issues <issues@example.com>",
      to: member.email,
      subject: `New comment on ${oneLine(issue.title)}`,
      text: [
        REPLY_ABOVE,
        "",
        `${author.name} commented:`,
        "",
        body,
        "",
        `https://app.example.com/issues/${issue._id}`,
      ].join("\n"),
      tags: { issue: issue._id, user: member._id },
      // Asks autoresponders not to answer it (RFC 3834).
      headers: [{ name: "Auto-Submitted", value: "auto-generated" }],
      tenant: issue.tenant,
    });
  }
  return commentId;
}

/** `send` throws on control characters in a subject; a title may have them. */
function oneLine(title: string): string {
  return Array.from(title, (c) => (c < " " || c === "\x7f" ? " " : c))
    .join("")
    .slice(0, 200);
}
```

What matters in the `send`:

- **One message per recipient.** The component sets `senderWasRecipient` when the reply's `From` is one of the notification's recipients. With one recipient per message, the tags name the only person who can pass that check. Sent to several people at once, any of them could answer and post as the user the tags name.
- **`tags`** are stored with the message and come back as `parent.tags` on a reply. Keep them to ids: keys start with a letter, values match `[A-Za-z0-9_-]{1,256}` (Convex ids do), and the `cx_` prefix is reserved. They are also sent to the provider as its own message tags, so keep secrets and personal data out of them.
- **`tenant`** is the issue's tenant. On one shared Resend account mounted with one account-level route, a reply arrives with no tenant and takes the notification's tenant when its sender was a recipient (`tenantAdopted`); see [Tenants](../tenants.md). With per-tenant routes (each tenant its own provider account, or its own SES SNS subscription), it arrives in the route's tenant. An app with one tenant per deployment (`tenant` in the `Email` options) stores issues without a tenant; its notifications, and the replies to them, are in that default tenant.
- **`Auto-Submitted: auto-generated`** asks autoresponders not to answer the notification.
- **The marker line** at the top of the text marks where the quoted notification starts in a reply (see below).

Replies go to the `From` address unless you set `replyTo`. Either way that address must be on a domain you receive mail for (for Resend, listed in `resend.ownDomains`).

`send` only queues each message; delivery happens in the background. While the component is in test mode, only allowlisted addresses really receive them. Each `send` is a call into the component inside your mutation, and `postComment` notifies at most 100 members; for larger issues, send from a scheduled function in batches instead. To let people turn notifications off, add a `category` and configure [unsubscribe links](../delivery-events.md#unsubscribe).

## Receiving the reply

Set `postReply` as `onInbound` in your `Email` options (`onInbound: internal.replyByEmail.postReply` when the file is `convex/replyByEmail.ts`). An app has one `onInbound`: if it receives other mail too, move the handler's body into a plain function and call it from your `onInbound` for mail whose `parent.tags` has an `issue`.

```ts
/** Set as `onInbound` in the `Email` options. */
export const postReply = internalMutation({
  args: vInboundForApp,
  handler: async (ctx, m): Promise<{ handled: boolean; note?: string }> => {
    // Handled, so the retention purge deletes the component's copy.
    const ignore = (note: string) => ({ handled: true, note });

    // `parent` is set only when the mail cites one of our messages, and
    // `tags` are the ones we sent it with: the sender wrote neither.
    const issueTag = m.parent?.tags.issue;
    const userTag = m.parent?.tags.user;
    if (!m.parent || issueTag === undefined || userTag === undefined) {
      return ignore("not a reply to a notification");
    }
    // Anyone can quote a notification's Message-ID: act only on a reply
    // from an address the notification was sent to...
    if (!m.parent.senderWasRecipient) {
      return ignore("sender was not a recipient of the notification");
    }
    // ...and only when the sender's domain vouches for that From address.
    if (m.verdicts.dmarc !== "pass") return ignore("DMARC did not pass");
    // Another program, the one that checked DMARC too, may read another From.
    if (m.malformedHeaders) return ignore("malformed headers");
    // Out-of-office replies would post a comment, which notifies, and so on.
    if (isAutomatic(m)) return ignore("automatic reply");
    // Headers past the component's cap are dropped, `Auto-Submitted` too.
    if (m.truncated) return ignore("truncated");
    // Over 256 KiB, the text is not inline.
    if (m.bodyByReference || m.text === undefined) {
      return ignore("no inline text");
    }

    // Post as the user the tag names, never as whoever the From claims.
    const userId = ctx.db.normalizeId("users", userTag);
    const issueId = ctx.db.normalizeId("issues", issueTag);
    const user = userId === null ? null : await ctx.db.get(userId);
    const issue = issueId === null ? null : await ctx.db.get(issueId);
    if (!user || !issue) return ignore("the user or the issue is gone");
    // The notification went to the address the user had then.
    if (m.from.address.toLowerCase() !== user.email.toLowerCase()) {
      return ignore("not the user's current address");
    }
    // The reply is in its notification's tenant: the issue's, or the
    // `tenant` in your `Email` options for rows stored without one.
    if ((issue.tenant ?? mail.options.tenant) !== m.tenant) {
      return ignore("the issue is in another tenant");
    }
    // The same rule as the app.
    if (!(await mayComment(ctx.db, issue, user))) {
      return ignore("the user may not comment on this issue");
    }
    const body = commentBody(replyText(m.text));
    if (body === null) return ignore("empty or too long");
    // This message, handed over again by a retry, or the same reply, delivered
    // to another of your addresses by itself.
    for (const copy of [m.messageId, ...(m.copies ?? [])]) {
      const posted = await ctx.db
        .query("issueComments")
        .withIndex("by_message", (q) => q.eq("messageId", copy))
        .first();
      if (posted) return ignore("already posted");
    }
    await postComment(ctx, issue, user, body, m.messageId);
    return { handled: true };
  },
});

/** RFC 3834 `Auto-Submitted`, and the headers older autoresponders set. */
function isAutomatic(m: InboundForApp): boolean {
  return m.headers.some(({ name, value }) => {
    const header = name.toLowerCase();
    const said = value.trim().toLowerCase();
    return (
      (header === "auto-submitted" && said !== "no") ||
      (header === "precedence" &&
        ["auto_reply", "bulk", "junk"].includes(said)) ||
      header === "x-autoreply" ||
      header === "x-autorespond"
    );
  });
}
```

The checks, in order, and why each one is there:

- **`parent` with both tags.** `parent` is set only when the mail cites one of your outbound messages in `In-Reply-To` or `References`, always one in the thread the reply is filed under; its `tags` are the ones you stored when you sent it. Mail that answers no notification is not a comment.
- **`parent.senderWasRecipient`.** A notification's Message-ID is not a secret: it is in every copy of the notification, and anyone who sees a forwarded copy, or guesses it, can cite it. `senderWasRecipient` is `true` only when the reply's `From` is one of the notification's recipients, so a stranger citing the Message-ID is ignored. The component also gives a stranger no tenant from it.
- **`verdicts.dmarc === "pass"`.** `From` is just a header the sender writes; `senderWasRecipient` compares addresses and authenticates nothing. A DMARC pass means the sender's domain vouches for the `From` address. Without it, anyone who knows a member's address could post as them.
- **No `malformedHeaders`.** Such a mail may have another `From` for the server that checked DMARC than for you (see [Inbound mail](../inbound.md)), so the pass says nothing about the address you see.
- **Not an automatic reply.** An out-of-office reply passes every other check. Posted, it would notify the other members, whose own out-of-office replies would be posted in turn.
- **Not truncated.** The component marks a message `truncated` when it cut something to fit its limits (see Limits in [Inbound mail](../inbound.md)), and headers past its cap are dropped: an `Auto-Submitted` header among them would be lost, and `isAutomatic` would miss it. A person's reply is rarely that large, so a truncated one is ignored.
- **Inline text.** See [Large replies](#large-replies).
- **The user and the issue from the tags,** with `normalizeId`, since a tag is a plain string. The comment is posted as the user the tag names, never as whoever the `From` claims to be.
- **The user's current address.** The notification went to the address the user had when it was sent. If they have changed it since, whoever now holds the old address could otherwise still post as them. The comparison expects `users.email` to be a bare address, without a display name; both sides are lower-cased.
- **The issue's tenant.** A reply is in the tenant of the notification it answers, so it must match the issue's. An issue stored without a tenant is in the `tenant` set in your `Email` options (`mail.options.tenant`, `undefined` when you set none), as the component treats a send without one, so that is what the reply's tenant is compared with.
- **The same rule as the app:** the issue may have been locked, or the user removed from it, since the notification went out.
- **Not posted before.** The sender's server may deliver one reply to two of your addresses by itself, for example when the person also copies in your support address. Each delivery is a message of its own with the same `parent`, so without this check the comment is posted, and everybody notified, twice. `copies` names the other deliveries, and the message's own id is looked up too, because a retry can hand over one that is posted already. One that it leaves out, because this one is verified better, had no DMARC pass, so no comment was posted for it. The check comes after the others, and looks for a comment rather than for a copy, so that a reply is still posted when an earlier copy was not.

A DMARC pass authenticates the domain, not the mailbox: it does not stop a domain that lets its own users send as each other. A domain with no DMARC record never gets a pass, so its users' replies are ignored; tell them to comment in the app. If the component recorded no verdicts for a message (see Verdicts in [Inbound mail](../inbound.md)), it never gets a pass either.

The automatic-reply check reads the headers well-behaved autoresponders set. An autoresponder that sets none still gets through, so keep the notification's own `Auto-Submitted` header, which most autoresponders respect.

## Mail you don't post: handled or unhandled

Every reply `postReply` does not post is returned as `handled: true`, with a note saying why. The note is kept on the component's inbound row, and the component's copy is then handled, so the retention [`cleanup`](../reference/housekeeping.md#cleanup) deletes it in time.

Returning `handled: false` instead would keep each ignored message `unhandled` until a person acts on it: it would show in [`listUnhandled`](../reference/inbound.md#listunhandled), and `cleanup` would never purge it. The support-desk guide explains the trade-off in [Spam and held mail: handled or unhandled](support-desk.md#spam-and-held-mail-handled-or-unhandled). For replies to notifications, nobody needs to look at the ones that fail, so this guide drops them.

A person whose reply was ignored hears nothing. If you want to tell them, email the address on their account, never the reply's `From`, and only after the checks that identify them have passed: answering an unauthenticated `From` sends your mail to whoever's address a forger used.

## Stripping the quoted text

A reply holds the person's new text and, under it, usually the notification they answered and their signature. Cutting those off is your app's job; the component hands over the whole text.

```ts
/**
 * The new text at the top of a reply: everything above the quoted
 * notification or the signature. A heuristic, not a parser.
 */
function replyText(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const kept: string[] = [];
  for (const [i, line] of lines.entries()) {
    const next = lines[i + 1] ?? "";
    if (
      line.includes(REPLY_ABOVE) || // our marker, quoted or not
      line.startsWith(">") || // the first quoted line
      line === "-- " || // the signature separator
      line === "--" || // the same, with its space trimmed
      /^-{2,}\s*Original Message\s*-{2,}$/i.test(line.trim()) ||
      /^_{20,}$/.test(line.trim()) || // a line some clients put above a quote
      // "On <date>, <name> wrote:", which some clients wrap onto two lines.
      (/^On\s/.test(line) &&
        (/wrote:\s*$/.test(line) || /wrote:\s*$/.test(next)))
    ) {
      break;
    }
    kept.push(line);
  }
  return kept.join("\n");
}
```

`replyText` keeps every line above the first of these:

- the marker line from the notification, quoted or not;
- a line starting with `>`, the usual quoting in plain text;
- the signature separator, `-- `;
- `-----Original Message-----`, or a line of underscores, which some clients put above the quoted message;
- `On <date>, <name> wrote:`, on one line or wrapped onto two.

It is a heuristic, and it has limits:

- Other quote headers, such as one in another language, or a `From:` and `Sent:` block, are kept; the marker line still cuts the notification itself off below them.
- An answer written between quoted lines loses everything after the first quoted line.
- A signature without the `-- ` separator is kept.
- A body line that happens to match a rule, such as one starting with `>`, cuts the reply there.

Mail from clients that send only HTML arrives with `text` derived from the HTML (`textFromHtml: true`). Quoted parts are then not marked with `>`, so the marker line, which is in the quoted notification's text, is what cuts the reply.

`commentBody` then applies the same limits as a comment typed in the app: an empty reply, or one over 10,000 characters, is not posted.

## Large replies

A message whose text and HTML together are over 256 KiB arrives with `bodyByReference: true` and no `text`. A reply that large is almost always a long quoted thread or pasted content, so `postReply` ignores it.

To post it anyway, read it in an action, and keep a row for it in a table of your own (`largeReplies`, say, with an index on `messageId`) until it is posted. The row has to be written in `postReply` itself: `copies` is only right while the hook runs, so if a scheduled function looked for the other deliveries instead, two of them could each miss the other and both post.

1. **In `postReply`,** run every other check first, those on the user, the issue and its tenant included. Then look for the message itself, or one of `copies`, among your comments, as for a small reply, and in `largeReplies`; if either has one, ignore this delivery. Otherwise insert a row with the message id, the reply's `From` address (`m.from.address`), the tenant (`m.tenant`) and the user and issue ids from the tags, schedule an internal action with the row's id and the message id, and return `handled: true`.
2. **The action** reads the text with [`mail.inboundBody(ctx, messageId)`](../reference/inbound.md#inboundbody) and passes it, with the row's id, to an internal mutation.
3. **The mutation** stops if the row is gone, and deletes it if not. It runs the text through `replyText` and `commentBody`, runs the checks on the user, the `From` against their current address, the issue's tenant and the issue again, since they can change in between, and posts the comment with the row's message id.

The row goes in the same transaction that posts the comment, so a later delivery finds one or the other, and running the action twice posts once. Convex doesn't run a failed action again: its row stays, so schedule the action again for rows that are still there after a few minutes.

## Retention

`cleanup` with `purge: true` deletes handled inbound mail and old outbound messages, notifications included (see [Housekeeping](../housekeeping.md)). A reply to a purged notification gets no `parent`, and on a shared Resend account no tenant, so `postReply` ignores it. Keep the purge cut-off longer than people take to answer a notification.

Comments are in your own table and stay. A comment's `messageId` names the reply it came from, which the purge may delete later.
