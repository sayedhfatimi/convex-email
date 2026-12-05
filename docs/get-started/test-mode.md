# Test mode

This page explains test mode, which is on by default and limits real sends to an allowlist.

`testMode` defaults to `true`. In test mode, a message is only sent when every remaining recipient (to, cc and bcc) is in `testAllowlist`; otherwise it is stored with status `test` and nothing leaves. Set `testMode: false` (the example uses `EMAIL_LIVE=true`) when you are ready for real recipients. Suppressed and unsubscribed recipients are dropped before the test-mode check. `retrySend` applies test mode too, using the stored config.
