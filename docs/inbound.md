# Inbound mail

This page covers inbound mail: how it arrives, what is stored, and how to purge or forward it.

Mail arrives from a provider webhook (Resend receiving, an SES receipt rule) or from [`mail.receiveRaw`](reference/inbound.md#receiveraw). Each one gets a stored row. A queued job gets the full message: for Resend it fetches the message from Resend's API as JSON, and for SES (and `receiveRaw`) it parses the raw MIME. It then cleans the HTML, stores bodies and attachments in file storage, resolves the thread, and calls your [`onInbound`](reference/hooks.md#oninbound) function with a normalized message. You return `{ handled: boolean, note?: string }`. If the function throws or returns `handled: false`, the message is kept as `unhandled`.

```ts
export const routeInbound = internalMutation({
  args: vInboundForApp,
  handler: async (
    _ctx,
    message,
  ): Promise<{ handled: boolean; note?: string }> => {
    if (message.verdicts.dmarc !== "pass" || message.malformedHeaders) {
      return { handled: false, note: "the sender isn't proved" };
    }
    // `parent.tags` are the tags this app set when it sent the original. A
    // reply from someone who was not a recipient only quotes our Message-ID,
    // so check `senderWasRecipient` before trusting them.
    const ticket = message.parent?.senderWasRecipient
      ? message.parent.tags.ticket
      : undefined;
    if (ticket === undefined) {
      return { handled: false, note: "not a reply to a ticket" };
    }
    return { handled: true };
  },
});
```

The fields of the message the handler receives are listed under [`InboundForApp`](reference/types.md#inboundforapp). The `note` you return is kept on the inbound row (`appNote` in [`listUnhandled`](reference/inbound.md#listunhandled)), handled or not.

- **Bodies.** Text plus HTML over 256 KiB are not passed inline (`bodyByReference: true`); read them in an action with [`mail.inboundBody(ctx, messageId)`](reference/inbound.md#inboundbody). Attachment bytes: [`mail.attachmentUrl(ctx, attachmentId)`](reference/sending.md#attachmenturl) returns a URL that serves the file while it is stored. Treat these URLs, and [`get`](reference/sending.md#get)'s body URLs, as secrets: anyone with one can fetch the file until [`cleanup`](reference/housekeeping.md#cleanup) deletes it, so hand them only to authorised users.
- **Text.** `text` is present whenever the message had any body. When the sender sent no text part (absent, empty or only whitespace) but did send HTML (common for automated senders), the component derives `text` from the HTML (read before cleaning, so `<title>`, `<noscript>`, `<template>`, `<svg>`, `hidden` and `display:none` content such as preheaders is left out) and sets `textFromHtml: true` on the `onInbound` message and on the `get` view. Blocks and `<br>` become line breaks, list items get `- `, a link reads `text [url]` (just the text when it equals the URL), entities are decoded, and images, styles, scripts, zero-width padding and tracking pixels are dropped. A real text part is kept verbatim and `textFromHtml` is absent. A message with no readable content in either part has no `text`. Derived text is cut at 1 MiB (and the message marked `truncated`), and the HTML it is read from at 2 MiB.
- **HTML** is cleaned with an allow-list. Remote images are kept but flagged (`hasRemoteImages`, and each one carries `data-remote-image`) so you can block or allow them; block them by default. Inline images come as the provider hands them over: Resend's Receiving API inlines them as `data:` URIs by default (and keeps `cid:` references when the inlined HTML would pass 100 MB), and SES mail keeps its `cid:` references. Raster `data:` images (png, jpeg, gif, webp; base64 only) and `cid:` sources without spaces or a second colon are kept and not flagged (any other `cid:` image loses its `src`); every other `data:` source is dropped. A `cid:` image names an inline attachment instead of holding its bytes, so it does not render where you show the HTML from `htmlUrl` (in a sandboxed frame, as the guides do); the component does not resolve it. Bodies and attachments served by these URLs come from the deployment's storage origin with the sender's content type: never open them on a sensitive origin (one that holds your session).
- **Delivered to.** `deliveredTo` lists the addresses the provider delivered the message to (at most 500), lower-cased and de-duplicated, unlike `to` and `cc`, which are the headers the sender wrote. On SES it is the envelope recipients. On Resend it is `received_for` (Resend takes it from the `for` clause of the message's `Received` headers), or `to`, `cc` and `bcc` when Resend sends no `received_for`, keeping only addresses at your `ownDomains`, so it is empty when the mail was delivered to none of them. Route by it to reach Bcc'd and mailing-list mail. It can name Bcc'd addresses: show a tenant only its own addresses from it, never the whole list. When a mail is delivered again for more addresses, the later message lists only those that are new to it (see **Duplicates**). It is absent for `receiveRaw`.
- **Parent.** When the message answers one of ours, `parent` has the outbound message id, its `threadId` and its `tags`. `parent` is the nearest of our messages it cites that is in the thread the message is filed under, so `parent.threadId` is always the message's own `threadId`. A message of ours from another thread is never the `parent`, even when the mail cites it. `senderWasRecipient` is `true` only when the inbound `From` was one of that message's recipients; check it before trusting `parent.tags` (ticket ids, say), because anyone can quote our Message-ID.
- **Adopted tenant.** `tenantAdopted: true` (also readable from `get`) means the message arrived with no tenant (an account-level route) and took `tenant` from the outbound message it answers, because its `From` was one of that message's recipients. `From` is not authenticated by itself: check `verdicts` (DMARC) and `malformedHeaders` before acting on an adopted tenant. An adopted reply filed in another of that tenant's threads has no `parent`; don't assume one.
- **Message-IDs** are stored in `<…>` form whatever the provider hands over, so replies thread to your outbound mail on every adapter. Some mail programs write more than an id in `In-Reply-To`, such as `<id> (sent on Monday)`, `Your message of Monday <id>` or two ids. Every id in it is read, as in `References`, and comments, quoted text and other words are left out. So is the address of the sender or of somebody in `To`, `Cc` or `Reply-To`, as in `<id> from Bob <bob@example.com>`, unless the header says nothing else. A comment behind the id in `Message-ID` is left out too. `inReplyTo` on the `get` view is then the ids alone, with a space between them when there are several (the last 10 at most; more marks the message `truncated`). `headers` keeps the header as it was written.
- **Threads.** A mail is filed in the thread of the nearest stored message it cites: the ids in `In-Reply-To` first, then those in `References`, each from the last. An id with white space in it also finds the messages that have it without, because a server may have folded a long one: both count as one id. Anyone can send a mail with a Message-ID that they know, so several stored messages can have the cited one. Then your own sent message comes first; next, a message proved to be from the sender of the mail being filed; next, one proved to be from the sender that the oldest message names; and last, the oldest. Of several, the oldest counts. **Proved** means that `verdicts.dmarc` is `"pass"` and `malformedHeaders` isn't set: SPF and DKIM alone can pass for a domain of the forger's. So a forged copy that arrives first doesn't draw the real sender's later mail into its thread, and mail that arrives later in another name takes nothing over.
  - **What this can't tell.** When nothing is proved (no verdicts, or a sender's domain without DMARC), the oldest counts, so there a forged mail that comes first does choose the thread. The same goes for an answer by a third person when somebody else, in their own name, used the Message-ID first. Anyone who cites a Message-ID joins its thread in any case: threads say nothing about who wrote a mail.
  - **How much is read.** The oldest message with the cited Message-ID, and the latest 500 of the others, up to 2 MiB: some 9 when they are as large as a message can be (230 KB). An id with white space in it has half of that for each of its two forms. Past that, a proved message may not be found, and the oldest counts.
- **Verdicts.** SPF, DKIM and DMARC come from the provider where it gives them and those always win: SES always does, and Resend does too, from the `authentication` block of its Receiving API (read when the message is fetched). So [`trustedAuthServIds`](reference/email-client.md#trustedauthservids) is not needed for Resend. Its receiving host signs `Authentication-Results` as `receive.forge.rmta.net` (observed 2026-12-03), should you ever want the header instead. Otherwise they are read from an `Authentication-Results` header, but only when `trustedAuthServIds` lists the id of the host that added it. Set that list only for a receiving service that adds its own header and strips forged ones carrying its id; only the topmost header is considered. With no match, no verdicts are recorded.
- **Spam and virus results.** On SES, `verdicts` also has `spam` and `virus` when the receipt rule scans mail (its `ScanEnabled` setting, off by default in SES's API). Each is `"pass"`, `"fail"`, `"gray"` (scanned, but SES could not tell) or `"processing_failed"` (SES could not scan it, for example because the message is not valid MIME). Any other value SES reports is left out, so an absent result means "not known", never "clean": test for `"pass"` rather than for the absence of `"fail"`. The component only reports them; your `onInbound` decides what to do with the message. Resend reports neither.
- **Malformed headers.** `malformedHeaders: true`, on the `onInbound` message and on the `get` view, means that the message's header block isn't written as the standard (RFC 5322) says, so another program may have read other headers in it than you get here: another `From`, for one, and that program may be the receiving server that checked DMARC. **Don't take the sender for proved when it is set**, whatever `verdicts` says: keep such a mail for a person, or treat it as one from a stranger. The component itself does nothing else with it: the mail is stored and handed to `onInbound` like any other.
  - **When it is set.** In the header block, which is everything up to the first empty line: a CR without its LF; an LF without its CR, unless every line ends in a bare LF, as some servers store mail; a NUL byte; a line that is neither a header (a name of printable ASCII, then the colon with no space before it) nor the continuation of one; a line of only spaces or tabs, or no empty line between the headers and the body; an empty line before the first header. The headers of a part or of an attached message don't count, and a line longer than the standard allows doesn't set it. The `From ` line that starts a message in an mbox file isn't a header either: remove it before you call `receiveRaw`. It is set too, on Resend as well, when a `From` was dropped or cut by the limits below, so that you don't get it whole.
  - **When it is absent.** Nothing was found, or the message was stored by a version before 0.3.0, or it came through Resend, whose API gives the headers as JSON: the component never sees how they were written, so there it can only tell of a `From` that the limits dropped or cut. Two well-formed `From` headers don't set it, because you can see both in `headers`.
- **Duplicates.** A second notification for the same provider id does nothing. Inbound mail that is the same mail as a stored message (see **The same mail**) is a duplicate, unless its `deliveredTo` has an address that none of the stored ones was delivered to. Any other mail with a Message-ID that is already stored is a message of its own, flagged with the note `Message-ID reused by a different message`.
- **The same mail.** Anyone who knows a mail's Message-ID, sender and words can send a copy of it before the real one arrives. So the component takes a mail for a repeat of a stored message only when you would miss nothing without it:
  - **The same for you.** The tenant, Message-ID, sender's address, subject, bodies and attachments (names, types and bytes) are the same, and so are Reply-To, In-Reply-To, References, the addresses and names in `To` and `Cc`, `truncated` and `malformedHeaders`, the time in `Date`, and these headers as they are written: `From`, `Reply-To`, `To`, `Cc`, `Auto-Submitted`, `Precedence`, `X-Autoreply` and `X-Autorespond`. Of In-Reply-To and References only the ids count. Servers fold headers and put them in order each in their own way, so a run of spaces, tabs and line breaks counts as one space, in the subject too, and as none in `Reply-To`, `To`, `Cc` and the ids in `In-Reply-To` and `References`. The order of different headers doesn't count; the order of two headers of one name does. Other headers aren't compared, because each server on the way adds its own: if your app decides anything by another one, a copy that differs only there can stand in for the real mail.
  - **Verified as well.** Each of the stored message's `verdicts` is `"pass"`, or the same as the mail's, an absent one included. So a forged copy that failed a check never hides the real mail that passed it. A provider may judge one mail differently each time it comes: when the later result is worse than a stored pass, the mail is a repeat; when it is better, or neither is a pass and they differ, you get the mail once more, for the same addresses too.
  - **What this can't tell.** When the sender's domain has no DMARC record, a forger can get the same verdicts as the real sender. A copy that is also the same in all of the above is then taken for the real mail. When no verdicts are recorded at all (`receiveRaw` without `verdicts` and without a trusted header, for one), nothing tells a forged copy from the real mail but what it says. Treat the sender of such mail as unproved.
  - **Mailing lists.** A list often changes what it passes on: it adds `Precedence`, sets `Reply-To`, or puts a tag in the subject or a footer in the text. So when one mail reaches you both directly and through such a list, you get two messages, and neither is in the other's `copies`.
- **One mail, several deliveries.** A sending server may deliver a mail to each of its recipients by itself (Bcc, aliases, mailing lists). Each delivery that reaches a new address is then a message of its own, with its own id and files and its own `onInbound` call, in the same thread as the first. Its `deliveredTo` lists only the addresses that no stored message of the same mail has listed: when a mail came for `a@` and then again for `a@` and `b@`, the second message lists `b@`. So if you put each message into a mailbox for each address in `deliveredTo`, every mailbox gets the mail once. File by `deliveredTo`, and don't drop a message because you have seen its Message-ID. If several addresses lead to one mailbox or one person, that one gets a copy for each delivery. A delivery that says nothing about its addresses, or that follows one that didn't (`receiveRaw`), is a duplicate; so is one on Resend without `received_for` whose headers name the same addresses. Purging a message forgets whom it was delivered to, so a later delivery to that address, other than the same notification again, is new. The latest stored messages with the Message-ID are compared, up to 500 of them and up to 8 MiB. A message can have some 230 KB, mostly headers and addresses, so some 36 mails that are made as large as that fill the limit. Past it, a repeated delivery can be stored once more; a mail is never lost to it.
- **Acting once on a mail.** `copies` lists the `messageId`s of the other stored messages that are the same mail (see **The same mail**), oldest first, at most 50, and is absent when there are none. One that is verified worse than this message is listed only when it passed DMARC and has no `malformedHeaders`, so it is from the same sender. Any other worse one isn't, so what you did with a forged copy is no reason to skip the real mail. A listed one can be verified better than this message, so still check this message's own `verdicts`. A hook that acts on a mail (posts a comment, files it on a ticket, starts a job) acts once for each delivery unless it looks there: keep the `messageId` with what you did, and before you act, look whether you did it for one of `copies`, for this same customer, mailbox or thing. A copy alone is no reason to skip the mail: the other may have come to an address where you do nothing, or to another of your customers. The component keeps customers apart only by its own tenant. When several share one account-level route and you work out whose mail it is from `deliveredTo`, that tenant is none for all of them (see [Tenants](tenants.md)), so `copies` also lists the messages that went to the others. Looking this way works for deliveries handled at the same moment too, because `copies` is read in the transaction of the `onInbound` call: write your record in the hook itself, not in a function it schedules. Purged messages are not listed, nor are those before the latest 500 messages with the Message-ID, or the latest 4 MiB of them: some 18 mails as large as a message can be fill that, and then a hook can act twice. [Reply by email](guides/reply-by-email.md) and [Build a support desk](guides/support-desk.md) show it.
  - **Act only on proved mail.** Then `copies` is enough: a message it leaves out as worse was never proved, so you did nothing for it. A hook that acts on mail without a DMARC pass acts twice when the same mail comes again with a pass: the first may have been forged, so the component can't say that it was the same mail. If that matters, do for an unproved mail only what does no harm twice, such as holding it for a person.
- **Limits.** Sender-controlled fields are bounded so a row always fits Convex's 1 MiB document limit: subject 2000 bytes, 200 headers (8 KiB per value, 64 KiB in total), 500 addresses per list, 100 attachments, filenames 255 bytes. Anything cut marks the stored message `truncated`, except `deliveredTo`: it is capped at 500 addresses, and addresses over 320 characters are dropped, without setting `truncated`. The flag is `truncated` on the `onInbound` message (present only when `true`) and on the `get` view. A message over 10 MiB fails permanently on SES. On Resend, the message fails the same way when Resend's response for it is over 10 MiB (its bodies, with inline images held in the HTML as `data:` URIs), and an attachment over the limit is skipped and the message is marked `truncated`.
- **Failures.** A provider fetch that fails is retried after 30 s, 2 min and 10 min, then the row becomes `failed`. So is a mail that can't be stored because many with the same Message-ID arrive at the same moment, or because your deployment reached Convex's limit on writes per second. Nothing is dropped silently: failed and unhandled rows stay listable.
- **Fetch rate.** Resend inbound is fetched about once a second by default, so a burst of 60 messages takes about a minute to reach `onInbound`. A Resend fetch costs 1 + one API call per attachment, against a team request limit your sends share. Messages past the budget wait for their slot: deferred, never dropped, and the wait is not a failed attempt. SES (one S3 read per message) and `receiveRaw` are not limited. Change or turn it off with [`inboundFetchRate`](reference/email-client.md#inboundfetchrate) in the `Email` options. Raising `perSecond` does not free a backlog already reserved at the old rate: mail arriving after the change still waits behind it. The budget is per provider, shared by all tenants.

```ts
/** Bodies over 256 KiB arrive `bodyByReference`: read them in an action. */
export const readBody = internalAction({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<{ text?: string; html?: string }> =>
    await mail.inboundBody(ctx, id),
});

/**
 * A support screen: unhandled and failed inbound mail, and a retry. Internal:
 * call them from your own functions, after checking who is asking.
 */
export const unhandled = internalQuery({
  args: {},
  handler: async (ctx) => await mail.listUnhandled(ctx, { limit: 50 }),
});

export const retry = internalAction({
  args: { id: v.string() },
  handler: async (ctx, { id }) => await mail.retryInbound(ctx, id),
});
```

[`retryInbound`](reference/inbound.md#retryinbound) re-runs a `failed` message from the start, and calls `onInbound` again for an `unhandled` one. For any other state it does nothing and returns `{ acted: false, state }`. The id to pass is the inbound row's `id` from `listUnhandled`.

If you already hold the raw message (for example your own mail router), hand it in; it runs the same pipeline:

```ts
export const receiveFromRouter = internalAction({
  args: { mime: v.bytes() },
  handler: async (ctx, { mime }): Promise<string> =>
    // Call this from your own authenticated route or function, the one that
    // actually receives the raw message. `verdicts` is omitted on purpose: the
    // component then reads a trusted Authentication-Results header, or records
    // no verdict. Pass `verdicts` only if your own router computed them.
    await mail.receiveRaw(ctx, { mime, source: "console-router" }),
});
```

Without `verdicts`, the component reads a trusted Authentication-Results header (see `trustedAuthServIds`) and otherwise records none. Verdicts you pass are recorded with `source` as their origin, never as the provider's, and are authoritative: no header is read, even when you pass `{}`. The `keepRawMime` option applies to `receiveRaw` only: the raw bytes are stored for it and deleted after parsing unless `keepRawMime` is `true`. Provider-delivered mail is never kept raw by the component.

## Purge one inbound message

[`mail.purgeInbound`](reference/inbound.md#purgeinbound) removes one inbound message now, without waiting for `cleanup`. Pass the message id or the inbound row's `id` from `listUnhandled`. To remove a sent message, or either kind through one call, use [`mail.purgeMessage`](housekeeping.md#delete-one-message).

```ts
/**
 * Remove one inbound message now (abuse, a privacy request). Internal: call
 * it from your own functions, after checking who is asking.
 */
export const purgeReceived = internalMutation({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<boolean> =>
    (await mail.purgeInbound(ctx, { id })).purged,
});
```

- **What goes.** The message, its attachments and its stored bodies. Each inbound row for it becomes a tombstone: `handled`, `appNote: "purged"`, keeping only the provider, provider id and the tenant the notification came with, so the same notification delivered again is still a no-op. `cleanup({ purge: true })` deletes tombstones after its cut-off. [`mail.get`](reference/sending.md#get) then returns `null`, and a later reply citing it starts a new thread, unless another message of the same mail is still stored (see **What stays**): the reply then joins its thread.
- **What stays.** Another message of the same mail, when it was delivered to several of your addresses in separate deliveries: each is purged by its own id. The provider's own copy is untouched: the SES object in your S3 bucket, or the email Resend stores. A forward of the message, sent or not, keeps its own copy (its subject, its default Reply-To, which is the original's Reply-To, else its From, and its attachment files; once composed, also its body: your note, then the original's From/Date/Subject/To/Cc block and its full body) until `cleanup` removes it.
- **Forwards.** A file a forward shares stays with the forward. A queued forward that has not been composed yet fails permanently.
- **A queued `onInbound` call still runs** with the message's content when you purge from elsewhere, but a `bodyByReference` body and the attachments can no longer be read; `mail.get(messageId)` returns `null` after the purge.
- **Rows without a message** (`failed`, still being fetched, or a duplicate) become tombstones. A duplicate's id never removes the stored message.
- **`{ purged: false }`** means nothing was left to purge in this tenant: an unknown, malformed or already purged id, an outbound message, or another tenant's.
- **You authorize the caller.** The component cannot tell who is asking.

## Forward a message

[`mail.forward`](reference/sending.md#forward) sends a received message on to a person. It returns at once with the new message's id; delivery happens in the background, as for `send`. The sample uses the `staff` table and `requireStaff` from [Build a mailbox](mailbox.md).

```ts
/** The signed-in staff member forwards a received message to themselves. */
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

- **The body is inline.** It is your optional `note`, then a `---------- Forwarded message ---------` block (From, Date, Subject, To, Cc), then the original's body. It is composed when the message is delivered and stored, so a retry sends the same body.
- **Attachments are shared, not copied.** The original's attachments go with the forward by default, and use the files already in storage. `attachments: false` leaves them off. A file that would push the message past the provider's size limit (10 MiB on both Resend and SES) is left off and listed in the body under "Not attached (too large):". A file of a type the sending provider refuses (`.exe`, `.js`, `.bat` and others, judged by the last extension of the file name; see [`forward`](reference/sending.md#forward)) is left off too, so the forward still goes out, and is listed under "Not attached (file type refused by the provider):". An image the original's HTML holds as a `data:` URI (Resend's default for inline images) is sent as a `cid:` reference to its file when the forward attaches that file (not with `attachments: false`, and not when the file is left off), the file is inline with a content id, and the content id has only letters, digits and `. _ ~ ! $ * + = @ / -`. Otherwise the image stays a `data:` URI, which some clients (Gmail) don't show. The stored original always keeps its `data:` URIs. HTML that holds `cid:` references instead (SES mail, and Resend mail too large to inline) has nothing to rewrite: they go out as they are, and point at the inline files the forward shares when those go with it.
- **Defaults.** The subject is "Fwd: " plus the original's, never doubled. Reply-To is the original's Reply-To, else its From; invalid addresses are dropped, and it is unset when none is valid. Every forward carries `Auto-Submitted: auto-forwarded`.
- **Every send rule applies**: test mode, suppression, unsubscribes (`category`), `tenant`, `idempotencyKey` and `stream`.
- **It throws** when the message is not an inbound message of this tenant (a missing message and another tenant's both get "forward: no such message"), has had its body purged by `cleanup`, or is too large for the provider even without its attachments. The size check is a worst-case estimate (it counts HTML escaping at its largest), so a forward within a few percent of the provider's limit can be refused although it would have fit. If `cleanup` purges the original after the forward is queued, the forward fails permanently.
- **`get` returns `forwardOf`** on a forward: the id of the original.
- **You authorize the caller.** The component cannot tell who is asking. The sample takes the id of the caller's own `mailbox` row and nothing else: `rowOfCaller` loads it only when it is in the caller's tenant, the row must be a received message, and the message to forward is the one the row names, never a message id from the client. The recipient is the signed-in member's own address from their `staff` row, and `forward` is given the row's tenant. Never take the recipient from an argument. For forwarding without a person pressing a button, see the [Forward to a person](guides/forward-to-a-person.md) guide.
