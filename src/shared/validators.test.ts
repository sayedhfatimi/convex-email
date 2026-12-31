import type { Infer } from "convex/values";
import { validate } from "convex-helpers/validators";
import { describe, expect, it } from "vitest";
import type { Verdict } from "./authResults.js";
import type {
  AdapterOptions,
  Addr,
  Capabilities,
  CredentialPurpose,
  EventForApp,
  EventType,
  FetchRate,
  InboundForApp,
  InboundNotification,
  MessageStatus,
  NormalizedEvent,
  OutboundPayload,
  ParsedInbound,
  ParsedWebhook,
  ProviderName,
  ResendCredentials,
  RuntimeConfig,
  ScanVerdict,
  SendResult,
  SesCredentials,
  Stream,
  UnsubscribeCredentials,
  UnsubscribeForApp,
  Verdicts,
  VerifyResult,
  WebhookRequest,
} from "./types.js";
import {
  type vAdapterOptions,
  type vAddr,
  vCapabilities,
  type vCredentialPurpose,
  vEventForApp,
  type vEventType,
  type vFetchRate,
  type vInboundForApp,
  vInboundNotification,
  type vMessageStatus,
  vNormalizedEvent,
  vOutboundPayload,
  vParsedInbound,
  vParsedWebhook,
  type vProviderName,
  type vResendCredentials,
  vRuntimeConfig,
  type vScanVerdict,
  vSendResult,
  vSesCredentials,
  type vStream,
  type vUnsubscribeCredentials,
  type vUnsubscribeForApp,
  type vVerdict,
  vVerdicts,
  vVerifyResult,
  vWebhookRequest,
} from "./validators.js";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
type Expect<T extends true> = T;

// Compile-time drift guards: each validator must infer exactly its type.
type _TypeChecks = [
  Expect<Equal<Infer<typeof vProviderName>, ProviderName>>,
  Expect<Equal<Infer<typeof vStream>, Stream>>,
  Expect<Equal<Infer<typeof vCredentialPurpose>, CredentialPurpose>>,
  Expect<Equal<Infer<typeof vEventType>, EventType>>,
  Expect<Equal<Infer<typeof vVerdict>, Verdict>>,
  Expect<Equal<Infer<typeof vScanVerdict>, ScanVerdict>>,
  Expect<Equal<Infer<typeof vVerdicts>, Verdicts>>,
  Expect<Equal<Infer<typeof vResendCredentials>, ResendCredentials>>,
  Expect<Equal<Infer<typeof vSesCredentials>, SesCredentials>>,
  Expect<Equal<Infer<typeof vUnsubscribeCredentials>, UnsubscribeCredentials>>,
  Expect<Equal<Infer<typeof vCapabilities>, Capabilities>>,
  Expect<Equal<Infer<typeof vNormalizedEvent>, NormalizedEvent>>,
  Expect<Equal<Infer<typeof vEventForApp>, EventForApp>>,
  Expect<Equal<Infer<typeof vInboundForApp>, InboundForApp>>,
  Expect<Equal<Infer<typeof vUnsubscribeForApp>, UnsubscribeForApp>>,
  Expect<Equal<Infer<typeof vOutboundPayload>, OutboundPayload>>,
  Expect<Equal<Infer<typeof vSendResult>, SendResult>>,
  Expect<Equal<Infer<typeof vWebhookRequest>, WebhookRequest>>,
  Expect<Equal<Infer<typeof vVerifyResult>, VerifyResult>>,
  Expect<Equal<Infer<typeof vInboundNotification>, InboundNotification>>,
  Expect<Equal<Infer<typeof vParsedWebhook>, ParsedWebhook>>,
  Expect<Equal<Infer<typeof vAddr>, Addr>>,
  Expect<Equal<Infer<typeof vParsedInbound>, ParsedInbound>>,
  Expect<Equal<Infer<typeof vAdapterOptions>, AdapterOptions>>,
  Expect<Equal<Infer<typeof vMessageStatus>, MessageStatus>>,
  Expect<Equal<Infer<typeof vRuntimeConfig>, RuntimeConfig>>,
  Expect<Equal<Infer<typeof vFetchRate>, FetchRate | false>>,
];

const outbound = {
  from: "a@x.io",
  to: ["b@y.io"],
  cc: [],
  bcc: [],
  replyTo: [],
  subject: "hi",
  text: "hello",
  headers: [{ name: "X-A", value: "1" }],
  attachments: [
    {
      filename: "a.txt",
      contentType: "text/plain",
      content: new ArrayBuffer(2),
      disposition: "attachment",
    },
  ],
  stream: "transactional",
  tags: { k: "v" },
};

