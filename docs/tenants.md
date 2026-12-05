# Tenants

This page covers tenants: how one deployment can serve several customers.

`tenant` is optional everywhere. The component keeps suppressions, unsubscribes, Message-ID lookups and threads inside a tenant, and passes the tenant to your [`credentials`](reference/hooks.md#credentials) callback.

- A single-tenant app never passes one.
- An app with one tenant per deployment sets [`tenant`](reference/email-client.md#tenant) in the `Email` options: it is the default for every call that does not pass its own.
- A multi-tenant app passes `tenant` on each call ([`send`](reference/sending.md#send), [`storeAttachment`](reference/sending.md#storeattachment), [`suppressions.*`](reference/suppressions-and-unsubscribes.md#suppressions), [`unsubscribes.*`](reference/suppressions-and-unsubscribes.md#unsubscribes), [`listUnhandled`](reference/inbound.md#listunhandled), [`receiveRaw`](reference/inbound.md#receiveraw)).
- On SES the tenant is also sent as the SES `TenantName`. On Resend it is kept by the component only and never sent to the provider.

Webhooks are verified with the tenant's own credentials, so the tenant has to come from the URL, not the payload. Mount the route with a `tenantPathPrefix` (an option of [`webhookHandler`](reference/http-handlers.md#webhookhandler); the route's own `pathPrefix`); exactly one path segment after it is the tenant, matching `[A-Za-z0-9._~-]{1,128}`, and anything else is a 400. Events and inbound mail are scoped to the tenant whose credentials verified the webhook.

On a shared provider account mounted with one account-level route (no route tenant and no default `tenant`; the right set-up for Resend), inbound mail arrives with no tenant. When it answers one of your messages and its `From` is one of that message's recipients, it takes that message's tenant and the [`onInbound`](reference/hooks.md#oninbound) message carries `tenantAdopted: true`. A stranger quoting the same Message-ID gets neither the tenant nor a `parent`. A provider's redelivery of the same notification is recognised before anything is fetched, so it stores nothing twice and uses no fetch. Known limit: mail adopted before 0.1.6 is not marked as adopted, so its redelivery is fetched once more and, if it has no Message-ID, stored twice (rare: Resend inbound always carries one).

Two consequences to plan for:

- An app that sets a default tenant but also sends for other tenants through one shared provider account needs per-tenant routes on SES (one SNS subscription per tenant route): the plain route belongs to the default tenant, so events for other tenants' messages arriving there are stored as unmatched (orphan) events. On a shared Resend account per-tenant routes do not work (Resend sends every event to every endpoint): leave the default tenant unset and mount one account-level route.
- Messages stored without a tenant become unmatched once a default tenant is configured: events no longer find them. Pick the default before you send.
