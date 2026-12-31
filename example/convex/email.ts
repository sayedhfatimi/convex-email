import { v } from "convex/values";
import {
  type CredentialPurpose,
  Email,
  type ProviderName,
  type ResendCredentials,
  type SesCredentials,
  type UnsubscribeCredentials,
  vCredentialPurpose,
  vEventForApp,
  vInboundForApp,
  vProviderName,
} from "../../src/client/index.js";
import { components, internal } from "./_generated/api";
import {
  internalAction,
  internalMutation,
  internalQuery,
} from "./_generated/server";

/** Comma-separated list from the environment. */
const list = (name: string) =>
  (process.env[name] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");

/** A required environment variable; a missing one fails with its name. */
export const need = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

/** Tenants whose provider accounts this app knows; anything else is refused. */
const KNOWN_TENANTS = new Set(["t1", "acme"]);

export const mail = new Email(components.email, {
  providers: ["resend", "ses"],
  // The provider that sends; receiving doesn't depend on it. EMAIL_SEND_VIA moves sending (and back).
  sendVia: process.env.EMAIL_SEND_VIA === "ses" ? "ses" : "resend",
  credentials: internal.email.credentials,
  onInbound: internal.email.route,
  onEvent: internal.email.onEvent,
  // Mail only really leaves for the allowlist until EMAIL_LIVE=true.
  testMode: process.env.EMAIL_LIVE !== "true",
  testAllowlist: list("EMAIL_TEST_ALLOWLIST"),
  resend: { ownDomains: list("EMAIL_OWN_DOMAINS") },
  unsubscribe: { url: `${need("CONVEX_SITE_URL")}/email/unsubscribe` },
});

/**
 * The only place a secret is read. The component calls this for every send,
 * inbound fetch, webhook verification and unsubscribe, and keeps nothing.
 */
export const credentials = internalAction({
  args: {
    provider: v.union(vProviderName, v.null()),
    tenant: v.union(v.string(), v.null()),
    purpose: vCredentialPurpose,
  },
  handler: async (
    _ctx,
    args: {
      provider: ProviderName | null;
      tenant: string | null;
      purpose: CredentialPurpose;
    },
  ): Promise<ResendCredentials | SesCredentials | UnsubscribeCredentials> => {
    if (args.tenant !== null && !KNOWN_TENANTS.has(args.tenant)) {
      throw new Error("unknown tenant");
    }
    if (args.purpose === "unsubscribe") {
      return { unsubscribeSecret: need("EMAIL_UNSUBSCRIBE_SECRET") };
    }
    if (args.provider === "resend") {
      return {
        provider: "resend",
        apiKey: need("RESEND_API_KEY"),
        webhookSecret: need("RESEND_WEBHOOK_SECRET"),
      };
    }
    if (args.provider === "ses") {
      return {
        provider: "ses",
        region: need("AWS_REGION"),
        accessKeyId: need("AWS_ACCESS_KEY_ID"),
        secretAccessKey: need("AWS_SECRET_ACCESS_KEY"),
        configurationSets: { transactional: need("SES_CONFIGURATION_SET") },
        trustedTopicArns: list("SES_TOPIC_ARNS"),
        inboundBuckets: list("SES_INBOUND_BUCKETS"),
      };
    }
    throw new Error("unknown provider");
  },
});

/** Inbound mail lands here; answer `handled: false` to keep it for review. */
export const route = internalMutation({
  args: vInboundForApp,
  handler: async (
    ctx,
    message,
  ): Promise<{ handled: boolean; note?: string }> => {
    // Keep what the live probes need to see (read by `probes:inboundSummary`).
    await ctx.db.insert("probeInbox", {
      messageId: message.messageId,
      from: message.from,
      subject: message.subject,
      threadId: message.threadId,
      parent: message.parent,
      verdicts: message.verdicts,
      attachments: message.attachments,
      truncated: message.truncated,
      tenantAdopted: message.tenantAdopted,
      at: Date.now(),
    });
    return {
      handled: message.verdicts.dmarc === "pass" && !message.malformedHeaders,
    };
  },
});

export const onEvent = internalMutation({
  args: vEventForApp,
  handler: async (): Promise<null> => null,
});

/**
 * Internal, like `status`: `npx convex run` and the tests call them. A public
 * function that sends must check its caller and take no recipient from its
 * arguments (see the README's samples).
 */
export const sendHello = internalMutation({
  args: { to: v.string() },
  handler: async (ctx, { to }): Promise<string> =>
    await mail.send(ctx, {
      from: "Example <hello@example.com>",
      to,
      subject: "Hello",
      text: "Hello from the example app.",
      html: "<p>Hello from the example app.</p>",
    }),
});

export const status = internalQuery({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<string | null> =>
    await mail.status(ctx, id),
});

/** Schedule this from a cron: bodies older than 90 days go, rows and events stay. */
export const cleanup = internalMutation({
  args: {},
  handler: async (ctx): Promise<{ removed: number; more: boolean }> =>
    await mail.cleanup(ctx, { olderThanMs: 90 * 24 * 60 * 60 * 1000 }),
});
