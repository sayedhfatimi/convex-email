# Moving from Resend to SES

This page moves a running app from Resend to SES, and back.

One component instance can hold both providers, so moving keeps every suppression, unsubscribe, thread and live unsubscribe link, and can be rolled back.

1. Keep `providers: ["resend", "ses"]`, set up SES ([Amazon SES set-up](../get-started/ses.md)), and keep both webhook routes mounted (Resend still reports events for mail it already sent, and inbound keeps arriving there until the MX record moves).
2. Make your `credentials` callback return SES credentials for `provider: "ses"`.
3. Flip `sendVia`:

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

Every message records the provider that sent or received it, and an old message's events are still matched to it. Flip `sendVia` back to roll back. A configuration where `sendVia` is not in `providers` throws on construction.

You can stop here for good: sending on SES while Resend keeps receiving is a supported set-up, not only a step of the move. See [Send on one provider, receive on another](split-sending-and-receiving.md).
