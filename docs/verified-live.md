# Verified live, and what is not yet

This page lists what was checked against the real services, and what was not.

Checked against the real services on 2026-12-03, on Resend and on SES in eu-north-1 (in the sandbox):

- **Resend** replaces the component's `Message-ID` with its own. The component records the real one from the events, and replies thread.
- **SES** delivers the header `<MessageId@eu-north-1.amazonses.com>`, which the component records, and replies thread.
- **Resend's Receiving API and its `email.received` webhook** match the adapter. The test fixtures are captured real payloads, with personal data replaced.
- **Bounces and complaints** (both providers' simulators) suppress the address, and a late `delivered` event does not undo a complaint.
- **Inbound on SES** works end to end (MX, receipt rule, S3, SNS, the component), with SES's own SPF/DKIM/DMARC verdicts.
- **Switching providers** (`sendVia` from SES back to Resend) keeps suppressions.

Checked on 2026-12-09, in production on SES in us-east-1 (out of the sandbox) and on Resend:

- **SES in us-east-1** delivers the header `<MessageId@email.amazonses.com>`, which the component records, and a reply to it threads.
- **A send with `html` and no `text`** goes out as `multipart/alternative` with a derived `text/plain` part (since 0.1.12).
- **Forwarding on Resend:** `mail.forward` of a received message arrives with its attachments and the original's From, Date, Subject, To and Cc above its body.
- **Bcc'd mail on Resend** is accepted, and `deliveredTo` names the Bcc'd address. Since 0.1.13, `to` and `cc` show the visible recipients from the message's headers.
- **Inline images on Resend:** an inline `cid:` image arrives as a `data:` URI (the Receiving API's default `html_format`, `data_uri`), which the HTML cleaner keeps.
- **Sending on SES while receiving on Resend** ([Send on one provider, receive on another](providers/split-sending-and-receiving.md)): a reply sent through SES, answered by mail received through Resend, was matched to the SES message by its `In-Reply-To` and joined its thread.

Checked on 2026-12-11, on SES in us-east-1:

- **Attachments on SES** (since 0.1.16): a forward sent through SES with a binary PDF and an inline `cid:` PNG arrived with both parts `base64` and byte-identical, and the image showed inline. SES puts the inline part in `multipart/mixed` rather than `multipart/related`; Proton showed it inline all the same.

Not yet verified live:

- A send for a tenant on SES (SES `TenantName`).
- A late Resend event arriving after switching to SES.
- Forwarding mail received on SES.
- Whether Resend's bounce and complaint events name only the affected address (`data.to`) on a message with several recipients, Cc and Bcc included. Until then, a Resend event gets `recipients` only on a message with one recipient.
- How large a message the default runtime can send and receive. The 10 MiB cap is deliberately conservative until then.
