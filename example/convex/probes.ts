/**
 * Live probes for the real providers. Every function here is INTERNAL (the
 * deployment is public); run them with
 * `bunx convex run probes:<name> '<json args>'`.
 *
 * Test mode must let the simulator addresses through: set
 * `EMAIL_TEST_ALLOWLIST` to include them, for example
 * `bounced@resend.dev,complained@resend.dev,bounce@simulator.amazonses.com,complaint@simulator.amazonses.com`
 * plus the owner's own mailbox for `sendWithAttachment` and `forwardInbound`.
 *
 * The probes: `sendWithAttachment`, `bounceToSimulator`,
 * `complaintToSimulator`, `checkStatus`, `inboundSummary`, `suppressionsFor`
 * and `forwardInbound` (forward a received message, whose id
 * `inboundSummary` shows, to `to`).
 *
 * Pass `{ "ses": true }` to send from the SES test domain (and to the SES
 * simulator). `EMAIL_SEND_VIA` (`resend` or `ses`, default `resend`) decides
 * which provider carries it.
 */
import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import { mail } from "./email";

const RESEND_FROM = "Probe <probe@resend-test.convex-email.dev>";
const SES_FROM = "Probe <probe@ses-test.convex-email.dev>";

const sender = (ses: boolean | undefined) => (ses ? SES_FROM : RESEND_FROM);

export const sendWithAttachment = internalMutation({
  args: { to: v.string(), ses: v.optional(v.boolean()) },
  handler: async (ctx, { to, ses }): Promise<string> => {
    const bytes = new TextEncoder().encode("convex-email probe attachment\n")
      .buffer as ArrayBuffer;
    const attachment = await mail.storeAttachment(ctx, {
      bytes,
      filename: "probe.txt",
      contentType: "text/plain",
    });
    return await mail.send(ctx, {
      from: sender(ses),
      to,
      subject: "convex-email probe: attachment",
      text: "This is a convex-email probe. Please reply to this message once, ideally with an attachment.",
      html: "<p>This is a convex-email probe. Please reply to this message once, ideally with an attachment.</p>",
      attachments: [attachment],
      tags: { probe: "attachment" },
    });
  },
});

export const bounceToSimulator = internalMutation({
  args: { ses: v.optional(v.boolean()) },
  handler: async (ctx, { ses }): Promise<string> =>
    await mail.send(ctx, {
      from: sender(ses),
      to: ses ? "bounce@simulator.amazonses.com" : "bounced@resend.dev",
      subject: "convex-email probe: bounce",
      text: "Bounce probe.",
      tags: { probe: "bounce" },
    }),
});

export const complaintToSimulator = internalMutation({
  args: { ses: v.optional(v.boolean()) },
  handler: async (ctx, { ses }): Promise<string> =>
    await mail.send(ctx, {
      from: sender(ses),
      to: ses ? "complaint@simulator.amazonses.com" : "complained@resend.dev",
      subject: "convex-email probe: complaint",
      text: "Complaint probe.",
      tags: { probe: "complaint" },
    }),
});

/** Status, provider id, `rfcMessageId`, events and `truncated` for one message. */
export const checkStatus = internalQuery({
  args: { id: v.string() },
  handler: async (ctx, { id }) => await mail.get(ctx, id),
});

/** The last 10 inbound messages as `route` saw them. */
export const inboundSummary = internalQuery({
  args: {},
  handler: async (ctx) =>
    await ctx.db.query("probeInbox").order("desc").take(10),
});

/** Suppressions recorded for one address (the component lists by page). */
export const suppressionsFor = internalQuery({
  args: { address: v.string() },
  handler: async (ctx, { address }) => {
    const wanted = address.trim().toLowerCase();
    const { page, isDone } = await mail.suppressions.list(ctx, {
      paginationOpts: { numItems: 200, cursor: null },
    });
    return {
      matches: page.filter((s) => s.address.toLowerCase() === wanted),
      // False means the list has more than 200 rows and this scan is partial.
      scannedAll: isDone,
    };
  },
});

// `orphanCount` is deliberately absent: orphan delivery events are stored by
// the component (`events.orphan`), but no component query exposes them and the
// probes must not add component API. Check them in the Convex dashboard's
// component data view (table `events`, `orphan = true`).

export const forwardInbound = internalMutation({
  args: {
    inbound: v.string(),
    to: v.string(),
    ses: v.optional(v.boolean()),
  },
  handler: async (ctx, { inbound, to, ses }): Promise<string> =>
    await mail.forward(ctx, {
      inbound,
      from: sender(ses),
      to,
      note: { text: "convex-email probe: a forward of a received message." },
      tags: { probe: "forward" },
    }),
});
