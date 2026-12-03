# Changelog

## 0.1.1 — 2026-12-03

- Docs: SES set-up explains the sandbox rule that the sender's IAM policy must also cover each verified recipient's identity (otherwise `AccessDeniedException`). The SES `Message-ID` paragraph describes the shipped behaviour: the send-time `<id@<region>.amazonses.com>` is kept, and SES's bare event id never replaces it. "Not yet verified live" is replaced by what the 2026-12-03 live tests confirmed and what is still open.

## 0.1.0 — 2026-12-03

First release.

- Security: `Authentication-Results` is parsed by clause (RFC 8601 shape); quoted property values and comments can no longer forge an SPF, DKIM or DMARC verdict.
- Provider-neutral Convex component with one client class, `Email`, and adapters for Resend and Amazon SES.
- `send` queues a message and returns its id at once; delivery runs on Workpool lanes (`transactional`, `bulk`) with retries. Message bodies and attachments live in component file storage.
- Credentials come only from the app's `credentials` callback, per use, and are never stored or logged.
- Test mode is on by default: only allowlisted recipients are really sent to.
- Delivery events from both providers (`sent`, `delivered`, `delivery_delayed`, `bounced`, `complained`, `failed`, `rejected`), stored per message, with an optional `onEvent` callback. Hard bounces and complaints add suppressions.
- Per-address suppression and per-category unsubscribe, with RFC 8058 one-click `List-Unsubscribe` headers and signed tokens.
- Inbound mail from Resend receiving and from SES (receipt rule to S3 + SNS), plus `receiveRaw` for a message the app already holds. HTML is cleaned, remote images are flagged, SPF/DKIM/DMARC verdicts are recorded, threads are resolved, and the app's `onInbound` decides whether each message is handled.
- Tenants: a default tenant or one per call, per-tenant webhook routes, tenant-scoped suppression, unsubscribes and credentials.
- Cutover between providers with `sendVia`, keeping one instance's suppressions, unsubscribes and threads.
- `cleanup` removes old bodies, attachments and kept raw MIME while keeping message rows and events.
- Resend inbound now records SPF/DKIM/DMARC from the Receiving API's `authentication` block as provider verdicts, so `trustedAuthServIds` is not needed for Resend.
- Resend inbound dates are read correctly: the JSON-quoted `Date` header is unquoted, and an unparseable one falls back to `created_at`.
- SES: delivery events no longer overwrite the stored Message-ID with SES's bare internal id (`commonHeaders.messageId` has no `@`), so replies to SES-sent mail thread. A stored Message-ID is never replaced by an id without `@`.
- Resend inbound keeps the sender's display name, taken from the `From` header when it names the same address.
- Resend inbound skips an oversized attachment before downloading it even when the API gives its size as a string.
- Inbound mail with HTML but no text part (common for automated senders) now gets `text` derived from the HTML (hidden content, title and images left out), flagged `textFromHtml: true` on the `onInbound` message and the `get` view, so `text` is present whenever the message had any body.
- Inbound HTML keeps inline raster `data:` images (png, jpeg, gif, webp, base64), as Resend may inline cid images that way; SVG and every other `data:` source stay blocked.
