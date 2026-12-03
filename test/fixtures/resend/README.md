Resend payloads used by the adapter tests.

Captured from the real service on 2026-12-03 (scrubbed of personal data, same shape and values otherwise):

- `email-sent.json`, `email-delivered.json`, `email-complained.json`, `email-bounced.json`, `email-received.json`: webhook bodies as Resend POSTed them.
- `receiving-email.json`: `GET /emails/receiving/{id}`.
- `receiving-attachment.json`: `GET /emails/receiving/{id}/attachments/{attId}`.

Still documented shapes, not observed (no real payload yet):

- `email-delivery_delayed.json`
- `email-failed.json`
