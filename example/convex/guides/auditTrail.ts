/**
 * Every code sample in `docs/guides/audit-trail.md` is copied from this file,
 * so the guide is type-checked against the real API by `bun run check`.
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
  type QueryBuilder,
  queryGeneric,
  type SchemaDefinition,
  type TableNamesInDataModel,
} from "convex/server";
import { v } from "convex/values";
import { type SendInput, vEventForApp } from "../../../src/client/index.js";
import { mail } from "../email";

// Not in the guide. This app's generated data model does not have the tables
// below, so the builders and `Doc` are typed here with them, as an app's own
// `./_generated/server` and `./_generated/dataModel` type them once the
// tables are in its schema.
type DataModel = DataModelFromSchemaDefinition<
  SchemaDefinition<
    {
      auditedMessages: typeof auditedMessages;
      auditEvents: typeof auditEvents;
      staff: typeof staff;
    },
    true
  >
>;
type Doc<T extends TableNamesInDataModel<DataModel>> = DocumentByName<
  DataModel,
  T
>;
const query = queryGeneric as QueryBuilder<DataModel, "public">;
const internalMutation = internalMutationGeneric as MutationBuilder<
  DataModel,
  "internal"
>;

// --- Tables -------------------------------------------------------------------

/**
 * One row per message your app sends through `sendAudited`. Events carry no
 * tenant, so this row is where a message's tenant comes from.
 */
export const auditedMessages = defineTable({
  tenant: v.optional(v.string()),
  messageId: v.string(), // the component's message id
  subject: v.string(),
  at: v.number(),
}).index("by_message", ["messageId"]);

/** Your copy of each delivery event, kept as long as you keep it. */
export const auditEvents = defineTable({
  tenant: v.optional(v.string()),
  messageId: v.string(),
  type: v.string(), // sent, delivered, bounced, complained, ...
  bounceType: v.optional(v.string()),
  at: v.number(),
}).index("by_message", ["messageId"]);

// --- Sending ------------------------------------------------------------------

/**
 * `mail.send`, plus your own row for the message. Call it where you would
 * call `mail.send`, from code that has already checked who is asking.
 */
export async function sendAudited(
  ctx: GenericMutationCtx<DataModel>,
  msg: SendInput,
): Promise<string> {
  const messageId = await mail.send(ctx, msg);
  await ctx.db.insert("auditedMessages", {
    tenant: msg.tenant,
    messageId,
    subject: msg.subject,
    at: Date.now(),
  });
  return messageId;
}

// --- Copying events -----------------------------------------------------------

/** Set as `onEvent`: copies each event of an audited message. */
export const recordEvent = internalMutation({
  args: vEventForApp, // { messageId, type, bounceType?, at, tags, recipients? }
  handler: async (ctx, e): Promise<null> => {
    const sent = await ctx.db
      .query("auditedMessages")
      .withIndex("by_message", (q) => q.eq("messageId", e.messageId))
      .unique();
    // Not a message you audit (another part of your app sent it): skip it.
    if (!sent) return null;
    await ctx.db.insert("auditEvents", {
      tenant: sent.tenant, // from your row: the event has none
      messageId: e.messageId,
      type: e.type,
      bounceType: e.bounceType,
      at: e.at,
    });
    return null;
  },
});

// --- Auth: the app's own rules ----------------------------------------------------

/** Who may read the trail, and for which tenant. Add it as `staff`. */
export const staff = defineTable({
  tokenIdentifier: v.string(), // from `ctx.auth.getUserIdentity()`
  tenant: v.optional(v.string()), // none: the `tenant` in your `Email` options
}).index("by_token", ["tokenIdentifier"]);

type Caller = { staff: Doc<"staff">; tenant: string | undefined };

/**
 * Your app's rule for who may read the trail: a row in your `staff` table.
 * No tenant on the row means the `tenant` in your `Email` options.
 */
async function requireStaff(ctx: {
  auth: Auth;
  db: GenericDatabaseReader<DataModel>;
}): Promise<Caller> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new Error("not signed in");
  const staff = await ctx.db
    .query("staff")
    .withIndex("by_token", (q) =>
      q.eq("tokenIdentifier", identity.tokenIdentifier),
    )
    .unique();
  if (!staff) throw new Error("not a staff member");
  // The tenant comes from your row, never from an argument.
  return { staff, tenant: staff.tenant ?? mail.options.tenant };
}

// --- The timeline -----------------------------------------------------------------

type TimelineEvent = { type: string; bounceType?: string; at: number };

/** One message's delivery events, oldest first, for staff of its tenant. */
export const timeline = query({
  args: { id: v.id("auditedMessages") },
  handler: async (ctx, { id }): Promise<TimelineEvent[]> => {
    const { tenant } = await requireStaff(ctx);
    const row = await ctx.db.get(id);
    // Another tenant's row gets the same answer as a missing one.
    if (!row || (row.tenant ?? mail.options.tenant) !== tenant) {
      throw new Error("no such message");
    }
    // The component's log while it has the message (null once purged), and
    // your copies, which outlive the purge.
    const live = (await mail.get(ctx, row.messageId))?.events ?? [];
    const kept = await ctx.db
      .query("auditEvents")
      .withIndex("by_message", (q) => q.eq("messageId", row.messageId))
      .take(200);
    const byKey = new Map<string, TimelineEvent>();
    for (const e of [...live, ...kept]) {
      const key = `${e.type}@${e.at}`;
      if (!byKey.has(key)) {
        byKey.set(key, { type: e.type, bounceType: e.bounceType, at: e.at });
      }
    }
    return [...byKey.values()].sort((a, b) => a.at - b.at);
  },
});
