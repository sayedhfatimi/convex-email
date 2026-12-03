import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  /** What `route` saw for each inbound message; read by `probes:inboundSummary`. */
  probeInbox: defineTable({
    messageId: v.string(),
    from: v.any(),
    subject: v.string(),
    threadId: v.string(),
    parent: v.optional(v.any()),
    verdicts: v.any(),
    attachments: v.any(),
    truncated: v.optional(v.boolean()),
    tenantAdopted: v.optional(v.boolean()),
    at: v.number(),
  }),
});
