# Documentation

These are the pages of the convex-email documentation. They are plain markdown, so they read the same here as on [convex-email.dev](https://convex-email.dev/).

## Get started

- [Get started](get-started/README.md): install the component and mount it.
- [What your app writes](what-your-app-writes.md): the `Email` client and the `credentials` callback.
- [Resend set-up](get-started/resend.md): domain, webhook and credentials for Resend.
- [Amazon SES set-up](get-started/ses.md): identity, configuration sets, SNS and IAM for SES.
- [Test mode](get-started/test-mode.md): why nothing is really sent until you allow it.

## Use the component

- [Build a mailbox](mailbox.md): receive mail into your own tables and show it to the right people.
- [Sending](sending.md): `mail.send`, attachments and statuses.
- [Inbound mail](inbound.md): parsing, threading, verdicts, purge and forward.
- [Delivery events](delivery-events.md): events, suppression and unsubscribe.
- [Tenants](tenants.md): one deployment serving several customers.
- [Housekeeping](housekeeping.md): `cleanup` and `purge`.

## Guides

- [Guides](guides/README.md): a support desk, reply-by-email, a team inbox per tenant, forwarding to a person, a newsletter, and a delivery audit trail.

## Providers and trust

- [Capabilities](providers/README.md): what Resend and SES each support.
- [Moving from Resend to SES](providers/resend-to-ses.md): switch providers, and back.
- [Credentials and the security model](security.md): how secrets reach the component.
- [Verified live, and what is not yet](verified-live.md): what was checked against the real services.
