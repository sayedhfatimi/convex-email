# Verified live, and what is not yet

This page lists what was checked against the real services, and what was not.

Checked against the real services on 2026-12-03, on Resend and on SES in eu-north-1 (in the sandbox):

- **Resend** replaces the component's `Message-ID` with its own. The component records the real one from the events, and replies thread.
- **SES** delivers the header `<MessageId@eu-north-1.amazonses.com>`, which the component records, and replies thread.
- **Resend's Receiving API and its `email.received` webhook** match the adapter. The test fixtures are captured real payloads, with personal data replaced.
- **Bounces and complaints** (both providers' simulators) suppress the address, and a late `delivered` event does not undo a complaint.
- **Inbound on SES** works end to end (MX, receipt rule, S3, SNS, the component), with SES's own SPF/DKIM/DMARC verdicts.
- **Switching providers** (`sendVia` from SES back to Resend) keeps suppressions.

Not yet verified live:

- The us-east-1 SES header host (`email.amazonses.com`), which is covered by tests only.
- A send for a tenant on SES (SES `TenantName`).
- A late Resend event arriving after switching to SES.
- How large a message the default runtime can send and receive. The 10 MiB cap is deliberately conservative until then.