describe("validators", () => {
  it("accepts a valid OutboundPayload", () => {
    expect(validate(vOutboundPayload, outbound)).toBe(true);
  });

  it("rejects an OutboundPayload missing stream", () => {
    const { stream: _stream, ...rest } = outbound;
    expect(validate(vOutboundPayload, rest)).toBe(false);
  });

  it("rejects an unknown stream", () => {
    expect(validate(vOutboundPayload, { ...outbound, stream: "x" })).toBe(
      false,
    );
  });

  it("validates normalized events", () => {
    const ev = {
      providerId: "p",
      providerEventId: "e",
      type: "bounced",
      bounceType: "hard",
      at: 1,
      recipients: ["a@b.io"],
      recipientsNamed: true,
    };
    expect(validate(vNormalizedEvent, ev)).toBe(true);
    const { recipientsNamed: _named, ...unflagged } = ev;
    expect(validate(vNormalizedEvent, unflagged)).toBe(false);
    expect(validate(vNormalizedEvent, { ...ev, type: "opened" })).toBe(false);
  });

  it("validates the event an app receives, with and without recipients", () => {
    const ev = {
      messageId: "m",
      type: "bounced",
      bounceType: "hard",
      at: 1,
      tags: {},
    };
    expect(validate(vEventForApp, ev)).toBe(true);
    expect(validate(vEventForApp, { ...ev, recipients: ["b@x.io"] })).toBe(
      true,
    );
    expect(validate(vEventForApp, { ...ev, recipients: "b@x.io" })).toBe(false);
  });

  it("validates inbound notifications for both locations", () => {
    const base = { providerId: "p", recipients: ["a@b.io"] };
    expect(
      validate(vInboundNotification, {
        ...base,
        location: { kind: "resend", emailId: "e1" },
      }),
    ).toBe(true);
    expect(
      validate(vInboundNotification, {
        ...base,
        location: { kind: "s3", bucket: "b", key: "k" },
        verdicts: { spf: "pass" },
      }),
    ).toBe(true);
    expect(
      validate(vInboundNotification, {
        ...base,
        location: { kind: "s3", bucket: "b" },
      }),
    ).toBe(false);
  });

  it("takes scan results in their own vocabulary only", () => {
    expect(
      validate(vVerdicts, { spam: "gray", virus: "processing_failed" }),
    ).toBe(true);
    expect(validate(vVerdicts, {})).toBe(true);
    expect(validate(vVerdicts, { spam: "neutral" })).toBe(false);
    expect(validate(vVerdicts, { virus: "disabled" })).toBe(false);
    expect(validate(vVerdicts, { spf: "gray" })).toBe(false);
  });

  it("validates capabilities and ses credentials", () => {
    expect(
      validate(vCapabilities, {
        tenants: false,
        listManagement: false,
        inbound: true,
        maxMessageBytes: 1,
        maxAttachmentBytes: 1,
        refusedExtensions: [".exe"],
        events: ["sent"],
      }),
    ).toBe(true);
    expect(
      validate(vSesCredentials, {
        provider: "ses",
        region: "eu-west-1",
        accessKeyId: "a",
        secretAccessKey: "s",
        configurationSets: { transactional: "t" },
        trustedTopicArns: [],
        inboundBuckets: ["inbound"],
      }),
    ).toBe(true);
  });

  it("validates a parsed inbound message", () => {
    expect(
      validate(vParsedInbound, {
        references: [],
        from: { address: "a@b.io" },
        to: [],
        cc: [],
        replyTo: [],
        subject: "s",
        headers: [],
        attachments: [],
      }),
    ).toBe(true);
  });

  it("validates every SendResult branch", () => {
    expect(validate(vSendResult, { ok: true, providerId: "p" })).toBe(true);
    expect(
      validate(vSendResult, { ok: true, providerId: "p", rfcMessageId: "<m>" }),
    ).toBe(true);
    expect(
      validate(vSendResult, { ok: false, retryable: true, error: "429" }),
    ).toBe(true);
    expect(validate(vSendResult, { ok: false, error: "x" })).toBe(false);
  });

  it("validates a RuntimeConfig and rejects stray credential fields", () => {
    const cfg = {
      providers: ["resend"],
      sendVia: "resend",
      credentialsHandle: "h",
      testMode: true,
      testAllowlist: [],
      adapterOptions: {},
      keepRawMime: false,
    };
    expect(validate(vRuntimeConfig, cfg)).toBe(true);
    expect(validate(vRuntimeConfig, { ...cfg, apiKey: "k" })).toBe(false);
  });

  it("validates WebhookRequest", () => {
    expect(validate(vWebhookRequest, { headers: { a: "b" }, body: "{}" })).toBe(
      true,
    );
    expect(
      validate(vWebhookRequest, { headers: {}, body: "", tenant: "t" }),
    ).toBe(true);
    expect(validate(vWebhookRequest, { headers: {} })).toBe(false);
  });

  it("validates every VerifyResult branch", () => {
    expect(
      validate(vVerifyResult, { ok: true, payload: { a: 1 }, deliveryId: "d" }),
    ).toBe(true);
    expect(
      validate(vVerifyResult, { ok: true, handled: true, status: 200 }),
    ).toBe(true);
    expect(
      validate(vVerifyResult, { ok: false, status: 401, reason: "r" }),
    ).toBe(true);
    expect(
      validate(vVerifyResult, { ok: false, status: 400, reason: "r" }),
    ).toBe(true);
    expect(
      validate(vVerifyResult, { ok: false, status: 500, reason: "r" }),
    ).toBe(false);
  });

  it("validates ParsedWebhook", () => {
    expect(
      validate(vParsedWebhook, { events: [], inbound: [], ignored: 0 }),
    ).toBe(true);
    expect(validate(vParsedWebhook, { events: [], inbound: [] })).toBe(false);
  });
});
