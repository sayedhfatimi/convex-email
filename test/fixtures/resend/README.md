Resend payloads used by the adapter tests.

Captured from the real service on 2026-12-03 (scrubbed of personal data, same shape and values otherwise):

- `email-sent.json`, `email-delivered.json`, `email-complained.json`, `email-bounced.json`, `email-received.json`: webhook bodies as Resend POSTed them.
- `receiving-email.json`: `GET /emails/receiving/{id}`.
- `receiving-attachment.json`: `GET /emails/receiving/{id}/attachments/{attId}`.
- `receiving-email-bcc.json`: `GET /emails/receiving/{id}` for mail that names our address only in Bcc, in the shape a live test showed on 2026-12-09 (built from `receiving-email.json`, addresses and bodies replaced): the top-level `to` and `received_for` hold the delivery recipient, the Bcc address, while `headers.to` and `headers.cc` hold the visible To and Cc.
- `receiving-email-bcc-no-to.json`: the same as `receiving-email-bcc.json` for mail sent with no `To` or `Cc` header at all (Bcc only), built from it with those two headers removed. Not captured live.

Still documented shapes, not observed (no real payload yet):

- `email-delivery_delayed.json`
- `email-failed.json`
