# Sending

Queue outbound mail, read it back, retry a failed one, forward a received message and manage attachments. Every method here is on `Email`; construct it as described in [Email client](email-client.md#email). Types are in [Types](types.md).

A message is stored when you call `send` or `forward`, and the call returns its id at once. Delivery happens in the background on one of two lanes, chosen by `stream`: `"transactional"` (up to 4 deliveries at a time) and `"bulk"` (up to 2). A delivery that fails with a retryable error is attempted up to 8 times in all, about 5 seconds after the first attempt, with the wait doubling after each and a random jitter applied by [`@convex-dev/workpool`](https://www.npmjs.com/package/@convex-dev/workpool). A message that cannot be delivered ends with the status `failed` and a stored `error`; this is a status, not an error thrown to your code. Later statuses (`sent`, `delivered`, `bounced` and the rest) come from the provider; see [`MessageStatus`](types.md#messagestatus).

## `send`

```ts
send(ctx: MutationCtx | ActionCtx, msg: SendInput): Promise<MessageId>;
```

Queue one message. It works from a mutation or an action, and returns as soon as the message row is stored; the provider is called later.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `msg` ([`SendInput`](types.md#sendinput)), required. Its fields:
  - `from` (`string`), required. One address, bare or as `Name <address>`. Stored as given, trimmed. The domain of this address is the domain of the generated `Message-ID`, unless [`messageIdDomain`](email-client.md#messageiddomain) is set.
  - `to` (`string | string[]`), required. Recipients. A string may hold several addresses separated by commas. Display names are dropped, addresses are lower-cased and a repeat within one list is dropped.
  - `cc` (`string | string[]`), optional. Same rules as `to`.
  - `bcc` (`string | string[]`), optional. Same rules as `to`.
  - `replyTo` (`string | string[]`), optional. Same rules as `to`. No default.
  - `subject` (`string`), required. At most 998 characters, no control characters.
  - `html` (`string`), optional. The HTML body.
  - `text` (`string`), optional. The plain-text body. At least one of `html` and `text` is required. With `html` and no `text`, the component derives the text from the HTML when it delivers; see Behaviour.
  - `attachments` ([`AttachmentId[]`](types.md#attachmentid)), optional. Ids from [`storeAttachment`](#storeattachment) or [`registerUpload`](#registerupload) in the same tenant as the message. An attachment links to one message only.
  - `inReplyTo` (`string`), optional. Either the id of a message the component stores or an RFC `Message-ID` such as `<id@example.com>`. See Behaviour.
  - `category` (`string`), optional. An unsubscribe category. Recipients who unsubscribed from it are dropped. See Behaviour.
  - `tenant` (`string`), optional. Defaults to the [`tenant`](email-client.md#tenant) option; with neither, the message has no tenant.
  - `stream` ([`Stream`](types.md#stream)), optional. Defaults to `"transactional"`.
  - `tags` (`Record<string, string>`), optional. Defaults to none. At most 50. A key starts with a letter and has up to 64 letters, digits, `_` or `-`; a value has 1 to 256 letters, digits, `_` or `-`. A key starting `cx_` is reserved. Tags are stored and returned by [`get`](#get), and the component reads them back to you with the delivery events.
  - `headers` (`{ name: string; value: string }[]`), optional. Extra headers; at most 50. See Behaviour.
  - `idempotencyKey` (`string`), optional. A key that makes the call safe to repeat. See Behaviour.

**Returns:** `Promise<MessageId>`, the id of the stored message ([`MessageId`](types.md#messageid)). The id comes back even when the message will not be sent: its status is then `test` or `suppressed`. Read it with [`status`](#status) or [`get`](#get).

**Errors:** the call throws an `Error` for each of these, before anything is stored.

- `is not among the configured providers`: the `sendVia` option is not in `providers`. The message reads `sendVia "<sendVia>" is not among the configured providers`.
- `a message needs html or text`: neither `html` nor `text` is set.
- `subject is over the`: the subject is longer than 998 characters. The message reads `subject is over the 998 character limit`.
- `must not contain control characters`: `subject`, `from` or the value of a header contains a control character (a tab is allowed in a header value only). The message names the field first, for example `subject must not contain control characters`.
- `more than`: a count is over its limit. The message reads `more than 50 tags`, `more than 50 headers` or `more than 100 recipients` (To, Cc and Bcc together, after repeats within a list are dropped).
- `uses the reserved "cx_" prefix`: a tag key starts with `cx_`. The message reads `tag key "<key>" uses the reserved "cx_" prefix`.
- `" must match`: a tag key does not fit the key rule. The message reads `tag key "<key>" must match <pattern>`.
- `value must match`: a tag value does not fit the value rule. The message reads `tag "<key>" value must match <pattern>`.
- `is not a valid field name`: a header name has characters a header name cannot have. The message reads `header name "<name>" is not a valid field name`.
- `is given more than once`: two headers have the same name, whatever the case. The message reads `header "<name>" is given more than once`.
- `is set by the component`: a header name is one the component sets (From, To, Cc, Bcc, Sender, Reply-To, Subject, Date, Return-Path, MIME-Version, Message-ID, In-Reply-To, References, List-Unsubscribe, List-Unsubscribe-Post) or starts with `Content-`. The message reads `header "<name>" is set by the component`.
- `" value is over`: a header value is longer than 998 characters. The message reads `header "<name>" value is over 998 characters`.
- `a bulk message with a category needs an unsubscribe configuration`: `stream` is `"bulk"`, `category` is set and the [`unsubscribe`](email-client.md#unsubscribe) option is missing.
- `from is not a valid address`: `from` has no usable address.
- `no domain for the Message-ID`: `messageIdDomain` is unset and `from` has no domain.
- `a message needs a recipient`: To, Cc and Bcc hold no address.
- `a message with a category needs exactly one recipient across to, cc and bcc`: `category` is set, the `unsubscribe` option is set and the message does not have exactly one recipient.
- `is not a valid address`: a recipient or reply-to address is not one `@` with text on both sides, or contains whitespace, `<`, `>`, `,`, `"`, `;` or a control character. The message reads `"<address>" is not a valid address`.
- `attachment: no such attachment`: an id in `attachments` has no row, or belongs to another tenant. Both cases give this same message.
- `attachment: already linked to a message`: an attachment is already on a message.
- `attachment "`: an attachment is larger than the provider allows. The message reads `attachment "<filename>" is <size> bytes; <provider> allows <limit>`. Both providers allow 10 MiB.
- `message is `: the bodies and attachments together are larger than the provider allows. The message reads `message is <size> bytes; <provider> allows <limit>`. Both providers allow 10 MiB.
- `inReplyTo is not a message id or an RFC Message-ID`: `inReplyTo` is neither an id nor in the form `<local@domain>`.
- `inReplyTo: no such message`: `inReplyTo` is a message id with no row, or belongs to another tenant. Both cases give this same message.

**Behaviour:**

- Which recipients get the message: recipients that are suppressed in the tenant are dropped, and so are those who unsubscribed from `category` when one is given. They are listed in `suppressedRecipients` of the stored message. When every To recipient is dropped, or none is left, the status is `suppressed` and nothing is sent; the other recipients are not sent a message without a To.
- Test mode: with [`testMode`](email-client.md#testmode) on, a message whose remaining recipients are not all in [`testAllowlist`](email-client.md#testallowlist) gets the status `test` and nothing is sent. Otherwise the status is `queued`.
- Idempotency: when a message with the same `idempotencyKey` exists in the same tenant, `send` returns its id and stores nothing, whatever the new call contains; nothing else is validated or compared. Keys are per tenant. A key can be used again once `cleanup({ purge: true })` or [`purgeMessage`](housekeeping.md#purgemessage) has deleted its message.
- Threading: `inReplyTo` as a component id sets the reply headers from that message and puts the reply in its thread. `inReplyTo` as an RFC `Message-ID` is looked up in the same tenant; when a stored message has it, the reply joins that thread (of several, your own sent one, else one proved to be from a recipient of this message, else as for received mail, see [Threads](../inbound.md); up to 1 MiB of them is read), and when none does, the value is used as given for `In-Reply-To` and `References`, and starts a thread named by it. An id with other characters than printable ASCII, which a provider may refuse in a header, still decides the thread but is left out of both headers. Without `inReplyTo`, the message starts its own thread.
- Headers: the component adds `Message-ID`, and `In-Reply-To` and `References` for a reply, when it delivers. The headers you pass are sent as given.
- Text for HTML-only mail: a message with `html` and no `text` is sent with a plain-text part derived from the HTML, so both providers send `multipart/alternative`. The text is derived when the message is delivered, not when `send` is called, and is stored on the message as if you had passed it, so a retry sends the same text and [`get`](#get) shows it. Links keep their URL in brackets and images are dropped. Nothing is derived when the HTML is over 2 MiB, when it has no visible text, or when the text would take the message over the provider's size limit; the message then goes out as HTML only. A message that is never delivered (`test`, `suppressed`) gets no derived text. Your own `text` is always sent as given.
- Category headers: with `category` and the [`unsubscribe`](email-client.md#unsubscribe) option, the message must have exactly one recipient, and carries `List-Unsubscribe` and `List-Unsubscribe-Post` headers built when it is delivered. Without the option, a `category` still drops unsubscribed recipients and adds no headers, and a `"bulk"` message with a `category` is refused.
- Tenant scoping: `suppressions`, `unsubscribes`, idempotency keys, `attachments` and an `inReplyTo` id are all looked up in the message's own tenant, so a message without a tenant sees only rows without one.
- Streams: the `"transactional"` and `"bulk"` lanes have separate queues, so a bulk send does not delay a transactional one. See [`Stream`](types.md#stream).
- `attachments` must be ids of the component's attachments table; Convex's argument validation refuses other strings.
- The component cannot tell who is calling. Decide in your own function who may send and to whom, and take addresses from your own data rather than from client arguments.

**Since:** another tenant's `inReplyTo` or `attachments` id has given the same error as a missing one since 0.1.7. Text derived for HTML-only mail since 0.1.12.

**Example:**

```ts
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

**See also:** [`forward`](#forward), [`retrySend`](#retrysend), [`storeAttachment`](#storeattachment), [`status`](#status), [`get`](#get), [`SendInput`](types.md#sendinput).

## `forward`

```ts
forward(ctx: MutationCtx | ActionCtx, f: ForwardInput): Promise<MessageId>;
```

Queue a forward of a received message, in the inline-forward style. It is a normal send in every other respect: test mode, suppression, unsubscribes, idempotency, tenants and streams all apply, and it returns as soon as the row is stored.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `f` ([`ForwardInput`](types.md#forwardinput)), required. Its fields:
  - `inbound` ([`MessageId`](types.md#messageid)), required. The component id of an inbound message, in the same tenant.
  - `from` (`string`), required. The sender of the forward. Same rules as the `from` of [`send`](#send).
  - `to` (`string | string[]`), required. Same rules as the `to` of `send`.
  - `cc` (`string | string[]`), optional. Same rules as `cc` of `send`.
  - `bcc` (`string | string[]`), optional. Same rules as `bcc` of `send`.
  - `replyTo` (`string | string[]`), optional. Defaults to the original's Reply-To addresses, else its From. Invalid addresses are dropped, and it is left unset when none is valid. What you pass is checked as strictly as in `send`.
  - `subject` (`string`), optional. Defaults to `Fwd: ` plus the original subject. An original that already starts with `Fwd:` or `FW:` gets no second prefix. It is cleaned like the values in the forwarded block (see Behaviour) and cut to 998 characters.
  - `note` (`{ text?: string; html?: string }`), optional. Your own words, placed before the forwarded message. No default.
  - `attachments` (`boolean`), optional. Defaults to `true`: the original's attachments are included. Files that would pass the provider's limits, and files of a type the provider refuses, are left off and listed in the body. `false` includes none.
  - `category` (`string`), optional. Same rules as `category` of `send`.
  - `tags` (`Record<string, string>`), optional. Same rules as `tags` of `send`.
  - `tenant` (`string`), optional. Defaults to the `tenant` option. It must be the tenant of the original.
  - `idempotencyKey` (`string`), optional. Same rules as `idempotencyKey` of `send`.
  - `stream` ([`Stream`](types.md#stream)), optional. Defaults to `"transactional"`.

**Returns:** `Promise<MessageId>`, the id of the new outbound message.

**Errors:** the call throws an `Error` for each of these.

- `forward: no such message`: `inbound` has no row, or belongs to another tenant. Both cases give this same message, and it is checked before the direction.
- `forward: only an inbound message can be forwarded`: `inbound` is an outbound message of your tenant.
- `forward: the original's body was removed by cleanup`: [`cleanup`](housekeeping.md#cleanup) has already removed the original's bodies.
- `forward: the original message is too large to forward`: the original's bodies, the note and a worst-case allowance for the forwarded block, escaping and the list of left-off files are over the provider's message limit before any attachment is counted. The message ends `(<size> bytes; <provider> allows <limit>)`. The size is an estimate, so a forward a few percent under the limit can be refused.

The rules of [`send`](#send) for what a forward shares with it also apply, with the same messages: `is not among the configured providers`, `subject is over the`, `must not contain control characters`, `uses the reserved "cx_" prefix`, `" must match`, `value must match`, `more than`, `a bulk message with a category needs an unsubscribe configuration`, `from is not a valid address`, `no domain for the Message-ID`, `a message needs a recipient`, `a message with a category needs exactly one recipient across to, cc and bcc` and `is not a valid address`.

**Behaviour:**

- The body is composed when the message is delivered, then stored, so a retry reuses it: your `note` if any, then a `---------- Forwarded message ---------` block with the original's From, Date, Subject, To and Cc (Cc only when it had one), then the original's body. All of these are a stranger's words: in them, and in the names of the files left off, each run of blanks, control characters, line separators, invisible characters and marks of text direction becomes one space (only what joins the letters of a word or the parts of an emoji stays, and not in an address), so none of them begins a line of its own, hides, turns the text behind it, or pushes it out of sight. An HTML part exists only when the note or the original has HTML.
- The original's attachment files are shared, never copied: the forward gets new attachment rows pointing at the same files. A file stays in storage until no row uses it.
- An image in the original's HTML held as a `data:` URI (the form Resend's Receiving API gives inline images by default) is pointed back at its file, `cid:<content id>`, when the forward attaches an inline file with exactly its bytes and a content id made only of letters, digits and `. _ ~ ! $ * + = @ / -`, so mail clients that refuse `data:` images (Gmail) show it. Other `data:` images are sent as they are, as are all of them with `attachments: false` or when the file is left off. `cid:` references already in the original's HTML (SES mail, and Resend mail too large to inline) are sent as they are and point at the inline files the forward carries, when it carries them. Only the forward's body changes: the original's stored HTML does not.
- Files are taken in order while each is within the provider's attachment limit and the message stays within its message limit; a file that does not fit is skipped and a later one may still fit. Skipped files are listed in the body under `Not attached (too large):`.
- A file whose type the provider in `sendVia` refuses is left off whatever its size, so the forward is still sent instead of being rejected by the provider, and is listed in the body under `Not attached (file type refused by the provider):`, after the list of files too large. The type is the file name's last extension, compared without regard to case, after everything that trails it and cannot change it is dropped: dots, whitespace (Unicode spaces and line separators too), `/` and `\`, control characters (U+0085 too) and invisible format characters (a zero-width space, a byte order mark, a direction override). So `invoice.pdf.exe`, `SETUP.EXE.` and `run.exe` followed by a zero-width space count as `.exe`, and `run.exe.pdf` as `.pdf`. SES refuses the 90 extensions in [AWS's list](https://docs.aws.amazon.com/ses/latest/dg/attachments.html#mime-types) (`.exe`, `.js`, `.bat`, `.msi` and others) and Resend the 89 in [its own](https://resend.com/docs/knowledge-base/what-attachment-types-are-not-supported) (the same list without `.ade`). [`send`](#send) does not check types: a message you send with such a file fails when the provider refuses it. [`isRefusedFile`](#isrefusedfile) tells you first.
- The message carries the header `Auto-Submitted: auto-forwarded`. It does not reply to the original: it starts its own thread.
- In test mode the forward gets the status `test`, is not sent, and its body is still composed so you can read it with [`get`](#get).
- If the original is purged by [`purgeInbound`](inbound.md#purgeinbound) or [`purgeMessage`](housekeeping.md#purgemessage) before the body is composed, the forward ends `failed`. A forward whose body has been composed keeps its own copy of it.
- [`get`](#get) returns `forwardOf`, the id of the original, for a forward.
- The component cannot authorize the caller. Derive who may forward, and to which address, from your own `ctx.auth` checks and your own data, not from ids in arguments.

**Since:** 0.1.5. Another tenant's id has given the same error as a missing one since 0.1.7.

**Example:**

```ts
export const forwardToMe = mutation({
  args: { rowId: v.id("mailbox") },
  handler: async (ctx, { rowId }): Promise<string> => {
    // Who gets it comes from your own table, never from an argument.
    const { staff: me } = await requireStaff(ctx);
    const row = await rowOfCaller(ctx, rowId);
    if (row.direction !== "inbound") throw new Error("not a received message");
    return await mail.forward(ctx, {
      inbound: row.messageId,
      from: "Support <support@example.com>",
      to: me.email,
      note: { text: "Forwarded from the support inbox." },
      tenant: row.tenant,
    });
  },
});
```

**See also:** [`send`](#send), [`get`](#get), [`ForwardInput`](types.md#forwardinput), [Forward to a person](../guides/forward-to-a-person.md).

## `retrySend`

```ts
retrySend(ctx: MutationCtx | ActionCtx, id: MessageId, opts?: { force?: boolean }): Promise<"queued" | "suppressed" | "test">;
```

Queue a `failed` outbound message again. It works from a mutation or an action.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `id` ([`MessageId`](types.md#messageid)), required. The message to retry.
- `opts` (`{ force?: boolean }`), optional. `force` defaults to `false`. Set it to `true` to retry a message whose earlier attempt may have been delivered.

**Returns:** `Promise<"queued" | "suppressed" | "test">`, the status the message has afterwards:

- `"queued"`: it is queued for delivery again.
- `"suppressed"`: no To recipient is left once suppressions and unsubscribes are applied again, so nothing is sent.
- `"test"`: [`testMode`](email-client.md#testmode) is on and a recipient is not in [`testAllowlist`](email-client.md#testallowlist), so nothing is sent.

**Errors:** the call throws an `Error` for each of these.

- `no such message`: `id` has no row.
- `only a failed message can be retried; this one is`: the message is not an outbound message with the status `failed`. The message ends with its direction and status, for example `this one is outbound and sent`.
- `the provider accepted this message and reported the failure later; send it again as a new message`: the message has a provider id, so the provider accepted it and failed it afterwards.
- `retrySend: the message's body was removed by cleanup`: [`cleanup`](housekeeping.md#cleanup) has removed the message's bodies and attachments, or has begun to. `force` does not override it: send it again as a new message.
- `this message may already have been delivered: an attempt got no answer from the provider (a network error or timeout). Pass { force: true } to send it again anyway`: an attempt got no answer, and `force` is not `true`.

**Behaviour:**

- Suppressions and unsubscribes are checked again. Recipients suppressed or unsubscribed since the send move into `suppressedRecipients`.
- Test mode is applied again, as on a first send, from the configuration stored by the last call that sends it; see [`Email`](email-client.md#email).
- The stored `error` is cleared whatever the result: `queued`, `suppressed` or `test`.
- `deliveryAmbiguous` is cleared only when the retry queues the message, and only then is delivery queued, on the message's own stream. With `suppressed` or `test` the flag stays as it was.
- The call takes the message id only: there is no `tenant` argument and the component does not check one. Authorize the caller yourself.

**Since:** the result `"test"` since 0.1.2. A message cleaned by `cleanup` is refused since 0.3.0; before, it was queued, and handed to the provider without its body and attachments.

**Example:**

```ts
export const retryFailedSend = internalMutation({
  args: { id: v.string(), force: v.optional(v.boolean()) },
  handler: async (ctx, { id, force }): Promise<void> => {
    await mail.retrySend(ctx, id, { force });
  },
});
```

**See also:** [`send`](#send), [`get`](#get), [`MessageView`](types.md#messageview).

## `status`

```ts
status(ctx: QueryCtx | MutationCtx | ActionCtx, id: MessageId): Promise<MessageStatus | null>;
```

Read the status of one message. It works from a query, mutation or action.

**Parameters:**

- `ctx` (`QueryCtx | MutationCtx | ActionCtx`), required.
- `id` ([`MessageId`](types.md#messageid)), required.

**Returns:** `Promise<MessageStatus | null>`: the [`MessageStatus`](types.md#messagestatus) of the message, or `null` when no row has that id. It works for outbound and inbound messages; an inbound message has the status `received`.

**Behaviour:**

- There is no tenant check: the component serves any message by its id. Reach the id through your own rows for the caller, never from a client argument.

**Example:**

```ts
export const myMessageStatus = query({
  args: { rowId: v.id("mailbox") },
  handler: async (ctx, { rowId }): Promise<string | null> => {
    // Never a bare message id from the client: your row names the message.
    const row = await rowOfCaller(ctx, rowId);
    return await mail.status(ctx, row.messageId);
  },
});
```

**See also:** [`get`](#get), [`MessageStatus`](types.md#messagestatus).

## `get`

```ts
get(ctx: QueryCtx | MutationCtx | ActionCtx, id: MessageId): Promise<MessageView | null>;
```

Read one message with its attachments and delivery events. It works from a query, mutation or action.

**Parameters:**

- `ctx` (`QueryCtx | MutationCtx | ActionCtx`), required.
- `id` ([`MessageId`](types.md#messageid)), required.

**Returns:** `Promise<MessageView | null>`: a [`MessageView`](types.md#messageview), or `null` when no row has that id. It works for outbound and inbound messages. The view never carries a credential.

**Behaviour:**

- `htmlUrl` and `textUrl` are Convex storage URLs for the bodies, `null` for a body that was not stored or that [`cleanup`](housekeeping.md#cleanup) removed (`bodiesPurged` is then `true`). Treat the URLs as secrets: anyone who has one can fetch the file while it is stored.
- At most 100 attachments and 100 events are returned. Events are ordered by time, oldest first.
- There is no tenant check: the component serves any message by its id. Reach the id through your own rows for the caller.
- `deliveryAmbiguous` is `true` when an attempt got no answer from the provider, or its delivery job ended without a recorded outcome (see [Statuses](../sending.md#statuses)), so the message may have been delivered; [`retrySend`](#retrysend) needs `force` for it.
- Read the body of an inbound message that arrived `bodyByReference` with [`inboundBody`](inbound.md#inboundbody), which needs an action.

**See also:** [`status`](#status), [`attachmentUrl`](#attachmenturl), [`MessageView`](types.md#messageview).

## `storeAttachment`

```ts
storeAttachment(ctx: MutationCtx | ActionCtx, a: { bytes: ArrayBuffer; filename: string; contentType: string; contentId?: string; disposition?: "attachment" | "inline"; tenant?: string }): Promise<AttachmentId>;
```

Store bytes in the component's file storage and register them as an attachment, ready to pass in `attachments` of [`send`](#send). It works from a mutation or an action.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `a` (object), required:
  - `bytes` (`ArrayBuffer`), required. The file.
  - `filename` (`string`), required.
  - `contentType` (`string`), required.
  - `contentId` (`string`), optional. A Content-ID, for an inline image. No default.
  - `disposition` (`"attachment" | "inline"`), optional. Defaults to `"attachment"`.
  - `tenant` (`string`), optional. Defaults to the [`tenant`](email-client.md#tenant) option. Only a message in the same tenant can use the attachment.

**Returns:** `Promise<AttachmentId>`, the id of the new attachment ([`AttachmentId`](types.md#attachmentid)).

**Errors:** the call throws an `Error` when a text field has a control character, before any file is stored.

- `must not contain control characters`: `filename`, `contentType` or `contentId` has a control character (tab included). The message names the field, for example `attachment: filename must not contain control characters`.

**Behaviour:**

- The size is the byte length of `bytes`. The provider's attachment limit is checked when the attachment is passed to `send`, not here.
- An attachment links to one message only. One that is never linked to a message is deleted by [`cleanup`](housekeeping.md#cleanup) once it is older than `olderThanMs`.

**Since:** the errors for control characters since 0.1.7.

**Example:**

```ts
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

**See also:** [`registerUpload`](#registerupload), [`send`](#send), [`AttachmentId`](types.md#attachmentid).

## `attachmentUploadUrl`

```ts
attachmentUploadUrl(ctx: MutationCtx | ActionCtx): Promise<string>;
```

Get a one-time Convex upload URL, for a file you would rather not pass through a mutation (a browser upload, for example). It works from a mutation or an action.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.

**Returns:** `Promise<string>`, the upload URL. POST the file to it, then pass the `storageId` it answers with to [`registerUpload`](#registerupload).

**Behaviour:**

- The URL is for the component's own file storage, so the resulting file is registered through the component and not through your app's storage.
- The call does nothing to check who is asking. Put it behind your own authorization.

**See also:** [`registerUpload`](#registerupload), [`storeAttachment`](#storeattachment).

## `registerUpload`

```ts
registerUpload(ctx: MutationCtx | ActionCtx, a: { storageId: string; filename: string; contentType: string; tenant?: string }): Promise<AttachmentId>;
```

Register a file uploaded to the URL from [`attachmentUploadUrl`](#attachmentuploadurl) as an attachment. It works from a mutation or an action.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `a` (object), required:
  - `storageId` (`string`), required. The id the upload answered with.
  - `filename` (`string`), required.
  - `contentType` (`string`), required by the signature. The component also accepts a call without it, then using the type the upload was made with, else `application/octet-stream`.
  - `tenant` (`string`), optional. Defaults to the [`tenant`](email-client.md#tenant) option.

**Returns:** `Promise<AttachmentId>`, the id of the new attachment ([`AttachmentId`](types.md#attachmentid)). Its size is the size of the uploaded file and its disposition is `"attachment"`.

**Errors:** the call throws an `Error` for each of these.

- `attachment: no such stored file`: no uploaded file has that `storageId`.
- `attachment: stored file already registered`: an attachment already uses that file.
- `must not contain control characters`: `filename` or the content type that will be stored (including the one taken from the upload) has a control character. The message names the field, for example `attachment: contentType must not contain control characters`.

**Behaviour:**

- Register under the caller's own tenant, so that only mail in that tenant can attach the file.

**Since:** the error for control characters since 0.1.7.

**Example:**

```ts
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
```

**See also:** [`attachmentUploadUrl`](#attachmentuploadurl), [`storeAttachment`](#storeattachment), [`send`](#send).

## `attachmentUrl`

```ts
attachmentUrl(ctx: QueryCtx | MutationCtx | ActionCtx, id: AttachmentId): Promise<string | null>;
```

Get a download URL for one attachment, outbound or inbound. It works from a query, mutation or action.

**Parameters:**

- `ctx` (`QueryCtx | MutationCtx | ActionCtx`), required.
- `id` ([`AttachmentId`](types.md#attachmentid)), required.

**Returns:** `Promise<string | null>`: the Convex storage URL of the file, or `null` when the attachment has no row. The ids of a message's attachments are in the `attachments` of its [`MessageView`](types.md#messageview).

**Behaviour:**

- Treat the URL as a secret: anyone who has it can fetch the file while it is stored, until [`cleanup`](housekeeping.md#cleanup), [`purgeMessage`](housekeeping.md#purgemessage) or [`purgeInbound`](inbound.md#purgeinbound) deletes it.
- There is no tenant check: the component serves any attachment by its id. Check that the attachment belongs to a message the caller may see before you hand its URL out.

**Example:**

```ts
export const attachmentLink = query({
  args: { rowId: v.id("mailbox"), attachmentId: v.string() },
  handler: async (ctx, { rowId, attachmentId }): Promise<string | null> => {
    const row = await rowOfCaller(ctx, rowId);
    if (!row.attachments.some((a) => a.id === attachmentId)) {
      throw new Error("not an attachment of this message");
    }
    return await mail.attachmentUrl(ctx, attachmentId);
  },
});
```

**See also:** [`get`](#get), [`storeAttachment`](#storeattachment).

## `isRefusedFile`

```ts
isRefusedFile(filename: string, provider: ProviderName): boolean;
```

Tell whether a provider refuses a message because of the type of a file with this name. It is a plain function that the package exports, not a method of `Email`: it takes no `ctx` and reads nothing.

**Parameters:**

- `filename` (`string`), required. The name the file is attached under.
- `provider` ([`ProviderName`](types.md#providername)), required. The provider the message goes out on, which is your [`sendVia`](email-client.md#sendvia).

**Returns:** `boolean`: `true` when [`forward`](#forward) would leave the file off for its type. It goes by the last extension of the name, as described there, and says nothing about the file's size.

**Since:** 0.3.0.

**See also:** [`forward`](#forward), [`storeAttachment`](#storeattachment).
