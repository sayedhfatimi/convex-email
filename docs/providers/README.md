# Capabilities

This page compares what the two providers support.

|                                | Resend                                                         | Amazon SES                                                                                       |
| ------------------------------ | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Inbound                        | yes (Receiving API)                                            | yes (receipt rule to S3 + SNS)                                                                   |
| Spam and virus results         | no                                                             | yes, when the receipt rule scans mail                                                            |
| Forward a received message     | yes (inline, attachments shared)                               | yes (inline, attachments shared)                                                                 |
| Provider-side tenants          | no (tenant kept by the component only)                         | yes (`TenantName`)                                                                               |
| Provider-side list management  | no                                                             | available in SES; unused, because the component sends its own `List-Unsubscribe` headers on both |
| Max message / attachment (raw) | 10 MiB / 10 MiB                                                | 10 MiB / 10 MiB                                                                                  |
| Refused attachment types       | 89 extensions ([Resend's list][resend-types])                  | 90 extensions ([AWS's list][ses-types]): Resend's and `.ade`                                     |
| Idempotency on send            | yes (`Idempotency-Key`)                                        | no                                                                                               |
| Custom headers per message     | 50 (the component's limit)                                     | 15 (SESv2); more is a permanent error                                                            |
| Events                         | sent, delivered, delivery_delayed, bounced, complained, failed | sent, delivered, delivery_delayed, bounced, complained, rejected, failed                         |
| Event `recipients`             | only on a message with one recipient                           | the bounced, complained, delivered or delayed addresses; every recipient for the others          |
| Webhook verification           | Svix signature, 5 min tolerance                                | SNS signature + trusted topics                                                                   |

One deployment can use both: one provider can send while the other receives ([Send on one provider, receive on another](split-sending-and-receiving.md)), and you can move sending from one to the other ([Moving from Resend to SES](resend-to-ses.md)).

A `send` that is over the size limit of the provider in `sendVia` throws at the call. A tenant on Resend is not an error: it is honoured by the component (records, suppression, unsubscribes, credentials) and never sent to Resend, so provider-side isolation of tenants needs SES.

A [forward](../reference/sending.md#forward) leaves off a file whose type the provider in `sendVia` refuses and lists it in the body, so the forward is still sent; `send` does not check types.

Resend gives the headers of received mail as JSON, with one value for each name as far as we have seen: no real answer of its API with several `References` or `In-Reply-To` headers has been captured. When it gives a list of values for one, each is read.

[resend-types]: https://resend.com/docs/knowledge-base/what-attachment-types-are-not-supported
[ses-types]: https://docs.aws.amazon.com/ses/latest/dg/attachments.html#mime-types
