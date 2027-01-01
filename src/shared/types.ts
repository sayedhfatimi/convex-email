import type { Verdict } from "./authResults.js";

export type ProviderName = "resend" | "ses";
export type Stream = "transactional" | "bulk";
export type CredentialPurpose =
  | "send"
  | "fetchInbound"
  | "verifyWebhook"
  | "unsubscribe";

export type ResendCredentials = {
  provider: "resend";
  apiKey: string;
  webhookSecret: string;
};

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

export type UnsubscribeCredentials = { unsubscribeSecret: string };

export type EventType =
  | "sent"
  | "delivered"
  | "delivery_delayed"
  | "bounced"
  | "complained"
  | "failed"
  | "rejected";

export type Capabilities = {
  tenants: boolean;
  listManagement: boolean;
  inbound: boolean;
  maxMessageBytes: number;
  maxAttachmentBytes: number;
  /**
   * File extensions (lower-case, with the dot) the provider refuses as
   * attachments, from its own documentation. A forward leaves such files off.
   */
  refusedExtensions: string[];
  events: EventType[];
};

export type NormalizedEvent = {
  providerId: string;
  providerEventId: string;
  type: EventType;
  bounceType?: "hard" | "soft" | "undetermined";
  /** Epoch milliseconds. */
  at: number;
  recipients: string[];
  /**
   * True when `recipients` are the addresses this event is for; false when
   * they are only the message's recipients (the provider doesn't say which).
   */
  recipientsNamed: boolean;
  detail?: string;
  rfcMessageId?: string;
};

/** What the app's `onEvent` handler receives for each stored delivery event. */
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

/** What the app's `onUnsubscribe` handler receives for each new opt-out. */
export type UnsubscribeForApp = {
  tenant?: string;
  /** Normalised, as stored. */
  address: string;
  category: string;
  /** When the component stored the opt-out, in epoch milliseconds. */
  at: number;
};

export type OutboundPayload = {
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  replyTo: string[];
  subject: string;
  html?: string;
  text?: string;
  headers: { name: string; value: string }[];
  attachments: {
    filename: string;
    contentType: string;
    content: ArrayBuffer;
    contentId?: string;
    disposition: "attachment" | "inline";
  }[];
  tenant?: string;
  stream: Stream;
  tags: Record<string, string>;
};

/**
 * `rfcMessageId` is set when the provider chose the Message-ID (SES does).
 * `ambiguous` marks a failure with no definite answer from the provider (a
 * network error, a timeout, a 2xx without an id): it may have the message.
 */
export type SendResult =
  | { ok: true; providerId: string; rfcMessageId?: string }
  | { ok: false; retryable: boolean; error: string; ambiguous?: true };

export type WebhookRequest = {
  headers: Record<string, string>;
  body: string;
  tenant?: string;
};

/** The `handled` branch is for SNS subscription confirmation. */
export type VerifyResult =
  | { ok: true; payload: unknown; deliveryId: string }
  | { ok: true; handled: true; status: number }
  | { ok: false; status: 401 | 400; reason: string };

/**
 * A provider's spam or virus scan. `gray`: scanned, but the provider could not
 * tell. `processing_failed`: it could not scan the message.
 */
export type ScanVerdict = "pass" | "fail" | "gray" | "processing_failed";

/** What is known about an inbound message; a result nobody reported is absent. */
export type Verdicts = {
  spf?: Verdict;
  dkim?: Verdict;
  dmarc?: Verdict;
  spam?: ScanVerdict;
  virus?: ScanVerdict;
};

export type InboundNotification = {
  providerId: string;
  /**
   * Delivery recipients: SES envelope recipients; on Resend, `received_for`
   * (else the headers), only addresses at your `ownDomains`, so it can be
   * empty when the mail was delivered to none of them.
   */
  recipients: string[];
  from?: string;
  /** The mail's Message-ID, as the provider told it. */
  rfcMessageId?: string;
  location:
    | { kind: "resend"; emailId: string }
    | { kind: "s3"; bucket: string; key: string };
  verdicts?: Verdicts;
};

export type ParsedWebhook = {
  events: NormalizedEvent[];
  inbound: InboundNotification[];
  ignored: number;
};

export type Addr = { address: string; name?: string };

export type ParsedAttachment = {
  filename: string;
  contentType: string;
  size: number;
  contentId?: string;
  disposition: "attachment" | "inline";
  content: ArrayBuffer;
  /**
   * Set when the bytes are in file storage already, as those of a large mail
   * are: `content` is empty then. `sha256` is in hexadecimal digits.
   */
  stored?: { storageId: string; size: number; sha256: string };
};

export type ParsedInbound = {
  messageId?: string;
  inReplyTo?: string;
  references: string[];
  from: Addr;
  to: Addr[];
  cc: Addr[];
  replyTo: Addr[];
  subject: string;
  text?: string;
  html?: string;
  headers: { name: string; value: string }[];
  /** Epoch milliseconds. */
  date?: number;
  attachments: ParsedAttachment[];
  /** True when the adapter skipped content (attachment caps, size limits). */
  truncated?: boolean;
  /**
   * Set when the message's own header block isn't written as the standard
   * says. Only raw MIME can tell: absent for Resend, which sends JSON.
   */
  malformedHeaders?: true;
  /**
   * Verdicts the provider itself reported at fetch time (Resend's Receiving
   * API). They rank with a notification's verdicts: above any
   * Authentication-Results header.
   */
  verdicts?: Verdicts;
};

/** What the app's `onInbound` handler receives for each stored inbound message. */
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

/**
 * What the app's `onInboundFailed` handler receives for each inbound mail that
 * ended `failed`.
 */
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

export type AdapterOptions = { resend?: { ownDomains: string[] } };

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

/**
 * A provider fetch budget: `perSecond` fetches a second on average, with up to
 * `burst` (default 1) at once.
 */
export type FetchRate = { perSecond: number; burst?: number };

/**
 * Per-call runtime configuration the client passes to the component. It never
 * carries credentials: those come from the `credentialsHandle` callback.
 * Function handles are strings.
 */
export type RuntimeConfig = {
  providers: ProviderName[];
  sendVia: ProviderName;
  credentialsHandle: string;
  onInboundHandle?: string;
  onInboundFailedHandle?: string;
  onEventHandle?: string;
  onUnsubscribeHandle?: string;
  testMode: boolean;
  testAllowlist: string[];
  defaultTenant?: string;
  adapterOptions: AdapterOptions;
  unsubscribe?: { url: string; mailto?: string };
  keepRawMime: boolean;
  messageIdDomain?: string;
  /**
   * `Authentication-Results` authserv-ids this deployment trusts (the host
   * that added the header). Without a match no header verdicts are recorded.
   */
  trustedAuthServIds?: string[];
  /** Inbound fetch budget per provider; `false` turns it off. */
  inboundFetchRate?: {
    resend?: FetchRate | false;
    ses?: FetchRate | false;
  };
};
