/**
 * Every code sample in `docs/guides/reply-by-email.md` is copied from this
 * file, so the guide is type-checked against the real API by `bun run check`.
 * Nothing here is called by the example app itself.
 */
import {
  type Auth,
  type DataModelFromSchemaDefinition,
  type DocumentByName,
  defineTable,
  type GenericDatabaseReader,
  type GenericMutationCtx,
  internalMutationGeneric,
  type MutationBuilder,
  mutationGeneric,
  type QueryBuilder,
  queryGeneric,
  type SchemaDefinition,
  type TableNamesInDataModel,
} from "convex/server";
import { type GenericId, v } from "convex/values";
import {
  type InboundForApp,
  vInboundForApp,
} from "../../../src/client/index.js";
import { mail } from "../email";

// Not in the guide. This app's generated data model does not have the tables
// below, so the builders and `Doc` are typed here with them, as an app's own
// `./_generated/server` and `./_generated/dataModel` type them once the
// tables are in its schema.
type DataModel = DataModelFromSchemaDefinition<
  SchemaDefinition<
    {
      users: typeof users;
      issues: typeof issues;
      issueMembers: typeof issueMembers;
      issueComments: typeof issueComments;
    },
    true
  >
>;
type Doc<T extends TableNamesInDataModel<DataModel>> = DocumentByName<
  DataModel,
  T
>;
const query = queryGeneric as QueryBuilder<DataModel, "public">;
const mutation = mutationGeneric as MutationBuilder<DataModel, "public">;
const internalMutation = internalMutationGeneric as MutationBuilder<
  DataModel,
  "internal"
>;

// --- Tables -------------------------------------------------------------------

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

// --- Who may comment: the app's own rules ---------------------------------------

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

// --- Sending the notification ---------------------------------------------------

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

// --- Receiving the reply --------------------------------------------------------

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

// --- Stripping the quoted text --------------------------------------------------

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
