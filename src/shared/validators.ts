import { type Validator, v } from "convex/values";

export const vProviderName = v.union(v.literal("resend"), v.literal("ses"));
export const vStream = v.union(v.literal("transactional"), v.literal("bulk"));
export const vCredentialPurpose = v.union(
  v.literal("send"),
  v.literal("fetchInbound"),
  v.literal("verifyWebhook"),
  v.literal("unsubscribe"),
);
export const vEventType = v.union(
  v.literal("sent"),
  v.literal("delivered"),
  v.literal("delivery_delayed"),
  v.literal("bounced"),
  v.literal("complained"),
  v.literal("failed"),
  v.literal("rejected"),
);
export const vVerdict = v.union(
  v.literal("pass"),
  v.literal("fail"),
  v.literal("softfail"),
  v.literal("neutral"),
  v.literal("none"),
  v.literal("temperror"),
  v.literal("permerror"),
);
/** A provider's spam or virus scan of inbound mail. */
export const vScanVerdict = v.union(
  v.literal("pass"),
  v.literal("fail"),
  v.literal("gray"),
  v.literal("processing_failed"),
);
export const vVerdicts = v.object({
  spf: v.optional(vVerdict),
  dkim: v.optional(vVerdict),
  dmarc: v.optional(vVerdict),
  spam: v.optional(vScanVerdict),
  virus: v.optional(vScanVerdict),
});
export const vDisposition = v.union(
  v.literal("attachment"),
  v.literal("inline"),
);

export const vResendCredentials = v.object({
  provider: v.literal("resend"),
  apiKey: v.string(),
  webhookSecret: v.string(),
});
export const vSesCredentials = v.object({
  provider: v.literal("ses"),
  region: v.string(),
  accessKeyId: v.string(),
  secretAccessKey: v.string(),
  sessionToken: v.optional(v.string()),
  configurationSets: v.object({
    transactional: v.string(),
    bulk: v.optional(v.string()),
  }),
  trustedTopicArns: v.array(v.string()),
  inboundBuckets: v.optional(v.array(v.string())),
});
export const vUnsubscribeCredentials = v.object({
  unsubscribeSecret: v.string(),
});

export const vCapabilities = v.object({
  tenants: v.boolean(),
  listManagement: v.boolean(),
  inbound: v.boolean(),
  maxMessageBytes: v.number(),
  maxAttachmentBytes: v.number(),
  refusedExtensions: v.array(v.string()),
  events: v.array(vEventType),
});

export const vNormalizedEvent = v.object({
  providerId: v.string(),
  providerEventId: v.string(),
  type: vEventType,
  bounceType: v.optional(
    v.union(v.literal("hard"), v.literal("soft"), v.literal("undetermined")),
  ),
  at: v.number(),
  recipients: v.array(v.string()),
  recipientsNamed: v.boolean(),
  detail: v.optional(v.string()),
  rfcMessageId: v.optional(v.string()),
});

export const vEventForApp = v.object({
  messageId: v.string(),
  type: vEventType,
  bounceType: v.optional(
    v.union(v.literal("hard"), v.literal("soft"), v.literal("undetermined")),
  ),
  at: v.number(),
  tags: v.record(v.string(), v.string()),
  recipients: v.optional(v.array(v.string())),
});

export const vUnsubscribeForApp = v.object({
  tenant: v.optional(v.string()),
  address: v.string(),
  category: v.string(),
  at: v.number(),
});

const vHeaders = v.array(v.object({ name: v.string(), value: v.string() }));

export const vOutboundPayload = v.object({
  from: v.string(),
  to: v.array(v.string()),
  cc: v.array(v.string()),
  bcc: v.array(v.string()),
  replyTo: v.array(v.string()),
  subject: v.string(),
  html: v.optional(v.string()),
  text: v.optional(v.string()),
  headers: vHeaders,
  attachments: v.array(
    v.object({
      filename: v.string(),
      contentType: v.string(),
      content: v.bytes(),
      contentId: v.optional(v.string()),
      disposition: vDisposition,
    }),
  ),
  tenant: v.optional(v.string()),
  stream: vStream,
  tags: v.record(v.string(), v.string()),
});

export const vInboundNotification = v.object({
  providerId: v.string(),
  recipients: v.array(v.string()),
  from: v.optional(v.string()),
  rfcMessageId: v.optional(v.string()),
  location: v.union(
    v.object({ kind: v.literal("resend"), emailId: v.string() }),
    v.object({ kind: v.literal("s3"), bucket: v.string(), key: v.string() }),
  ),
  verdicts: v.optional(vVerdicts),
});

export const vAddr = v.object({
  address: v.string(),
  name: v.optional(v.string()),
});

export const vParsedInbound = v.object({
  messageId: v.optional(v.string()),
  inReplyTo: v.optional(v.string()),
  references: v.array(v.string()),
  from: vAddr,
  to: v.array(vAddr),
  cc: v.array(vAddr),
  replyTo: v.array(vAddr),
  subject: v.string(),
  text: v.optional(v.string()),
  html: v.optional(v.string()),
  headers: vHeaders,
  date: v.optional(v.number()),
  attachments: v.array(
    v.object({
      filename: v.string(),
      contentType: v.string(),
      size: v.number(),
      contentId: v.optional(v.string()),
      disposition: vDisposition,
      content: v.bytes(),
      stored: v.optional(
        v.object({
          storageId: v.string(),
          size: v.number(),
          sha256: v.string(),
        }),
      ),
    }),
  ),
  truncated: v.optional(v.boolean()),
  malformedHeaders: v.optional(v.literal(true)),
  verdicts: v.optional(vVerdicts),
});

