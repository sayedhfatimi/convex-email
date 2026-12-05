/**
 * Every code sample in `docs/guides/newsletter.md` is copied from this file,
 * so the guide is type-checked against the real API by `bun run check`.
 * Nothing here is called by the example app itself.
 */
import {
  type DataModelFromSchemaDefinition,
  defineTable,
  internalMutationGeneric,
  type MutationBuilder,
  mutationGeneric,
  type SchemaDefinition,
} from "convex/server";
import { v } from "convex/values";
import { vUnsubscribeForApp } from "../../../src/client/index.js";
import { mail } from "../email";

// Not in the guide. This app's generated data model does not have the table
// below, so the builders are typed here with it, as an app's own
// `./_generated/server` types them once the table is in its schema.
type DataModel = DataModelFromSchemaDefinition<
  SchemaDefinition<{ subscribers: typeof subscribers }, true>
>;
const mutation = mutationGeneric as MutationBuilder<DataModel, "public">;
const internalMutation = internalMutationGeneric as MutationBuilder<
  DataModel,
  "internal"
>;

// --- The list -----------------------------------------------------------------

/** Your subscriber list: one row per address that ever chose. */
export const subscribers = defineTable({
  address: v.string(), // lower-case, as the component stores it
  subscribed: v.boolean(),
})
  .index("by_address", ["address"])
  .index("by_subscribed", ["subscribed"]);

/** The signed-in person subscribes or unsubscribes their own address. */
export const setSubscribed = mutation({
  args: { on: v.boolean() },
  handler: async (ctx, { on }): Promise<void> => {
    // The address comes from the caller's identity, never from an argument,
    // and only once your auth provider has verified it.
    const user = await ctx.auth.getUserIdentity();
    if (!user?.email) throw new Error("not signed in");
    if (user.emailVerified !== true) throw new Error("email not verified");
    const address = user.email.trim().toLowerCase();
    const row = await ctx.db
      .query("subscribers")
      .withIndex("by_address", (q) => q.eq("address", address))
      .unique();
    if (row) await ctx.db.patch(row._id, { subscribed: on });
    else await ctx.db.insert("subscribers", { address, subscribed: on });
    // The component keeps its own opt-out from the one-click link. Clear it
    // on a re-subscribe, or the next issue to this address is dropped.
    await mail.unsubscribes.set(ctx, {
      address,
      category: "newsletter",
      unsubscribed: !on,
    });
  },
});

// --- Sending an issue ---------------------------------------------------------

/** The address issues go out from: a domain you send from. */
const NEWSLETTER_FROM = "News <news@example.com>";

/**
 * One message per subscriber, on the bulk lane. Internal: your own admin
 * function or a cron calls it, after checking who is asking.
 */
export const sendIssue = internalMutation({
  args: { subject: v.string(), html: v.string() },
  handler: async (ctx, { subject, html }): Promise<number> => {
    const list = await ctx.db
      .query("subscribers")
      .withIndex("by_subscribed", (q) => q.eq("subscribed", true))
      .collect();
    for (const { address } of list) {
      await mail.send(ctx, {
        from: NEWSLETTER_FROM,
        to: address, // one recipient: the unsubscribe link names it
        subject,
        html,
        stream: "bulk",
        category: "newsletter",
      });
    }
    return list.length;
  },
});

// --- One-click unsubscribe ----------------------------------------------------

/** Set as `onUnsubscribe`: a one-click opt-out turns the row off. */
export const onNewsletterUnsubscribe = internalMutation({
  args: vUnsubscribeForApp, // { tenant?, address, category, at }
  handler: async (ctx, { address, category }): Promise<null> => {
    if (category !== "newsletter") return null;
    const row = await ctx.db
      .query("subscribers")
      .withIndex("by_address", (q) => q.eq("address", address))
      .unique();
    if (row) await ctx.db.patch(row._id, { subscribed: false });
    else await ctx.db.insert("subscribers", { address, subscribed: false });
    return null;
  },
});
