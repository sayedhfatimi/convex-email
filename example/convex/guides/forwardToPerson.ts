/**
 * Every code sample in `docs/guides/forward-to-a-person.md` is copied from
 * this file, so the guide is type-checked against the real API by
 * `bun run check`. Nothing here is called by the example app itself.
 */
import {
  type Auth,
  type DataModelFromSchemaDefinition,
  type DocumentByName,
  defineTable,
  type GenericDatabaseReader,
  internalMutationGeneric,
  type MutationBuilder,
  mutationGeneric,
  type SchemaDefinition,
  type TableNamesInDataModel,
} from "convex/server";
import { v } from "convex/values";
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
      people: typeof people;
      forwardRoutes: typeof forwardRoutes;
    },
    true
  >
>;
type Doc<T extends TableNamesInDataModel<DataModel>> = DocumentByName<
  DataModel,
  T
>;
const mutation = mutationGeneric as MutationBuilder<DataModel, "public">;
const internalMutation = internalMutationGeneric as MutationBuilder<
  DataModel,
  "internal"
>;

// --- Tables -------------------------------------------------------------------

/** Stands in for your own users table. */
export const people = defineTable({
  tenant: v.optional(v.string()), // your `Email` options' `tenant`, if you set one
  tokenIdentifier: v.string(), // from `ctx.auth.getUserIdentity()`
  email: v.string(), // where forwards go: a bare address your app has verified
  name: v.string(),
}).index("by_token", ["tokenIdentifier"]);

/** Which person receives mail sent to a reserved address. */
export const forwardRoutes = defineTable({
  tenant: v.optional(v.string()), // the same tenant as the person's
  address: v.string(), // the reserved address, lower-case
  personId: v.id("people"),
}).index("by_address", ["tenant", "address"]);

// --- The manual button --------------------------------------------------------

/** The signed-in user, from your own users table. */
async function requireUser(ctx: {
  auth: Auth;
  db: GenericDatabaseReader<DataModel>;
}): Promise<Doc<"people">> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new Error("not signed in");
  const user = await ctx.db
    .query("people")
    .withIndex("by_token", (q) =>
      q.eq("tokenIdentifier", identity.tokenIdentifier),
    )
    .unique();
  if (!user) throw new Error("no such user");
  return user;
}

/** The address forwards go out from: a domain you send from. */
const FORWARD_FROM = "Forwards <forwards@example.com>";

/** The signed-in user forwards a message sent to one of their addresses. */
export const forwardToMe = mutation({
  args: { messageId: v.string() },
  handler: async (ctx, { messageId }): Promise<string> => {
    const user = await requireUser(ctx);
    const original = await mail.get(ctx, messageId);
    // In the person's own tenant, whatever the route says. Another tenant's
    // message gets the same error as a missing one.
    if (!original || original.tenant !== user.tenant) {
      throw new Error("no such message");
    }
    // Theirs only if one of the addresses it went to is routed to them.
    let theirs = false;
    for (const a of [...original.to, ...original.cc]) {
      const route = await ctx.db
        .query("forwardRoutes")
        .withIndex("by_address", (q) =>
          q.eq("tenant", user.tenant).eq("address", a.trim().toLowerCase()),
        )
        .unique();
      if (route?.personId === user._id) theirs = true;
    }
    if (!theirs) throw new Error("not your message");
    return await mail.forward(ctx, {
      inbound: messageId,
      from: FORWARD_FROM,
      // Their own address, from your table, never from an argument.
      to: user.email,
      tenant: original.tenant,
    });
  },
});

// --- Reserved addresses -------------------------------------------------------

/** RFC 3834: the header every forward carries, and so a loop guard. */
function isAutoForwarded(m: InboundForApp): boolean {
  return m.headers.some(
    ({ name, value }) =>
      name.toLowerCase() === "auto-submitted" &&
      value.trim().toLowerCase() === "auto-forwarded",
  );
}

/** Set as `onInbound` in the `Email` options. */
export const forwardReserved = internalMutation({
  args: vInboundForApp,
  handler: async (ctx, m): Promise<{ handled: boolean; note?: string }> => {
    // A forward that comes back, say between two reserved addresses. Kept
    // unhandled, so a person can see it.
    if (isAutoForwarded(m)) {
      return { handled: false, note: "auto-forwarded: not forwarded again" };
    }

    // The addresses the provider delivered the mail to, so a reserved
    // address given only as Bcc is routed too. A raw hand-in has none, so it
    // falls back to the To and Cc headers.
    const addresses = new Set(
      m.deliveredTo ??
        [...m.to, ...m.cc].map((a) => a.address.trim().toLowerCase()),
    );
    const recipients = new Map<string, Doc<"people">>();
    for (const address of addresses) {
      const route = await ctx.db
        .query("forwardRoutes")
        .withIndex("by_address", (q) =>
          q.eq("tenant", m.tenant).eq("address", address),
        )
        .unique();
      const person = route && (await ctx.db.get(route.personId));
      // A person in another tenant never receives this tenant's mail.
      if (person && person.tenant === route.tenant) {
        recipients.set(person._id, person);
      }
    }
    if (recipients.size === 0)
      return { handled: false, note: "no reserved address" };

    try {
      for (const person of recipients.values()) {
        await mail.forward(ctx, {
          inbound: m.messageId,
          from: FORWARD_FROM,
          to: person.email,
          note: { text: "Sent to an address that forwards to you." },
          tenant: m.tenant,
          // A retry of this handler queues no second copy.
          idempotencyKey: `forward-${m.messageId}-${person._id}`,
        });
      }
    } catch (error) {
      // Over the provider's size limit, say: keep it for a person to see.
      return { handled: false, note: String(error) };
    }
    return { handled: true };
  },
});