/** A message that the app sent, as `onInbound` is told of it. */
const vSentMessage = v.object({
  messageId: v.string(),
  threadId: v.string(),
  tags: v.record(v.string(), v.string()),
  senderWasRecipient: v.boolean(),
});

export const vInboundForApp = v.object({
  messageId: v.string(),
  tenant: v.optional(v.string()),
  provider: v.union(vProviderName, v.literal("raw")),
  from: vAddr,
  to: v.array(vAddr),
  cc: v.array(vAddr),
  deliveredTo: v.optional(v.array(v.string())),
  deliveredToCut: v.optional(v.literal(true)),
  copies: v.optional(v.array(v.string())),
  subject: v.string(),
  text: v.optional(v.string()),
  textFromHtml: v.optional(v.literal(true)),
  html: v.optional(v.string()),
  bodyByReference: v.boolean(),
  hasRemoteImages: v.boolean(),
  attachments: v.array(
    v.object({
      id: v.string(),
      filename: v.string(),
      contentType: v.string(),
      size: v.number(),
    }),
  ),
  verdicts: vVerdicts,
  threadId: v.string(),
  truncated: v.optional(v.boolean()),
  malformedHeaders: v.optional(v.literal(true)),
  tenantAdopted: v.optional(v.literal(true)),
  parent: v.optional(vSentMessage),
  mailId: v.optional(v.string()),
  mailKey: v.optional(v.string()),
  citedIds: v.optional(v.array(v.string())),
  citedIdsCut: v.optional(v.literal(true)),
  citedSent: v.optional(v.array(vSentMessage)),
  citedSentCut: v.optional(v.literal(true)),
  ownSent: v.optional(vSentMessage),
  headers: vHeaders,
});

export const vInboundFailedForApp = v.object({
  id: v.string(),
  tenant: v.optional(v.string()),
  provider: v.union(vProviderName, v.literal("raw")),
  providerId: v.optional(v.string()),
  source: v.optional(v.string()),
  mailId: v.optional(v.string()),
  from: v.optional(v.string()),
  deliveredTo: v.optional(v.array(v.string())),
  deliveredToCut: v.optional(v.literal(true)),
  receivedAt: v.number(),
  tries: v.number(),
  failure: v.string(),
});

export const vSendResult = v.union(
  v.object({
    ok: v.literal(true),
    providerId: v.string(),
    rfcMessageId: v.optional(v.string()),
  }),
  v.object({
    ok: v.literal(false),
    retryable: v.boolean(),
    error: v.string(),
    ambiguous: v.optional(v.literal(true)),
  }),
);

export const vWebhookRequest = v.object({
  headers: v.record(v.string(), v.string()),
  body: v.string(),
  tenant: v.optional(v.string()),
});

// `v.any()` infers `any`; the public type says `unknown`. Same runtime check.
const vUnknown = v.any() as unknown as Validator<unknown, "required", string>;

export const vVerifyResult = v.union(
  v.object({ ok: v.literal(true), payload: vUnknown, deliveryId: v.string() }),
  v.object({
    ok: v.literal(true),
    handled: v.literal(true),
    status: v.number(),
  }),
  v.object({
    ok: v.literal(false),
    status: v.union(v.literal(401), v.literal(400)),
    reason: v.string(),
  }),
);

export const vParsedWebhook = v.object({
  events: v.array(vNormalizedEvent),
  inbound: v.array(vInboundNotification),
  ignored: v.number(),
});

export const vAdapterOptions = v.object({
  resend: v.optional(v.object({ ownDomains: v.array(v.string()) })),
});

export const vMessageStatus = v.union(
  v.literal("received"),
  v.literal("queued"),
  v.literal("test"),
  v.literal("suppressed"),
  v.literal("sending"),
  v.literal("sent"),
  v.literal("delivery_delayed"),
  v.literal("delivered"),
  v.literal("bounced"),
  v.literal("complained"),
  v.literal("failed"),
  v.literal("rejected"),
);

export const vFetchRate = v.union(
  v.object({ perSecond: v.number(), burst: v.optional(v.number()) }),
  v.literal(false),
);

export const vInboundFetchRate = v.object({
  resend: v.optional(vFetchRate),
  ses: v.optional(vFetchRate),
});

export const vRuntimeConfig = v.object({
  providers: v.array(vProviderName),
  sendVia: vProviderName,
  credentialsHandle: v.string(),
  onInboundHandle: v.optional(v.string()),
  onInboundFailedHandle: v.optional(v.string()),
  onEventHandle: v.optional(v.string()),
  onUnsubscribeHandle: v.optional(v.string()),
  testMode: v.boolean(),
  testAllowlist: v.array(v.string()),
  defaultTenant: v.optional(v.string()),
  adapterOptions: vAdapterOptions,
  unsubscribe: v.optional(
    v.object({ url: v.string(), mailto: v.optional(v.string()) }),
  ),
  keepRawMime: v.boolean(),
  messageIdDomain: v.optional(v.string()),
  trustedAuthServIds: v.optional(v.array(v.string())),
  inboundFetchRate: v.optional(vInboundFetchRate),
});
