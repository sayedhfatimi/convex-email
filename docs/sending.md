# Sending

This page covers sending: [`mail.send`](reference/sending.md#send), its fields, attachments, statuses and retries.

Being signed in is not enough to send. Every public sample from here on checks its caller with `requireStaff` or `rowOfCaller` from [Build a mailbox](mailbox.md), with two exceptions: `setNewsletter` acts only on the caller's own address, from a verified identity email, and the webhook route `filteredResendWebhook` is checked by the provider's signature. None takes a recipient from its arguments: `sendTicketReply` answers the stored message's `From`, `replyInThread` its `From` (and its `Reply-To` too only on a DMARC pass), and a message to oneself goes to the caller's own address from your table. A function that sends to any other address, such as a newsletter to each subscriber, is `internal*`, for your own code to call once it has decided who gets what.

`mail.send(ctx, input)` works from a mutation or an action and returns the message id. It validates, writes the message row and the bodies, and queues delivery; it does not wait for the provider.

Pass `html`, `text` or both. With `html` alone, the component derives a plain-text part from the HTML when it delivers, so the mail goes out as `multipart/alternative` on both providers and the text is stored with the message. Pass your own `text` when you want to write it yourself; it is always sent as given. The limits are under [`send`](reference/sending.md#send) (Behaviour).

```ts
/** A reply to a stored message, with a tag the app can read back. */
export const sendTicketReply = mutation({
  args: { rowId: v.id("mailbox"), replyId: v.string() },
  handler: async (ctx, { rowId, replyId }): Promise<string> => {
    const row = await rowOfCaller(ctx, rowId);
    if (row.direction !== "inbound") throw new Error("not a received message");
    return await mail.send(ctx, {
      from: "Support <support@example.com>",
      to: row.from, // the stored message's sender, never an argument
      subject: "Re: your request",
      text: "Thanks, we are on it.",
      inReplyTo: row.messageId,
      tenant: row.tenant,
      tags: { ticket: row._id },
      // One key per reply: a key per ticket would swallow every later reply.
      idempotencyKey: `ticket-reply-${replyId}`,
    });
  },
});
```

The fields of the input and their types are listed under [`SendInput`](reference/types.md#sendinput); the rules for the ones that need them follow.

- `inReplyTo` is a component message id or an RFC `Message-ID`. The component sets `In-Reply-To` and `References` and puts the message in the parent's thread.
- `stream` is `"transactional"` (default) or `"bulk"`. Each has its own queue, so a newsletter cannot delay a sign-in email. A bulk send can use a second SES configuration set (`configurationSets.bulk`).
- `idempotencyKey` is per tenant: a second `send` with the same key returns the first message's id instead of sending again, until [`cleanup`](reference/housekeeping.md#cleanup) with `purge: true`, or [`purgeMessage`](reference/housekeeping.md#purgemessage), deletes the first message. The replay returns the first message whatever the second call's content: the content is not compared, so use a new key for a different message.
- `tags` come back on [`onEvent`](reference/hooks.md#onevent) and, for replies, on `parent.tags` in [`onInbound`](reference/hooks.md#oninbound). The key and value rules, the limit on the number of tags and the reserved `cx_` prefix are under [`tags`](reference/sending.md#send) in the reference.
- `headers` are extra headers. You cannot set structural or threading headers (`From`, `To`, `Cc`, `Bcc`, `Sender`, `Reply-To`, `Subject`, `Date`, `Return-Path`, `MIME-Version`, `Message-ID`, `In-Reply-To`, `References`, `List-Unsubscribe`, `List-Unsubscribe-Post`, anything `Content-*`), and each name may appear once (case-insensitive). At most 50 headers, each value up to 998 characters with no control characters. SESv2 accepts at most 15 custom headers: more than that is a permanent error from SES.
- At most 100 recipients across `to`, `cc` and `bcc`. Addresses are lower-cased and de-duplicated. An address may not contain `"` or `;` (a send that names one throws `is not a valid address`). Recipients are sent as bare addresses (display names are not kept) in 0.1.0; the `from` display name is kept (on SES a non-ASCII one is RFC 2047 encoded).
- When `unsubscribe` is configured, a message with a `category` must have exactly one recipient across `to`, `cc` and `bcc`: the unsubscribe link in it names that address.
- The raw size limit is 10 MiB on both adapters (bodies plus attachments). The providers allow about 30 MiB raw (40 MB after base64), but a send holds the whole message in memory in Convex's default runtime, so the component stays well below that; the live probes measure the real ceiling.

Sending from an action works the same way. An action has no `ctx.db`, so it checks its caller with the internal query `staffOfCaller`:

```ts
/** `send` works from an action too: here, to the caller's own address. */
export const sendFromAction = action({
  args: {},
  handler: async (ctx): Promise<string> => {
    const { staff: me, tenant }: Caller = await ctx.runQuery(
      internal.readmeExamples.staffOfCaller,
      {},
    );
    return await mail.send(ctx, {
      from: "Example <hello@example.com>",
      to: me.email,
      subject: "Sent from an action",
      text: "Hello.",
      tenant,
    });
  },
});
```

## Attachments

Store the file first, then pass its id. An attachment can be linked to one message only. The sample is internal because it takes the recipient as an argument: call it from your own code that knows whose invoice it is.

```ts
/**
 * Store a file, then attach it. An attachment links to one message only.
 * Internal: your billing code calls it, and knows whose invoice it is.
 */
export const sendWithAttachment = internalMutation({
  args: { to: v.string(), bytes: v.bytes() },
  handler: async (ctx, { to, bytes }): Promise<string> => {
    const invoice = await mail.storeAttachment(ctx, {
      bytes,
      filename: "invoice.pdf",
      contentType: "application/pdf",
    });
    return await mail.send(ctx, {
      from: "Billing <billing@example.com>",
      to,
      subject: "Your invoice",
      text: "Attached.",
      attachments: [invoice],
    });
  },
});
```

For a large file, have the browser upload to a one-time URL instead of passing bytes through a mutation:

```ts
/** For a large file: the browser uploads to this URL, then registers it. */
export const startUpload = mutation({
  args: {},
  handler: async (ctx): Promise<string> => {
    await requireStaff(ctx);
    return await mail.attachmentUploadUrl(ctx);
  },
});

export const finishUpload = mutation({
  args: {
    storageId: v.string(),
    filename: v.string(),
    contentType: v.string(),
  },
  handler: async (ctx, args): Promise<string> => {
    const { tenant } = await requireStaff(ctx);
    // Under the caller's tenant, so only that tenant's mail can attach it.
    return await mail.registerUpload(ctx, { ...args, tenant });
  },
});

// --- Reading: the app authorises, the component serves by bare id ---------
```

[`registerUpload`](reference/sending.md#registerupload) registers a file by its storage id, and the component cannot tell who uploaded it: register only ids your own upload flow handed back. `finishUpload` registers the file under the caller's tenant, so only that tenant's mail can attach it. [`storeAttachment`](reference/sending.md#storeattachment) and `registerUpload` also take `contentId` and `disposition: "inline"` for images referenced from the HTML (`cid:`). Files that are stored but never attached are removed by `cleanup`.

## Statuses

A message's `status` is one of `queued`, `test`, `suppressed`, `sending`, `sent`, `delivery_delayed`, `delivered`, `bounced`, `complained`, `failed`, `rejected` (and `received` for inbound mail). It only moves forward, so events that arrive out of order cannot undo a later state. [`mail.status(ctx, id)`](reference/sending.md#status) returns it; [`mail.get(ctx, id)`](reference/sending.md#get) returns the message with its attachments, events and URLs that serve the stored bodies while they are stored (`null` once `cleanup` has removed them).

Delivery to the provider is retried when the failure is transient (8 attempts, backing off from 5 s and doubling: about ten minutes in all), and recorded as `failed` with an error text when it is not or when the attempts run out. A provider 5xx counts as a possible acceptance: the message is marked `deliveryAmbiguous` (and is still retried). Resend's daily or monthly quota error fails at once, without retries. The error text never contains a credential and is cut to 1000 characters. The transactional queue runs 4 sends at a time, the bulk queue 2.

[`mail.retrySend(ctx, messageId)`](reference/sending.md#retrysend) queues a `failed` message again (status back to `queued`, error cleared, on its own stream's queue). It re-runs the suppression and unsubscribe checks first, so a recipient who bounced, complained or unsubscribed since is dropped into `suppressedRecipients`; if no `To` recipient is left the message becomes `suppressed` and is not queued. Test mode is applied again from the config stored by the last send or webhook, not the app's current options, so a deploy that turns test mode on reaches retries only once a send or webhook has stored it. It returns the resulting status (`queued`, `suppressed`, or `test` when test mode is on and a recipient is not in [`testAllowlist`](reference/email-client.md#testallowlist), in which case nothing is sent). A retry that queues clears `deliveryAmbiguous`. It throws for any other status, and for a failure the provider reported after accepting the message (send that one anew). When an attempt ended without an answer from the provider (a network error, a timeout or a provider 5xx), the message is marked `deliveryAmbiguous` (readable from `get`): the provider may already have delivered it. `retrySend` then refuses unless you pass `{ force: true }`. Resend drops a resend of the same message within its idempotency window (the key is the component message id); SES has no idempotency key, so a forced retry on SES can deliver twice. It throws for a message whose body or files `cleanup` has removed, with or without `force`.

```ts
/**
 * Queue a failed message again; `force` only after checking it never arrived.
 * Internal: call it from your own authorised admin function.
 */
export const retryFailedSend = internalMutation({
  args: { id: v.string(), force: v.optional(v.boolean()) },
  handler: async (ctx, { id, force }): Promise<void> => {
    await mail.retrySend(ctx, id, { force });
  },
});
```

Delivery is at-least-once in one narrow window: if the process dies between the provider accepting a message and the component recording it, the retry sends again. Resend drops the duplicate through the `Idempotency-Key` header (the component message id); SES has no idempotency key, so on SES that window can produce a duplicate. If the job cannot record the provider's acceptance, Workpool's completion step records it. A result with no recordable provider id ends the message `failed` and `deliveryAmbiguous` (error text: "the provider may have accepted this message, but its result could not be recorded"). Should the completion step itself fail (a deterministic bug failing both inline and on Workpool's retry), a watchdog scheduled with each send catches it: a message whose delivery job has ended but which is still `queued` or `sending` is marked `failed` and `deliveryAmbiguous` once the job has ended (the watchdog first looks an hour after the message was queued, then hourly, and confirms five minutes later) (error text: "delivery ended without a recorded outcome; the provider may have accepted this message"), so `retrySend` with `{ force: true }` can send it again. A message still waiting in its queue or between retries is never touched, however long it waits.
