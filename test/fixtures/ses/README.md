TEST-ONLY material. Nothing here comes from AWS or from a live account.

- `TEST-ONLY-sns-signing-key.pem` / `TEST-ONLY-sns-signing-cert.pem`: a throwaway RSA key and self-signed certificate (generated with openssl, `CN=sns.test.invalid`) that stand in for the SNS signing certificate so the tests can sign their own SNS messages. The private key protects nothing.
- `*.json`: SES event publishing and receipt notification bodies shaped after AWS's documented examples, not captured traffic. Task 14 replaces them with payloads captured from the real service.
