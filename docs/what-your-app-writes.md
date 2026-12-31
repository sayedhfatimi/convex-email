# What your app writes

This page shows the two files your app writes to use the component: the [`Email`](reference/email-client.md#email) client and the [`credentials`](reference/hooks.md#credentials) callback, with the pieces around them.

The example app in [`example/convex`](../example/convex) is the working version of the next two files (shown here slightly condensed), and every other sample in these docs is copied from [`example/convex/readmeExamples.ts`](../example/convex/readmeExamples.ts). Both are type-checked against the real API by `bun run check`.

<!-- sample: condensed -->
```ts
// convex/email.ts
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
} from "@sayedhfatimi/convex-email";
import { components, internal } from "./_generated/api";
import { internalAction, internalMutation } from "./_generated/server";

export const mail = new Email(components.email, {
  providers: ["resend", "ses"], // every provider this deployment talks to
  sendVia: "resend", // the provider that sends; receiving doesn't depend on it
  credentials: internal.email.credentials,
  onInbound: internal.email.route, // optional
  onEvent: internal.email.onEvent, // optional
  onUnsubscribe: internal.email.onUnsubscribe, // optional
  // Mail only really leaves for the allowlist until EMAIL_LIVE=true.
  testMode: process.env.EMAIL_LIVE !== "true",
  testAllowlist: ["me@example.com"],
  resend: { ownDomains: ["example.com"] }, // Resend inbound only: see Resend set-up
  unsubscribe: { url: `${process.env.CONVEX_SITE_URL}/email/unsubscribe` },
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
    // Asked with `provider: null`: the secret belongs to no provider, so
    // unsubscribe links keep working whichever provider sends.
    if (args.purpose === "unsubscribe") {
      return { unsubscribeSecret: process.env.EMAIL_UNSUBSCRIBE_SECRET! };
    }
    if (args.provider === "resend") {
      return {
        provider: "resend",
        apiKey: process.env.RESEND_API_KEY!,
        webhookSecret: process.env.RESEND_WEBHOOK_SECRET!,
      };
    }
    if (args.provider === "ses") {
      return {
        provider: "ses",
        region: process.env.AWS_REGION!,
        accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
        configurationSets: {
          transactional: process.env.SES_CONFIGURATION_SET!,
        },
        trustedTopicArns: process.env.SES_TOPIC_ARNS!.split(","),
        inboundBuckets: process.env.SES_INBOUND_BUCKETS!.split(","),
      };
    }
    throw new Error("unknown provider");
  },
});

export const route = internalMutation({
  args: vInboundForApp,
  handler: async (_ctx, message) => ({
    handled: message.verdicts.dmarc === "pass" && !message.malformedHeaders,
  }),
});

export const onEvent = internalMutation({
  args: vEventForApp,
  handler: async () => null,
});
```

The `!` assertions keep the snippet short; the example app checks each variable and fails with its name when one is missing.

Create **one `Email` instance per component mount** and use it everywhere. Each call stores the options it was made with (provider list, handles, test mode, adapter options) in a single config row that background work reads; two instances with different options would overwrite each other, last writer wins. A message's unsubscribe settings are the exception: they are captured when it is sent.

Routes are mounted by your app, not by the component:

<!-- sample: condensed -->
```ts
// convex/http.ts
import { httpRouter } from "convex/server";
import { mail } from "./email";

const http = httpRouter();

// Each configured provider keeps its own route, whichever one sendVia names.
// On Resend mount ONE account-level route: Resend sends every event to every
// endpoint, so per-tenant Resend routes would store each inbound mail once per
// route.
http.route({
  path: "/email/webhook/resend",
  method: "POST",
  handler: mail.webhookHandler("resend"),
});
http.route({
  path: "/email/webhook/ses",
  method: "POST",
  handler: mail.webhookHandler("ses"),
});
// Tenants with their own provider accounts mount a tenant path segment.
http.route({
  pathPrefix: "/email/webhook/ses/",
  method: "POST",
  handler: mail.webhookHandler("ses", {
    tenantPathPrefix: "/email/webhook/ses/",
  }),
});

// The page your app serves at this URL receives `t` and POSTs it back (see
// Unsubscribe). Without `redirectTo` the built-in confirm page is shown.
http.route({
  path: "/email/unsubscribe",
  method: "GET",
  handler: mail.unsubscribeHandler({
    redirectTo: "https://app.example.com/unsubscribed",
  }),
});
http.route({
  path: "/email/unsubscribe",
  method: "POST",
  handler: mail.unsubscribeHandler(),
});

export default http;
```

The webhook URLs are on your deployment's HTTP actions domain (`https://<deployment>.convex.site/email/webhook/resend`).

To filter or route requests yourself (for example when the provider account is shared with other apps), call [`mail.handleWebhook(ctx, request, provider)`](reference/http-handlers.md#handlewebhook) from your own `httpAction`; pass `{ tenant }` as the fourth argument to scope the event to a tenant. `tenant` also selects which webhook secret verifies the request, so it must come from your app (for example from the route), never from the request body or headers. Read the body for your own check with `request.clone()`, because a body can be read only once.

```ts
/**
 * Mount it with `http.route({ path: "/email/webhook/resend", method: "POST", handler: filteredResendWebhook })`.
 * The body is not verified yet, so use it only to drop requests, never to trust one.
 */
export const filteredResendWebhook = httpAction(async (ctx, request) => {
  // Read the body for your own check from a clone: a body can be read once.
  // A body that is not JSON, or is `null`, is dropped rather than a 500.
  const event: unknown = await request
    .clone()
    .json()
    .catch(() => null);
  const data = (event as { data?: Record<string, unknown> } | null)?.data;
  // Your sending domains and your `ownDomains` (receiving domains).
  const myDomains = ["example.com"];
  const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : [x]);
  // `Name <a@b>` or `a@b`; the domain must match exactly (not `evil-example.com`).
  const atMyDomain = (a: unknown) => {
    if (typeof a !== "string") return false;
    const addr = (/<([^<>]*)>\s*$/.exec(a)?.[1] ?? a).trim().toLowerCase();
    return myDomains.some((d) => addr.endsWith(`@${d}`));
  };
  // Sent, delivered, bounced and complained events name you in `from`; inbound
  // mail names you in `to`, `cc`, `bcc` or `received_for` (the adapter
  // accepts all four).
  const fields = [
    data?.from,
    data?.to,
    data?.cc,
    data?.bcc,
    data?.received_for,
  ];
  const mine = fields.flatMap(list).some(atMyDomain);
  if (!mine) return new Response("ignored", { status: 200 });
  return await mail.handleWebhook(ctx, request, "resend");
});
```
