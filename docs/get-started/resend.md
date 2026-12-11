# Resend set-up

This page sets up Resend as a provider.

1. Add and verify your sending domain in Resend (the DNS records it shows), and create an API key.
2. Add a webhook pointing at `https://<deployment>.convex.site/email/webhook/resend` (or the per-tenant route). Subscribe to the email events (`email.sent`, `email.delivered`, `email.delivery_delayed`, `email.bounced`, `email.complained`, `email.failed`) and, for inbound, `email.received`. Resend signs with Svix: its signing secret (`whsec_...`) is the `webhookSecret` you return from `credentials`.
3. Mount one account-level Resend route (no `tenantPathPrefix`) per Resend account and leave the default `tenant` unset if the account is shared by tenants: Resend sends every event to every endpoint, so per-tenant routes would store each inbound mail once per route. Inbound replies take their tenant from the message they answer (see [Tenants](../tenants.md)).
4. For inbound, enable receiving on a domain (its MX record) and set `resend: { ownDomains: ["example.com"] }` (entries are trimmed, lower-cased and lose a leading `@`). Resend delivers every domain on the account to every webhook, so the adapter keeps only mail with a recipient whose domain exactly matches one of `ownDomains` (subdomains are not matched; list them). The `Email` constructor throws if `"resend"` is a provider, `onInbound` is set and `ownDomains` is missing or empty, because every Resend inbound message would otherwise be ignored. The constructor can't check when `"resend"` is not in `providers` (for example after moving sending to SES) or `onInbound` is unset: then, with no `ownDomains`, the route still applies delivery events (while your callback returns its `webhookSecret`) but drops every inbound message and logs an error naming the fix. Mail for a recipient outside a configured `ownDomains` is dropped without a log: on a shared Resend account that is another product's mail.
5. Return `{ provider: "resend", apiKey, webhookSecret }` from your callback.

Resend dedupes sends through the `Idempotency-Key` header, which the component sets to the message id. Tags starting `cx_` are never sent to Resend.
