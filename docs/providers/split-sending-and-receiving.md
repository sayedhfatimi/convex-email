# Send on one provider, receive on another

This page sets up one deployment that sends through one provider while the other receives, for example sending on Amazon SES while inbound mail keeps arriving through Resend.

Receiving does not depend on [`sendVia`](../reference/email-client.md#sendvia). `sendVia` only picks the provider new mail goes out on. Mail and events arrive through each provider's webhook route that you mount, whatever `sendVia` says. So you can send on one provider and receive on the other for as long as you like, not only while [moving from one to the other](resend-to-ses.md). Both directions work the same way; this page uses sending on SES and receiving on Resend as its example.

## Declare both providers

List both in `providers`, point `sendVia` at the one that sends, and set `resend.ownDomains`: with `"resend"` in `providers` and `onInbound` set, the constructor requires it, even in the reverse split where Resend only sends. With SES sending:

```ts
/** The same options as the main example, with SES as the sending provider. */
export const mailOnSes = new Email(components.email, {
  providers: ["resend", "ses"],
  sendVia: "ses",
  credentials: internal.email.credentials,
  onInbound: internal.email.route,
  testMode: process.env.EMAIL_LIVE !== "true",
  testAllowlist: ["me@example.com"],
  resend: { ownDomains: ["example.com"] },
});
```

- `sendVia` must be one of `providers`, or the constructor throws.
- With `"resend"` in `providers` and `onInbound` set, the constructor throws unless `resend.ownDomains` names at least one domain: without it every Resend inbound message would be ignored.
- Leaving `"resend"` out of `providers` doesn't turn its route off: while the route stays mounted and your `credentials` callback still returns Resend's `webhookSecret`, Resend events for mail it sent earlier still apply. But the constructor then doesn't check `ownDomains`, and with none set every Resend inbound message is dropped, with a logged error naming the fix. To keep receiving on Resend, keep `"resend"` in `providers`.
- Mount a webhook route for each provider, as in [What your app writes](../what-your-app-writes.md): `mail.webhookHandler("resend")` and `mail.webhookHandler("ses")`.

## What each webhook does

Each route verifies its requests with its own provider's credentials, then stores what the payload carries: delivery events, inbound notifications or both.

- **The Resend route** receives the inbound mail. Point your Resend webhook at it and subscribe to `email.received`, and keep the MX record of your receiving domain on Resend. Only mail for a recipient at one of your `ownDomains` is accepted. The component then fetches each message from Resend's Receiving API, cleans and stores it, and calls your `onInbound` mutation. Keep the email events (`email.sent`, `email.delivered`, `email.bounced` and the rest) subscribed too while any message sent through Resend can still report one: see [Old sends on the other provider](#old-sends-on-the-other-provider).
- **The SES route** receives the delivery events for what you send. Your SES configuration sets publish to an SNS topic subscribed to this route ([Amazon SES set-up](../get-started/ses.md), steps 2 and 3). It needs no receipt rule and no S3 bucket, since no mail is received on SES.

The [Resend set-up](../get-started/resend.md) and [Amazon SES set-up](../get-started/ses.md) pages cover each provider in full; for this split you need the receiving half of the first and the sending half of the second.

## Credentials for each role

Your [`credentials`](../reference/hooks.md#credentials) callback is asked with `{ provider, tenant, purpose }`, so it knows which provider and which job each request is for. Whatever it returns must carry the `provider` it was asked for, or the request fails. Besides that, each purpose reads only some fields:

| Purpose           | Resend reads    | SES reads                                                                       |
| ----------------- | --------------- | ------------------------------------------------------------------------------- |
| `"send"`          | `apiKey`        | `region`, `accessKeyId`, `secretAccessKey`, `sessionToken`, `configurationSets` |
| `"fetchInbound"`  | `apiKey`        | `region`, `accessKeyId`, `secretAccessKey`, `sessionToken`, `inboundBuckets`    |
| `"verifyWebhook"` | `webhookSecret` | `trustedTopicArns`                                                              |

For the split in this page:

- **Resend, receiving only.** It needs `webhookSecret`, to verify the webhook, and `apiKey`, even though nothing is sent on Resend: the component keeps only the message's id, sender and recipients from the webhook, so it fetches the content and attachments from Resend's Receiving API with that key. The key must be one that can read received mail (in Resend's terms a full-access key; a sending-access key cannot).
- **SES, sending only.** It needs the AWS keys, region and `configurationSets` to send, and `trustedTopicArns` listing the topics your configuration sets publish events to. Leave `inboundBuckets` out: with none listed, the adapter refuses every inbound fetch. The IAM policy needs `ses:SendEmail` (plus what AWS requires for SES tenants, if you use them), not the `s3:GetObject` statement.
- **The unsubscribe secret** is asked with `provider: null`, so it belongs to neither provider and signed links keep working whichever one sends.

The callback may return the same object for every purpose of a provider; the component uses only what the purpose needs and keeps nothing.

## Old sends on the other provider

Every outbound message records the provider it was queued on, and keeps it. Changing `sendVia` never moves a message that is already stored:

- An event is matched to its message by the provider of the route it arrived on and that provider's message id and, when the request has a tenant, only among that tenant's messages. A bounce or complaint that Resend reports for mail it sent before you moved sending to SES arrives through the Resend route and still updates that message's status, suppresses the address it is for on a hard bounce or a complaint, and calls `onEvent`. An event that arrives before the send has recorded its provider id is kept and applied when the id is recorded.
- A message still waiting in the outbox when `sendVia` changes is delivered by the provider it was queued on, and so is a `failed` message you queue again with [`retrySend`](../reference/sending.md#retrysend). Keep returning `"send"` credentials for the old provider while such messages may remain.
- Suppressions (per tenant and address), unsubscribes (per tenant, address and category) and threads (per tenant and Message-ID) carry no provider. An address suppressed after a hard bounce or a complaint on one provider is suppressed on the other, and a reply received on Resend joins the thread of the message it answers, whichever provider sent that message.
- A [forward](../inbound.md#forward-a-message) of a message received on Resend goes out on `sendVia`, with the attachments already in storage, and that provider's size limits and refused file types apply: a file that would push the message past them, or of a type it refuses, is left off and listed in the body.

## Where the tenant fits

Each provider keeps its own tenant rules; [Tenants](../tenants.md) has them in full.

- Every webhook request has one tenant: the route's (`tenantPathPrefix`), else the [`tenant`](../reference/email-client.md#tenant) option, else none. The component asks your callback for that provider's credentials for that tenant (`tenant: null` when there is none). With a tenant, the events the request carries match only that tenant's messages and its mail is that tenant's; with none, events match any tenant's message and mail may take a tenant as described below. So a tenant with its own Resend account and its own SES account gets its Resend credentials for receiving and its SES credentials for sending.
- On Resend, a tenant with its own Resend account can have its own route (`tenantPathPrefix`). A Resend account shared by several tenants gets one account-level route and no default `tenant`, because Resend sends every event to every endpoint of the account. Mail arriving there with no tenant takes the tenant of the message it answers when its `From` is one of that message's recipients, whichever provider sent that message.
- On SES, the tenant of a message is sent as its `TenantName`. A tenant with its own SES account can have its own route (`tenantPathPrefix`), and the events that arrive there only touch that tenant's messages.
