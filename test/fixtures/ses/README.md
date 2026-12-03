TEST-ONLY material. Nothing here comes from AWS or from a live account.

- `TEST-ONLY-sns-signing-key.pem` / `TEST-ONLY-sns-signing-cert.pem`: a throwaway RSA key and self-signed certificate (generated with openssl, `CN=sns.test.invalid`) that stand in for the SNS signing certificate so the tests can sign their own SNS messages. The private key protects nothing.
- `*.json`: SES event publishing and receipt notification bodies shaped after AWS's documented examples, not captured traffic. Task 14 replaces them with payloads captured from the real service.
- `mail.commonHeaders.messageId` in SES event notifications was observed on 2026-12-03 (eu-north-1) to be SES's bare internal id (no `@`, no angle brackets), equal to `mail.messageId`, not the RFC Message-ID header (`<id@region.amazonses.com>`). The event fixtures mirror that.
