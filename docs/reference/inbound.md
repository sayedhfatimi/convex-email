# Inbound

Read, retry, remove and hand in received mail. Every method here is on `Email`; construct it as described in [Email client](email-client.md#email). Types are in [Types](types.md). The handler that receives each message is [`onInbound`](hooks.md#oninbound).

Received mail is stored as a message with the status `received`, and a separate inbound row tracks its progress through these states:

- `received`: the notification or raw message is stored and waiting to be processed. No row stays so for good: one whose processing was lost is found, as a rule within two hours, and processed again, or ends `failed`.
- `fetched`: the message is stored and your `onInbound` call is queued or running. No row stays so for good either: one whose call is over, with nothing recorded of how it ended, is found in the same time and becomes `unhandled`.
- `handled`: `onInbound` returned `handled: true`.
- `unhandled`: `onInbound` returned `handled: false` or threw, was canceled, is not configured (the row's `appNote` then reads `no onInbound handler configured`), or ended and nobody knows how (`how the onInbound call ended was never recorded: it may have done its work`).
- `failed`: the message could not be fetched or processed; the row's `failure` says why.

[`listUnhandled`](#listunhandled) shows the last two states, and [`retryInbound`](#retryinbound) acts on them.

## `listUnhandled`

```ts
listUnhandled(ctx: QueryCtx | MutationCtx | ActionCtx, a: { tenant?: string; limit: number; after?: { receivedAt: number; id: InboundId } }): Promise<InboundView[]>;
```

List inbound mail that your app did not handle or that could not be processed. It works from a query, mutation or action.

**Parameters:**

- `ctx` (`QueryCtx | MutationCtx | ActionCtx`), required.
- `a` (object), required:
  - `tenant` (`string`), optional. Defaults to the [`tenant`](email-client.md#tenant) option. With neither, only rows without a tenant are listed.
  - `limit` (`number`), required. A positive integer: the most rows to return. Keep it at 1,000 or less (see Behaviour).
  - `after` (`{ receivedAt: number; id: InboundId }`), optional. The `receivedAt` and `id` of the last row of the previous page, passed back unchanged. Only rows after that row are listed. Leave it out for the first page.

**Returns:** `Promise<InboundView[]>`: rows in the state `unhandled` or `failed`, oldest first (by `receivedAt`, then by `id`), after `after` when it is given, at most `limit` of them. A page shorter than `limit` is the last. Each [`InboundView`](types.md#inboundview) has the row's `id` (an [`InboundId`](types.md#inboundid), which [`retryInbound`](#retryinbound) takes), `provider`, `providerId`, `tenant`, `source`, `state`, `receivedAt` (epoch milliseconds), and, when they exist, `messageId`, `from`, `subject`, `failure` and `appNote`.

**Errors:**

- `limit must be a positive integer`: `limit` is not an integer of at least 1.
- `after.receivedAt must be a finite number`: `after.receivedAt` is `NaN` or infinite.

**Behaviour:**

- `messageId`, `from` and `subject` are present once the message has been stored. A `failed` row that never stored one has only the `failure`.
- `source` is the label passed to [`receiveRaw`](#receiveraw), and is absent for provider mail.
- To page, pass the last row's `receivedAt` and `id` back as `after` exactly as they came. `receivedAt` is not always a whole number: turning it into a `Date` or an integer repeats or skips rows. Rows with the same `receivedAt` are ordered by `id`, which is why the cursor holds both.
- Keep `limit` at 1,000 or less and page with `after` rather than raise it. One call reads about three documents for each row it can return: up to `limit` rows in each of the two states, the rows that share the last kept row's `receivedAt`, and the stored message of each row returned. A much larger `limit` (20,000, say) can fail on Convex's [per-query read limits](https://docs.convex.dev/production/state/limits) (documents scanned and bytes read) once the queue holds that many rows. A stored message can hold up to 64 KiB of headers, so pages of header-heavy mail reach the bytes-read limit sooner: if a page fails, lower `limit`. The component does not enforce the ceiling.
- Each page reads the rows as they are when it runs, and `receivedAt` is when the message arrived, not when it became `unhandled` or `failed`. A row that becomes one of those while you page (a message still being processed, or one retried) is listed only if the walk has not yet passed it, so start each sweep again with no `after`. A row purged during a walk drops out of later pages; the walk goes on.

**Example:**

```ts
export const unhandled = internalQuery({
  args: {},
  handler: async (ctx) => await mail.listUnhandled(ctx, { limit: 50 }),
});
```

Every row, page by page:

```ts
export const unhandledReport = internalAction({
  args: {},
  handler: async (ctx) => {
    const counts = { unhandled: 0, failed: 0 };
    let after: { receivedAt: number; id: InboundId } | undefined;
    for (;;) {
      const page = await mail.listUnhandled(ctx, { limit: 100, after });
      for (const row of page) {
        if (row.state === "failed") counts.failed++;
        else counts.unhandled++;
      }
      if (page.length < 100) break;
      const last = page[page.length - 1];
      after = { receivedAt: last.receivedAt, id: last.id };
    }
    return counts;
  },
});
```

**See also:** [`retryInbound`](#retryinbound), [`InboundView`](types.md#inboundview), [`onInbound`](hooks.md#oninbound).

## `retryInbound`

```ts
retryInbound(ctx: ActionCtx, id: InboundId): Promise<{ acted: boolean; state: InboundView["state"] }>;
```

Try an `unhandled` or `failed` inbound message again. It needs an action `ctx`.

**Parameters:**

- `ctx` (`ActionCtx`), required.
- `id` ([`InboundId`](types.md#inboundid)), required. The `id` of an [`InboundView`](types.md#inboundview) from [`listUnhandled`](#listunhandled), the id of the inbound row. It is not the message id.

**Returns:** `Promise<{ acted: boolean; state: InboundView["state"] }>`.

- `acted`: `true` when a retry was queued, `false` when nothing was done.
- `state`: the state the row was in when the call was made, not the state after the retry. It is one of `received`, `fetched`, `handled`, `unhandled` and `failed`.

**Errors:**

- `no such inbound message`: no inbound row has that id.

**Behaviour:**

- A `failed` row runs the whole pipeline again (fetch, parse, store, `onInbound`), with its attempt count reset. If it fails again, [`onInboundFailed`](hooks.md#oninboundfailed) is called again.
- An `unhandled` row that has a stored message calls your [`onInbound`](hooks.md#oninbound) again and does nothing else. The message is passed with its bodies inline, or `bodyByReference` when text and HTML together are over 256 KiB. The call before may have done its work, when how it ended was never recorded, so your hook has to [allow for that](hooks.md#oninbound).
- A row in any other state, or an `unhandled` row with no stored message, is left alone: `acted` is `false`.
- The call takes the row id only: there is no `tenant` argument and the component does not check one. Authorize the caller yourself.

**Example:**

```ts
export const retry = internalAction({
  args: { id: v.string() },
  handler: async (ctx, { id }) => await mail.retryInbound(ctx, id),
});
```

**See also:** [`listUnhandled`](#listunhandled), [`onInbound`](hooks.md#oninbound).

## `purgeInbound`

```ts
purgeInbound(ctx: MutationCtx | ActionCtx, a: { id: MessageId | InboundId; tenant?: string }): Promise<{ purged: boolean }>;
```

Remove one inbound message now, for example after an abuse report or a privacy request. It works from a mutation or an action. [`purgeMessage`](housekeeping.md#purgemessage) does the same for these ids and also removes sent messages.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `a` (object), required:
  - `id` ([`MessageId`](types.md#messageid) or [`InboundId`](types.md#inboundid)), required. The message id, or the `id` of its inbound row from [`listUnhandled`](#listunhandled).
  - `tenant` (`string`), optional. Defaults to the [`tenant`](email-client.md#tenant) option. The message must be in this tenant.

**Returns:** `Promise<{ purged: boolean }>`. `purged` is `true` when something was removed. It is `false` when there was nothing to remove in this tenant: an unknown or malformed id, a message already purged, an outbound message, or another tenant's message. These cases cannot be told apart.

**Errors:**

- `inbound message too large to purge`: the message has more attachments or events than one call can delete (1000 of each).

**Behaviour:**

- The message is deleted with its events, its attachments and its stored bodies. A file that a forward shares stays until the forward's own copy goes.
- Every inbound row that points at the message becomes a tombstone: state `handled`, `appNote` `"purged"`, keeping only the provider, the provider id and the tenant the notification came with (none for a message that took its tenant from the message it answers). A redelivery of the same notification is therefore still a no-op. [`cleanup`](housekeeping.md#cleanup) with `purge: true` deletes the tombstones later.
- An id of an inbound row that stored no message of its own (a `failed`, in-flight or duplicate row) becomes a tombstone on its own, and nothing else changes.
- Only this message goes. The same mail delivered to another of your addresses in a delivery of its own is another message, with its own id and files.
- A forward of the message that has not been composed yet fails. A forward already queued or sent keeps its own copy: its subject, its default Reply-To, its attachment files and, once composed, its body.
- An `onInbound` call that is already queued still runs with the message's content, but a `bodyByReference` body and the attachments can no longer be read.
- The provider's own copy is not touched: the SES object in your S3 bucket and the stored email at Resend stay.
- The component cannot tell who is asking. Authorize the caller before you call it.

**Since:** 0.1.6.

**Example:**

```ts
export const purgeReceived = internalMutation({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<boolean> =>
    (await mail.purgeInbound(ctx, { id })).purged,
});
```

**See also:** [`purgeMessage`](housekeeping.md#purgemessage), [`cleanup`](housekeeping.md#cleanup), [`listUnhandled`](#listunhandled).

## `inboundBody`

```ts
inboundBody(ctx: ActionCtx, id: MessageId): Promise<{ text?: string; html?: string }>;
```

Read the text and HTML of a stored message. It needs an action `ctx`, because only actions can read file storage.

**Parameters:**

- `ctx` (`ActionCtx`), required.
- `id` ([`MessageId`](types.md#messageid)), required. The message id, for example the `messageId` of an `onInbound` message that arrived `bodyByReference`.

**Returns:** `Promise<{ text?: string; html?: string }>`. A part that was never stored, or that [`cleanup`](housekeeping.md#cleanup), [`purgeInbound`](#purgeinbound) or [`purgeMessage`](housekeeping.md#purgemessage) removed, is left out. An id with no message gives an empty object.

**Behaviour:**

- It reads any stored message, inbound or outbound, by its id and does not check a tenant. Reach the id through your own rows for the caller.
- For a small message, the bodies are already on the `onInbound` message; [`get`](sending.md#get) returns URLs for them instead.

**Example:**

```ts
export const readBody = internalAction({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<{ text?: string; html?: string }> =>
    await mail.inboundBody(ctx, id),
});
```

**See also:** [`onInbound`](hooks.md#oninbound), [`InboundForApp`](types.md#inboundforapp), [`get`](sending.md#get).

## `receiveRaw`

```ts
receiveRaw(ctx: ActionCtx, a: { mime: ArrayBuffer; tenant?: string; source: string; verdicts?: Verdicts }): Promise<InboundId>;
```

Hand in a raw RFC 822 message your app already holds. It runs the same pipeline as mail that arrives through a provider. It needs an action `ctx`.

**Parameters:**

- `ctx` (`ActionCtx`), required.
- `a` (object), required:
  - `mime` (`ArrayBuffer`), required. The raw message.
  - `tenant` (`string`), optional. Defaults to the [`tenant`](email-client.md#tenant) option.
  - `source` (`string`), required. A label you choose for where the message came from. It is stored on the inbound row and returned as `source` by [`listUnhandled`](#listunhandled).
  - `verdicts` ([`Verdicts`](types.md#verdicts)), optional. SPF, DKIM, DMARC, spam and virus results your own router computed. When omitted, the verdicts are read from a trusted `Authentication-Results` header (see [`trustedAuthServIds`](email-client.md#trustedauthservids)), or none are recorded.

**Returns:** `Promise<InboundId>`, the id of the new inbound row ([`InboundId`](types.md#inboundid)), as soon as the bytes are stored. Parsing, storing the message and calling `onInbound` happen afterwards in the background; a failure there is recorded on the row, not thrown.

**Errors:**

- `receiveRaw can take `, and then how many bytes of mail: `mime` is larger than Convex passes to a function: 16 MiB, less what the other arguments take, which is mostly your `Email` options. The message ends with the mail's own size. Nothing is stored then. See [Mail over 16 MiB](../inbound.md) for what to do.

**Behaviour:**

- The bytes are stored first, because processing reads them back. They are deleted afterwards unless [`keepRawMime`](email-client.md#keeprawmime) is `true`.
- It is never rate limited; see [`inboundFetchRate`](email-client.md#inboundfetchrate).
- Every call stores a new row. A raw row has no provider id, so a repeat call is not a no-op the way a repeated provider notification is; during processing, a message that is [the same mail](../inbound.md) as one already stored is marked `handled` with the note `duplicate of a stored message with the same Message-ID`, and is not stored again. That holds whoever the stored one was delivered to, because a raw message doesn't say. The same `Message-ID`, sender and content aren't enough: the headers your app goes by have to be the same too, and the stored message verified as well. So a message handed in with a DMARC pass is stored and handed to `onInbound` although the same one was handed in before without verdicts.
- `deliveredTo` is absent on messages handed in this way.
- Call it only from your own authenticated route or function, the one that actually receives the raw message.

**Example:**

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

**See also:** [`onInbound`](hooks.md#oninbound), [`InboundForApp`](types.md#inboundforapp), [`listUnhandled`](#listunhandled).

## `readMessageIds`

```ts
readMessageIds(headers: { name: string; value: string }[]): { mailId?: string; citedIds?: string[]; citedIdsCut?: true };
```

Read a mail's own Message-ID and the ids it cites from its headers, as the component does for the `mailId`, `citedIds` and `citedIdsCut` of [`InboundForApp`](types.md#inboundforapp). Use it for mail that your app stored before it got those fields. It is a plain function that the package exports, not a method of `Email`: it takes no `ctx`, and runs in a query or a mutation too.

**Parameters:**

- `headers` (`{ name: string; value: string }[]`), required. The mail's headers, such as the `headers` of an `onInbound` message. It reads the first `Message-ID` and every `In-Reply-To` and `References`, and the people in `From`, `To`, `Cc` and `Reply-To`, whose addresses are no ids in an `In-Reply-To` that says more. If all you kept is one id, pass it as a header: `readMessageIds([{ name: "Message-ID", value: id }]).mailId` is the form to compare it in. That works for the `rfcMessageId` of [`get`](sending.md#get) as well.

**Returns:** an object with what there is to say:

- `mailId` (`string`), optional: absent when there is no `Message-ID`, or one over 512 bytes. In the hook, such a mail has the id that it is stored under.
- `citedIds` (`string[]`), optional: each id once, nearest first. Absent when there are none.
- `citedIdsCut` (`true`), optional: ids were left out by the limits, or a header has 8 KiB or more, so that it may have been cut when it was stored.

**Behaviour:**

- The `headers` of an `onInbound` message are cut to fit its limits, and `truncated` is set then. The hook's own fields are read before that, so prefer them where you have them.

**Since:** 0.3.0.

**See also:** [What a mail answers](../inbound.md), [`InboundForApp`](types.md#inboundforapp).

## Attachment downloads

[`attachmentUrl`](sending.md#attachmenturl) has one entry, on the Sending page. It takes the id of an inbound or an outbound attachment, from the `attachments` of a [`MessageView`](types.md#messageview) or of an `onInbound` message.
