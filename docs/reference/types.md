# Types and validators

The types and validators the package exports, from `@sayedhfatimi/convex-email`. The methods that take and return them are in [Sending](sending.md), [Inbound](inbound.md) and the other reference pages.

## `SendInput`

```ts
export type SendInput = {
  from: string;
  to: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  replyTo?: string | string[];
  subject: string;
  html?: string;
  text?: string;
  attachments?: AttachmentId[];
  /** A component message id or an RFC Message-ID. */
  inReplyTo?: string;
  /** Unsubscribe category; adds List-Unsubscribe headers. */
  category?: string;
  tenant?: string;
  stream?: Stream;
  tags?: Record<string, string>;
  headers?: { name: string; value: string }[];
  idempotencyKey?: string;
};
```

The argument of [`send`](sending.md#send). Each field is documented there, under `msg`, with its rules and defaults.

**See also:** [`send`](sending.md#send), [`Stream`](#stream), [`AttachmentId`](#attachmentid).

## `ForwardInput`

```ts
export type ForwardInput = {
  /** The component message id of an inbound message. */
  inbound: MessageId;
  from: string;
  to: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  /**
   * Defaults to the original's Reply-To, else its From; invalid addresses
   * are dropped, and it is left unset when none is valid.
   */
  replyTo?: string | string[];
  /** Defaults to "Fwd: " + the original subject. */
  subject?: string;
  /** Your own words, placed above the forwarded message. */
  note?: { text?: string; html?: string };
  /**
   * Defaults to true; files past the provider's limits, or of a type it
   * refuses, are left off and listed in the body.
   */
  attachments?: boolean;
  /** Unsubscribe category; adds List-Unsubscribe headers. */
  category?: string;
  tags?: Record<string, string>;
  tenant?: string;
  idempotencyKey?: string;
  stream?: Stream;
};
```

The argument of [`forward`](sending.md#forward). Each field is documented there, under `f`, with its rules and defaults.

**Since:** 0.1.5.

**See also:** [`forward`](sending.md#forward), [`MessageId`](#messageid), [`Stream`](#stream).

## `EmailOptions`

```ts
export type EmailOptions = {
  /** Every provider this deployment talks to. */
  providers: ProviderName[];
  /**
   * The provider that sends new mail. Receiving doesn't depend on it: send on
   * one provider while the other receives, or change it to move sending.
   */
  sendVia: ProviderName;
  /** App function returning the credentials for `{ provider, tenant, purpose }`. */
  credentials: FunctionReference<
    "action",
    "internal",
    {
      provider: ProviderName | null;
      tenant: string | null;
      purpose: CredentialPurpose;
    },
    ResendCredentials | SesCredentials | UnsubscribeCredentials
  >;
  onInbound?: FunctionReference<
    "mutation",
    "internal",
    InboundForApp,
    { handled: boolean; note?: string }
  >;
  /**
   * Called when an inbound mail ends `failed`: it couldn't be taken in, and
   * isn't tried again by itself. Runs in the transaction that ends it, so each
   * time it does is told once. If it throws, the mail is `failed` all the same.
   */
  onInboundFailed?: FunctionReference<
    "mutation",
    "internal",
    InboundFailedForApp,
    null
  >;
  onEvent?: FunctionReference<"mutation", "internal", EventForApp, null>;
  /**
   * Called, through a queue, when a recipient's one-click unsubscribe stores a
   * new opt-out. Not called for `unsubscribes.set`, for a repeat POST, or for
   * opt-outs stored before it was configured.
   */
  onUnsubscribe?: FunctionReference<
    "mutation",
    "internal",
    UnsubscribeForApp,
    null
  >;
  /** Default `true`: only allowlisted recipients are really sent to. */
  testMode?: boolean;
  testAllowlist?: string[];
  /** Default tenant for calls that do not pass one. */
  tenant?: string;
  resend?: { ownDomains: string[] };
  unsubscribe?: { url: string; mailto?: string };
  keepRawMime?: boolean;
  messageIdDomain?: string;
  /** `Authentication-Results` authserv-ids to trust for inbound verdicts. */
  trustedAuthServIds?: string[];
  /**
   * How fast inbound mail is fetched from each provider; `false` turns the
   * limit off. Defaults: Resend `{ perSecond: 1 }`, SES none. Fetches past
   * the budget wait for their slot; none are dropped.
   */
  inboundFetchRate?: RuntimeConfig["inboundFetchRate"];
};
```

The second argument of the [`Email`](email-client.md#email) constructor, and the type of its public `options` field. Every key is documented, with its default, in [Constructor options](email-client.md#constructor-options). `RuntimeConfig` is not exported: `inboundFetchRate` is `{ resend?: FetchRate | false; ses?: FetchRate | false }`.

**See also:** [`Email`](email-client.md#email), [Constructor options](email-client.md#constructor-options).

## `MessageView`

```ts
export type MessageView = NonNullable<
  FunctionReturnType<ComponentApi["queries"]["get"]>
>;
```

A message with its attachments and delivery events, as returned by [`get`](sending.md#get). It is derived from the component's `get` query, whose return validator defines these fields:

- `id` (`string`): the message id, a [`MessageId`](#messageid).
- `direction` (`"outbound" | "inbound"`).
- `provider` ([`ProviderName`](#providername) or `"raw"`): `"raw"` for mail stored by `receiveRaw`.
- `tenant` (`string`), optional.
- `stream` ([`Stream`](#stream)).
- `from` (`string`), `to`, `cc`, `bcc` and `replyTo` (`string[]`), `subject` (`string`).
- `status` ([`MessageStatus`](#messagestatus)).
- `category` (`string`), optional: the unsubscribe category.
- `tags` (`Record<string, string>`).
- `rfcMessageId` (`string`): the RFC `Message-ID`.
- `inReplyTo` (`string`), optional: the Message-ID in `In-Reply-To`. On received mail it can be several, with a space between them, when the header has more than one.
- `threadId` (`string`).
- `error` (`string`), optional: the stored error of a message with the status `failed`.
- `suppressedRecipients` (`string[]`): recipients dropped when the message was stored.
- `verdicts` ([`Verdicts`](#verdicts)), optional: for inbound mail.
- `htmlUrl` and `textUrl` (`string | null`): Convex storage URLs for the bodies (treat them as secrets, see [`get`](sending.md#get)), `null` when the body was not stored or has been removed by `cleanup`.
- `bodiesPurged` (`boolean`): `true` once `cleanup` has removed the bodies.
- `truncated` (`boolean`).
- `malformedHeaders` (`true`), optional: inbound only; the header block isn't written as the standard says, so don't take the sender for proved. Absent when nothing was found, for mail stored before 0.3.0, and for Resend, unless a `From` was too much for the limits. See [Malformed headers](../inbound.md).
- `textFromHtml` (`boolean`): inbound only; the text was derived from the HTML because the sender sent no text part, or one in which nothing shows.
- `forwardOf` ([`MessageId`](#messageid)), optional: outbound only; the inbound message this forwards.
- `deliveryAmbiguous` (`boolean`): outbound only; an attempt got no provider answer, or its delivery job ended without a recorded outcome, so the message may have been delivered.
- `tenantAdopted` (`boolean`): inbound only; the tenant was taken from the outbound message it answers.
- `attachments`: an array of `{ id, filename, contentType, size, contentId?, disposition }`. `id` is an [`AttachmentId`](#attachmentid), `size` is in bytes and `disposition` is `"attachment"` or `"inline"`.
- `events`: an array of `{ type, bounceType?, at, detail? }`, oldest first. `type` is an [`EventType`](#eventtype), `bounceType` is `"hard"`, `"soft"` or `"undetermined"`, and `at` is epoch milliseconds.
- `createdAt` and `updatedAt` (`number`): epoch milliseconds.

**Since:** `malformedHeaders` since 0.3.0. The `returns` of a function of yours that returns the whole view has to take it as optional from that version: without it, the function throws for every message that carries it.

**See also:** [`get`](sending.md#get), [`MessageStatus`](#messagestatus), [`EventType`](#eventtype).

## `InboundView`

```ts
export type InboundView = FunctionReturnType<
  ComponentApi["inbound"]["listUnhandled"]
>[number];
```

One inbound row that the app did not handle, as returned by [`listUnhandled`](inbound.md#listunhandled). It is derived from the component's `listUnhandled` query, whose return validator defines these fields:

- `id` (`string`): the id of the inbound row, an [`InboundId`](#inboundid).
- `provider` ([`ProviderName`](#providername) or `"raw"`).
- `providerId` (`string`), optional: the provider's id for the message.
- `tenant` (`string`), optional.
- `source` (`string`), optional: the label passed to [`receiveRaw`](inbound.md#receiveraw); absent for provider mail.
- `state` (`"received" | "fetched" | "handled" | "unhandled" | "failed"`): see [Inbound](inbound.md) for what each state means.
- `receivedAt` (`number`): epoch milliseconds, not always a whole number. With `id`, it is the [`listUnhandled`](inbound.md#listunhandled) paging cursor `after`: pass both back unchanged.
- `messageId` ([`MessageId`](#messageid)), optional: set once the message is stored.
- `from` (`string`) and `subject` (`string`), optional: those of the stored message.
- `failure` (`string`), optional: why processing failed.
- `appNote` (`string`), optional: the note your `onInbound` returned, or the component's own note.

**See also:** [`listUnhandled`](inbound.md#listunhandled), [`retryInbound`](inbound.md#retryinbound), [`InboundId`](#inboundid).

## `MessageStatus`

```ts
export type MessageStatus =
  | "received"
  | "queued"
  | "test"
  | "suppressed"
  | "sending"
  | "sent"
  | "delivery_delayed"
  | "delivered"
  | "bounced"
  | "complained"
  | "failed"
  | "rejected";
```

Where a message is in its life. An inbound message has the status `received`. An outbound message starts as `queued`, `test` (test mode kept it from being sent) or `suppressed` (no To recipient was left), then moves to `sending` and `sent` as the component delivers it, or to `failed` when delivery gives up. The provider's events then move it to `delivery_delayed`, `delivered`, `bounced`, `complained` or `rejected`.

A status only moves to a later one: an event that arrives out of order cannot undo a later status. The order, earliest first, is `queued`, `sending`, `sent`, `delivery_delayed`, `delivered`, then `bounced`, `failed` and `rejected` together, then `complained`. `received`, `test` and `suppressed` never change on a provider event.

**See also:** [`status`](sending.md#status), [`MessageView`](#messageview), [`EventType`](#eventtype).

## `InboundForApp`

```ts
export type InboundForApp = {
  messageId: string;
  tenant?: string;
  provider: ProviderName | "raw";
  from: Addr;
  to: Addr[];
  cc: Addr[];
  /**
   * The addresses the provider delivered this message to (SES: the envelope
   * recipients; Resend: `received_for`, or the headers when it has none,
   * only addresses at your `ownDomains`, so it can be empty when the mail
   * was delivered to none of them), lower-cased. Can name Bcc'd addresses:
   * show a tenant only its own. A mail that is delivered again for more
   * addresses is another message, which names only those new to it. Absent
   * for `receiveRaw`.
   */
  deliveredTo?: string[];
  /**
   * Set when this message was delivered to an address that `deliveredTo` leaves
   * out: it has at most 500, and none over 320 characters. Not known for an
   * address that a version before 0.3.0 left out of a later delivery.
   */
  deliveredToCut?: true;
  /**
   * The `messageId`s of the other stored messages that are this same mail,
   * delivered in deliveries of their own, oldest first, at most 50. One that
   * differs in anything an app goes by (its Reply-To, say) isn't listed, nor
   * one that is verified worse than this message, unless it passed DMARC.
   * Absent when there are none. Read in the transaction of the `onInbound`
   * call.
   */
  copies?: string[];
  subject: string;
  /**
   * Present whenever the message had any body: the sender's text part, or,
   * for HTML-only mail, plain text derived from the cleaned `html`.
   */
  text?: string;
  /** True when `text` was derived from the HTML (the sender sent no text that shows). */
  textFromHtml?: true;
  html?: string;
  /** True when text + html were over 256 KiB: read them with the client's `inboundBody`. */
  bodyByReference: boolean;
  hasRemoteImages: boolean;
  attachments: {
    id: string;
    filename: string;
    contentType: string;
    size: number;
  }[];
  verdicts: Verdicts;
  threadId: string;
  /**
   * True when sender-controlled content was cut to fit storage limits, or
   * HTML was left out: all of it, as it couldn't be cleaned, or tags too deep
   * in one another.
   */
  truncated?: boolean;
  /**
   * Set when the message's own header block isn't written as the standard
   * says, so another program may have read other headers in it, another `From`
   * too, than you get here: don't take the sender for proved. Absent when
   * nothing was found and for mail stored before 0.3.0. Resend doesn't hand
   * over the raw headers: there it is set only for a `From` that was dropped or
   * cut to fit the limits, as it is for any provider.
   */
  malformedHeaders?: true;
  /**
   * Set when the message arrived with no tenant (an account-level route and
   * no default tenant) and took `tenant` from the outbound message it
   * answers, because the sender was one of that message's recipients.
   */
  tenantAdopted?: true;
  /**
   * The outbound message this answers, always one in this message's own
   * thread. `senderWasRecipient` is true when the inbound From is one of
   * that message's recipients; a reply from anyone else merely quotes our
   * Message-ID, so the app decides whether to trust it.
   */
  parent?: {
    messageId: string;
    /** Always the message's own `threadId`. */
    threadId: string;
    tags: Record<string, string>;
    senderWasRecipient: boolean;
  };
  /**
   * The mail's own Message-ID, in the one form in which `citedIds` has ids too:
   * `<…>`, without white space, comments or encoding, however a mail program
   * wrote it. So to tell whether a mail cites another, compare the strings, or
   * hashes of them. A mail without one, or with one over 512 bytes, has the id it
   * is stored under, which your own answers to it cite. Absent only in a call
   * that an earlier version queued.
   */
  mailId?: string;
  /**
   * One string for each mail, the same for every delivery of it in a tenant: a
   * hash of all that is compared to tell whether two messages are the same mail,
   * without the verdicts. So a forged copy word for word has the same key: look
   * at `verdicts` too. Where the component can't tell, the key is this message's
   * own. Absent only in a call that an earlier version queued.
   */
  mailKey?: string;
  /**
   * Every id in the mail's In-Reply-To and References, in the form of `mailId`,
   * each once, nearest first: In-Reply-To before References, each from its end.
   * Anyone can cite any id, so this says nothing about who wrote the mail.
   * Absent when there are none.
   */
  citedIds?: string[];
  /**
   * Set when ids were left out of `citedIds`: only the last 10 of In-Reply-To
   * and the first and the last 49 of References are kept, and none over 512 bytes.
   * Never set for mail stored before 0.3.0.
   */
  citedIdsCut?: true;
  /**
   * Your own sent messages among `citedIds`, in this message's tenant, nearest
   * first. `parent` is one of them when there is one, unless `citedSentCut` is
   * set; the others can be in other threads, so look at `threadId`. As in
   * `parent`, don't trust `tags` unless `senderWasRecipient` is true. Absent when
   * there are none.
   */
  citedSent?: {
    messageId: string;
    threadId: string;
    tags: Record<string, string>;
    senderWasRecipient: boolean;
  }[];
  /**
   * Set when `citedSent` may not be complete, because the limit on what is read
   * or handed over for one mail was reached.
   */
  citedSentCut?: true;
  /**
   * Your own sent message whose Message-ID this mail has as its own, in this
   * message's tenant: most likely that message came back to you, as somebody
   * redirected it or a list passed it on. Anyone who knows the id can write it,
   * so it is a hint and no proof. As in `parent`, `senderWasRecipient` is about
   * the `From` of this mail, which is your own address when it came back as it
   * was. Of mail without a tenant it names your messages without one, and if
   * several customers share those, another customer's too. Absent when there is
   * none.
   */
  ownSent?: {
    messageId: string;
    threadId: string;
    tags: Record<string, string>;
    senderWasRecipient: boolean;
  };
  headers: { name: string; value: string }[];
};
```

`Addr` is `{ address: string; name?: string }`; the package does not export it.

What your `onInbound` handler receives for each stored inbound message. Declare the handler's `args` as [`vInboundForApp`](#vinboundforapp).

**Since:** `deliveredTo` and `parent.threadId` since 0.1.5, `copies`, `malformedHeaders`, `mailId`, `mailKey`, `citedIds`, `citedIdsCut`, `citedSent`, `citedSentCut`, `ownSent` and `deliveredToCut` since 0.3.0.

**See also:** [`onInbound`](hooks.md#oninbound), [`vInboundForApp`](#vinboundforapp), [`Verdicts`](#verdicts), [`readMessageIds`](inbound.md#readmessageids).

## `InboundFailedForApp`

```ts
export type InboundFailedForApp = {
  /** For `retryInbound` and `purgeInbound`: `listUnhandled` has the same. */
  id: string;
  /** As on the notification: a mail takes another only once it is stored. */
  tenant?: string;
  provider: ProviderName | "raw";
  /** The provider's id for the mail. Absent for `receiveRaw`. */
  providerId?: string;
  /** What `receiveRaw` was called with. */
  source?: string;
  /**
   * The mail's own Message-ID in the form that `onInbound` has in `mailId`.
   * Absent when the mail has none, or wasn't read and the provider didn't say.
   */
  mailId?: string;
  /** The sender as the provider told it, which proves nothing. */
  from?: string;
  /** The same as `deliveredTo` in `onInbound`. */
  deliveredTo?: string[];
  /** The same as `deliveredToCut` in `onInbound`. */
  deliveredToCut?: true;
  /** When the component got the mail, in epoch milliseconds. */
  receivedAt: number;
  /** How often it was tried, in all. */
  tries: number;
  /** The reason the last time, as `listUnhandled` has it. */
  failure: string;
};
```

What your `onInboundFailed` handler receives each time an inbound mail ends `failed`. Declare the handler's `args` as [`vInboundFailedForApp`](#vinboundfailedforapp). `from` and `deliveredTo` are what the provider's notification said, so they are absent for `receiveRaw`. `from` proves nothing: no check of the sender has been stored for such a mail.

**Since:** 0.3.0.

**See also:** [`onInboundFailed`](hooks.md#oninboundfailed), [`vInboundFailedForApp`](#vinboundfailedforapp), [`InboundView`](#inboundview), [`retryInbound`](inbound.md#retryinbound).

## `EventForApp`

```ts
export type EventForApp = {
  messageId: string;
  type: EventType;
  bounceType?: "hard" | "soft" | "undetermined";
  /** Epoch milliseconds. */
  at: number;
  tags: Record<string, string>;
  /**
   * The message's addresses this event is for, normalised (lower-cased and
   * trimmed, as suppressions store them). Absent when the provider doesn't
   * say which of several recipients it was, or names only addresses the
   * message didn't go to.
   */
  recipients?: string[];
};
```

What your `onEvent` handler receives for each stored delivery event. Declare the handler's `args` as [`vEventForApp`](#veventforapp).

`recipients` lists the message's own addresses (To, Cc and Bcc) that the event is for, in the stored form: lower-cased and trimmed. When the provider names the addresses an event is for, it holds those of them the message went to; an address the message didn't go to is never listed. When the provider doesn't name them, a message with one recipient still gets that address. Otherwise `recipients` is absent: the provider didn't say which of several recipients the event was for, or named only addresses the message didn't go to. It is never an empty array. On SES, bounces, complaints, deliveries and delays name their addresses, and sends, rejections and rendering failures are about every recipient. On Resend, events don't name the affected address, so only a message with one recipient gets `recipients`. A hard bounce or a complaint suppresses exactly the addresses in `recipients`, and nothing when it is absent ([Suppression](../delivery-events.md#suppression)).

**Since:** `recipients` since 0.2.0.

**See also:** [`onEvent`](hooks.md#onevent), [`vEventForApp`](#veventforapp), [`EventType`](#eventtype).

## `UnsubscribeForApp`

```ts
export type UnsubscribeForApp = {
  tenant?: string;
  /** Normalised, as stored. */
  address: string;
  category: string;
  /** When the component stored the opt-out, in epoch milliseconds. */
  at: number;
};
```

What your `onUnsubscribe` handler receives for each new opt-out. Declare the handler's `args` as [`vUnsubscribeForApp`](#vunsubscribeforapp).

**Since:** 0.1.4.

**See also:** [`onUnsubscribe`](hooks.md#onunsubscribe), [`vUnsubscribeForApp`](#vunsubscribeforapp).

## `Verdicts`

```ts
export type Verdicts = {
  spf?: Verdict;
  dkim?: Verdict;
  dmarc?: Verdict;
  spam?: ScanVerdict;
  virus?: ScanVerdict;
};
```

What is known about an inbound message. A result that was not recorded is absent.

- `spf`, `dkim`, `dmarc` (`Verdict`): each is one of `"pass"`, `"fail"`, `"softfail"`, `"neutral"`, `"none"`, `"temperror"` or `"permerror"`.
- `spam`, `virus` (`ScanVerdict`): the provider's scan of the message. Each is one of `"pass"`, `"fail"`, `"gray"` (scanned, but the provider could not tell) or `"processing_failed"` (it could not be scanned). SES reports them when the receipt rule scans mail; Resend does not. Absent means "not known", never "clean".

The package does not export `Verdict` or `ScanVerdict`. `Verdicts` is the type of `verdicts` in [`InboundForApp`](#inboundforapp) and [`MessageView`](#messageview), and of the `verdicts` argument of [`receiveRaw`](inbound.md#receiveraw).

**Since:** 0.3.0 for `spam` and `virus`. A validator or table schema of your own that lists the fields of `verdicts` has to take both as optional from that version. That includes the `returns` of a function that returns `verdicts` from [`get`](sending.md#get): without them it throws for every message that carries either. The fields to add are in [`onInbound`](hooks.md#oninbound), under _Since_.

**See also:** [`InboundForApp`](#inboundforapp), [`MessageView`](#messageview).

## `ResendCredentials`

```ts
export type ResendCredentials = {
  provider: "resend";
  apiKey: string;
  webhookSecret: string;
};
```

What your `credentials` function returns for a Resend request.

**See also:** [`CredentialPurpose`](#credentialpurpose), [`SesCredentials`](#sescredentials), [`UnsubscribeCredentials`](#unsubscribecredentials), [Constructor options](email-client.md#constructor-options).

## `SesCredentials`

```ts
export type SesCredentials = {
  provider: "ses";
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  configurationSets: { transactional: string; bulk?: string };
  trustedTopicArns: string[];
  /** S3 buckets `fetchInbound` may read; absent or empty refuses all. */
  inboundBuckets?: string[];
};
```

What your `credentials` function returns for an Amazon SES request.

**See also:** [`CredentialPurpose`](#credentialpurpose), [`ResendCredentials`](#resendcredentials), [`UnsubscribeCredentials`](#unsubscribecredentials).

## `UnsubscribeCredentials`

```ts
export type UnsubscribeCredentials = { unsubscribeSecret: string };
```

What your `credentials` function returns when `purpose` is `"unsubscribe"`.

**See also:** [`CredentialPurpose`](#credentialpurpose), [`ResendCredentials`](#resendcredentials), [`SesCredentials`](#sescredentials).

## `EventType`

```ts
export type EventType =
  | "sent"
  | "delivered"
  | "delivery_delayed"
  | "bounced"
  | "complained"
  | "failed"
  | "rejected";
```

The kind of a delivery event. It is the `type` of an [`EventForApp`](#eventforapp) and of each entry of `events` in a [`MessageView`](#messageview), and each value is also a [`MessageStatus`](#messagestatus).

**See also:** [`EventForApp`](#eventforapp), [`MessageStatus`](#messagestatus).

## `Stream`

```ts
export type Stream = "transactional" | "bulk";
```

The delivery lane of a message. `"transactional"` and `"bulk"` have separate queues, so a bulk send does not delay a transactional one. A message without a `stream` is `"transactional"`.

**See also:** [`SendInput`](#sendinput), [`ForwardInput`](#forwardinput), [`send`](sending.md#send).

## `ProviderName`

```ts
export type ProviderName = "resend" | "ses";
```

An email provider the component can talk to. The validator is [`vProviderName`](#vprovidername).

**See also:** [`vProviderName`](#vprovidername), [`providers`](email-client.md#providers), [`sendVia`](email-client.md#sendvia).

## `CredentialPurpose`

```ts
export type CredentialPurpose =
  | "send"
  | "fetchInbound"
  | "verifyWebhook"
  | "unsubscribe";
```

Why the component is asking your `credentials` function for a credential. The validator is [`vCredentialPurpose`](#vcredentialpurpose).

**See also:** [`vCredentialPurpose`](#vcredentialpurpose), [`ResendCredentials`](#resendcredentials), [`SesCredentials`](#sescredentials), [`UnsubscribeCredentials`](#unsubscribecredentials).

## `FetchRate`

```ts
export type FetchRate = { perSecond: number; burst?: number };
```

A provider fetch budget, used by [`inboundFetchRate`](email-client.md#inboundfetchrate). `perSecond` must be a finite number greater than 0 and `burst` a whole number of at least 1.

**Since:** 0.1.6.

**See also:** [`inboundFetchRate`](email-client.md#inboundfetchrate).

## `MessageId`

```ts
export type MessageId = string;
```

The id of a stored message, as a string. Returned by [`send`](sending.md#send) and [`forward`](sending.md#forward).

**See also:** [`InboundId`](#inboundid), [`AttachmentId`](#attachmentid).

## `AttachmentId`

```ts
export type AttachmentId = string;
```

The id of a stored attachment, as a string. Returned by [`storeAttachment`](sending.md#storeattachment) and [`registerUpload`](sending.md#registerupload).

**See also:** [`MessageId`](#messageid), [`SendInput`](#sendinput).

## `InboundId`

```ts
export type InboundId = string;
```

The id of an inbound row, as a string. Returned by [`receiveRaw`](inbound.md#receiveraw) and taken by [`retryInbound`](inbound.md#retryinbound). It is not the id of the message.

**See also:** [`InboundView`](#inboundview), [`MessageId`](#messageid).

## `vInboundForApp`

A Convex validator (`v.object`) with exactly the fields of [`InboundForApp`](#inboundforapp). Use it as the `args` of your `onInbound` mutation.

**Since:** `deliveredTo` and `parent.threadId` since 0.1.5, `copies`, `malformedHeaders`, `mailId`, `mailKey`, `citedIds`, `citedIdsCut`, `citedSent`, `citedSentCut`, `ownSent` and `deliveredToCut` since 0.3.0.

**See also:** [`InboundForApp`](#inboundforapp), [`onInbound`](hooks.md#oninbound).

## `vInboundFailedForApp`

A Convex validator (`v.object`) with exactly the fields of [`InboundFailedForApp`](#inboundfailedforapp). Use it as the `args` of your `onInboundFailed` mutation.

**Since:** 0.3.0.

**See also:** [`InboundFailedForApp`](#inboundfailedforapp), [`onInboundFailed`](hooks.md#oninboundfailed).

## `vEventForApp`

A Convex validator (`v.object`) with exactly the fields of [`EventForApp`](#eventforapp). Use it as the `args` of your `onEvent` mutation.

**Since:** `recipients` since 0.2.0.

**See also:** [`EventForApp`](#eventforapp), [`onEvent`](hooks.md#onevent).

## `vUnsubscribeForApp`

A Convex validator (`v.object`) with exactly the fields of [`UnsubscribeForApp`](#unsubscribeforapp). Use it as the `args` of your `onUnsubscribe` mutation.

**Since:** 0.1.4.

**See also:** [`UnsubscribeForApp`](#unsubscribeforapp), [`onUnsubscribe`](hooks.md#onunsubscribe).

## `vCredentialPurpose`

A Convex validator (`v.union` of literals) accepting each value of [`CredentialPurpose`](#credentialpurpose). Use it in the `args` of your `credentials` function.

**See also:** [`CredentialPurpose`](#credentialpurpose).

## `vProviderName`

A Convex validator (`v.union` of literals) accepting each value of [`ProviderName`](#providername). Use it in the `args` of your `credentials` function.

**See also:** [`ProviderName`](#providername).
