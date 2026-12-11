# Capabilities

This page compares what the two providers support.

|                                | Resend                                                         | Amazon SES                                                                                       |
| ------------------------------ | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Inbound                        | yes (Receiving API)                                            | yes (receipt rule to S3 + SNS)                                                                   |
| Forward a received message     | yes (inline, attachments shared)                               | yes (inline, attachments shared)                                                                 |
| Provider-side tenants          | no (tenant kept by the component only)                         | yes (`TenantName`)                                                                               |
| Provider-side list management  | no                                                             | available in SES; unused, because the component sends its own `List-Unsubscribe` headers on both |
| Max message / attachment (raw) | 10 MiB / 10 MiB                                                | 10 MiB / 10 MiB                                                                                  |
| Idempotency on send            | yes (`Idempotency-Key`)                                        | no                                                                                               |
| Custom headers per message     | 50 (the component's limit)                                     | 15 (SESv2); more is a permanent error                                                            |
| Events                         | sent, delivered, delivery_delayed, bounced, complained, failed | sent, delivered, delivery_delayed, bounced, complained, rejected, failed                         |
| Webhook verification           | Svix signature, 5 min tolerance                                | SNS signature + trusted topics                                                                   |

One deployment can use both: one provider can send while the other receives ([Send on one provider, receive on another](split-sending-and-receiving.md)), and you can move sending from one to the other ([Moving from Resend to SES](resend-to-ses.md)).

A `send` that is over the size limit of the provider in `sendVia` throws at the call. A tenant on Resend is not an error: it is honoured by the component (records, suppression, unsubscribes, credentials) and never sent to Resend, so provider-side isolation of tenants needs SES.
