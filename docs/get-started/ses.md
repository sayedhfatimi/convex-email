# Amazon SES set-up

This page sets up Amazon SES as a provider.

1. **Identity.** Verify the domain (or address) you send from in SES, in the region you will use, and move the account out of the sandbox. While the account is still in the sandbox, SES only delivers to verified identities, and it checks the sender's IAM permission against the **recipient's** identity as well. So add each verified recipient's identity ARN (for example `arn:aws:ses:<region>:<account>:identity/you@example.org`) to the `ses:SendEmail` resources in step 5, or every send to it fails with `AccessDeniedException`. SES's mailbox simulator addresses are exempt.
2. **Configuration sets, one per stream.** Create a configuration set for the transactional stream (and a second one for bulk if you want separate reputation and metrics). Add an event destination to each that publishes to an SNS topic, with the event types `Send`, `Delivery`, `DeliveryDelay`, `Bounce`, `Complaint`, `Reject` and `Rendering Failure`. Return them as `configurationSets: { transactional, bulk? }`; a bulk send uses the transactional set when no bulk one is given.
3. **SNS to the webhook.** Subscribe each topic over HTTPS to `https://<deployment>.convex.site/email/webhook/ses` (or the per-tenant route). The component confirms the subscription itself. It verifies every SNS message signature (the signing certificate is fetched only from an `sns.<region>.amazonaws.com` host) and refuses topics that are not listed: put every topic ARN, including the inbound one, in `trustedTopicArns`. A failed verification is a 401; a certificate that cannot be fetched (network error, timeout, non-2xx) is a 500, so SNS delivers the message again.
4. **Inbound (optional).** Verify the receiving domain's MX record, create an S3 bucket, and add a receipt rule with an S3 action that writes to the bucket and notifies an SNS topic (the notification must carry the bucket and object key, so set the topic on the S3 action). Subscribe the topic to the same webhook. List the bucket in `inboundBuckets`: the adapter will only read buckets named there, and with none listed it refuses all inbound fetches. Turn on spam and virus scanning in the rule (`ScanEnabled`) to get `spam` and `virus` in [`verdicts`](../inbound.md). SES receiving is only available in some regions.
5. **IAM.** The credentials you return need to send and, for inbound, to read the bucket. A starting policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "ses:SendEmail",
      "Resource": [
        "arn:aws:ses:eu-west-1:111122223333:identity/example.com",
        "arn:aws:ses:eu-west-1:111122223333:configuration-set/transactional",
        "arn:aws:ses:eu-west-1:111122223333:configuration-set/bulk"
      ],
      "Condition": {
        "StringLike": { "ses:FromAddress": "*@example.com" }
      }
    },
    {
      "Effect": "Allow",
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::example-inbound-mail/*"
    }
  ]
}
```

The `ses:FromAddress` condition stops the key from being used to send as any other address. Adjust regions, account id, names and the sender pattern; if you use SES tenants, also grant what AWS requires for them. Use a dedicated IAM user with just this policy.

Return `{ provider: "ses", region, accessKeyId, secretAccessKey, sessionToken?, configurationSets, trustedTopicArns, inboundBuckets }` from your callback.

SES chooses the `Message-ID` itself, so the component sends none. It records the id SES puts in the delivered header, `<MessageId@<region>.amazonses.com>` (`<MessageId@email.amazonses.com>` in us-east-1). SES's events carry only the bare `MessageId`, without `@`, which is never allowed to replace it. Replies quote the full form in `In-Reply-To`, so they thread. The tenant, when there is one, is sent as the SES `TenantName`.
