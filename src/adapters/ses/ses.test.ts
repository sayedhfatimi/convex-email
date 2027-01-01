import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import bounceFixture from "../../../test/fixtures/ses/bounce.json";
import complaintFixture from "../../../test/fixtures/ses/complaint.json";
import deliveryFixture from "../../../test/fixtures/ses/delivery.json";
import delayFixture from "../../../test/fixtures/ses/delivery-delay.json";
import receivedFixture from "../../../test/fixtures/ses/received.json";
import rejectFixture from "../../../test/fixtures/ses/reject.json";
import renderingFixture from "../../../test/fixtures/ses/rendering-failure.json";
import sendFixture from "../../../test/fixtures/ses/send.json";
import ecCert from "../../../test/fixtures/ses/TEST-ONLY-ec-cert.pem?raw";
import testCert from "../../../test/fixtures/ses/TEST-ONLY-sns-signing-cert.pem?raw";
import testKey from "../../../test/fixtures/ses/TEST-ONLY-sns-signing-key.pem?raw";
import type { OutboundPayload, SesCredentials } from "../../shared/types.js";
import { createFakeKeep } from "../fake.js";
import { getAdapter } from "../index.js";
import { sesAdapter } from "./index.js";
import { sendViaSes } from "./send.js";
import { awsClient } from "./sigv4.js";
import { resetSnsCertCacheForTesting } from "./sns.js";

const keep = createFakeKeep();

const creds: SesCredentials = {
  provider: "ses",
  region: "eu-west-1",
  accessKeyId: "AKIATESTACCESSKEY1234",
  secretAccessKey: "test/secret+access/key/value0123456789abcdef",
  sessionToken: "test-session-token-value-FwoGZXIvYXdzE",
  configurationSets: { transactional: "tx-set", bulk: "bulk-set" },
  trustedTopicArns: ["arn:aws:sns:eu-west-1:123456789012:ses-events"],
  inboundBuckets: ["my-inbound-bucket"],
};
const TOPIC = creds.trustedTopicArns[0] as string;
const CERT_URL =
  "https://sns.eu-west-1.amazonaws.com/SimpleNotificationService-test.pem";
const SUBSCRIBE_URL =
  "https://sns.eu-west-1.amazonaws.com/?Action=ConfirmSubscription&Token=abc";

const payload = (over: Partial<OutboundPayload> = {}): OutboundPayload => ({
  from: "hello@example.com",
  to: ["ada@example.org"],
  cc: [],
  bcc: [],
  replyTo: [],
  subject: "Hi",
  text: "hello",
  headers: [],
  attachments: [],
  stream: "transactional",
  tags: { cx_message: "m123" },
  ...over,
});

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  resetSnsCertCacheForTesting();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const jsonResponse = (body: unknown, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers });

async function lastRequest() {
  const req = fetchMock.mock.calls.at(-1)?.[0] as Request;
  const text = await req.clone().text();
  return {
    url: req.url,
    method: req.method,
    headers: req.headers,
    redirect: req.redirect,
    text,
    json: text ? JSON.parse(text) : undefined,
  };
}

describe("registration", () => {
  test("capabilities", () => {
    expect(sesAdapter.capabilities.maxMessageBytes).toBe(10 * 1024 * 1024);
    expect(sesAdapter.capabilities.maxAttachmentBytes).toBe(10 * 1024 * 1024);
    expect(sesAdapter.capabilities.tenants).toBe(true);
    expect(sesAdapter.capabilities.events).toContain("rejected");
  });

  test("refused attachment types: AWS's documented list", () => {
    const refused = sesAdapter.capabilities.refusedExtensions;
    expect(refused).toHaveLength(90);
    expect(new Set(refused).size).toBe(90);
    for (const ext of refused) expect(ext).toMatch(/^\.[a-z0-9]+$/);
    for (const ext of [".ade", ".exe", ".js", ".vsmacros", ".xnk"]) {
      expect(refused).toContain(ext);
    }
    expect(refused).not.toContain(".pdf");
    expect(refused).not.toContain(".zip");
  });

  test("the real adapter is registered", () => {
    expect(getAdapter("ses")).toBe(sesAdapter);
  });

  test("the AwsClient never retries on its own", () => {
    expect(awsClient(creds, "ses").retries).toBe(0);
    expect(awsClient(creds, "s3").retries).toBe(0);
  });

  test("an invalid region is refused before any URL is built", async () => {
    const bad = { ...creds, region: "evil.com/x" };
    await expect(sesAdapter.send(bad, payload())).rejects.toThrow(
      "invalid SES region",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("send", () => {
  const decodeWords = (value: string) =>
    new TextDecoder().decode(
      Uint8Array.from(
        [...value.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)].flatMap((m) =>
          Array.from(atob(m[1] as string), (c) => c.charCodeAt(0)),
        ),
      ),
    );

  test("a non-ASCII From display name is RFC 2047 encoded", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ MessageId: "id1" }));
    await sesAdapter.send(
      creds,
      payload({ from: '"Zoë Ünïcode" <Zoe@Example.com>' }),
    );
    const from = (await lastRequest()).json.FromEmailAddress as string;
    expect(from).toMatch(
      /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?= <Zoe@Example\.com>$/,
    );
    expect(decodeWords(from)).toBe("Zoë Ünïcode");
  });

  test("a long non-ASCII name becomes several encoded words of at most 75", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ MessageId: "id1" }));
    const name = "日本語のなまえ".repeat(8);
    await sesAdapter.send(creds, payload({ from: `${name} <a@example.com>` }));
    const from = (await lastRequest()).json.FromEmailAddress as string;
    const words = from.replace(/ <a@example\.com>$/, "").split(" ");
    expect(words.length).toBeGreaterThan(1);
    for (const w of words) expect(w.length).toBeLessThanOrEqual(75);
    expect(decodeWords(from)).toBe(name);
  });

  test("an ASCII or bare From is passed as given", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ MessageId: "id1" }));
    await sesAdapter.send(creds, payload({ from: "Ada <ada@example.com>" }));
    expect((await lastRequest()).json.FromEmailAddress).toBe(
      "Ada <ada@example.com>",
    );
    await sesAdapter.send(creds, payload({ from: "ada@example.com" }));
    expect((await lastRequest()).json.FromEmailAddress).toBe("ada@example.com");
  });

  test("posts SESv2 SendEmail with threading headers, no Message-ID, tags", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ MessageId: "0100abc-000000" }));
    const bytes = new TextEncoder().encode("hello bytes");
    const result = await sesAdapter.send(
      creds,
      payload({
        cc: ["c@example.org"],
        bcc: ["b@example.org"],
        replyTo: ["r@example.com"],
        html: "<p>hi</p>",
        headers: [
          { name: "In-Reply-To", value: "<a@example.org>" },
          { name: "References", value: "<a@example.org>" },
          { name: "Message-ID", value: "<mine@example.com>" },
        ],
        attachments: [
          {
            filename: "a.txt",
            contentType: "text/plain",
            content: bytes.buffer as ArrayBuffer,
            contentId: "cid1",
            disposition: "inline",
          },
        ],
        tags: { cx_message: "m123", campaign: "launch" },
      }),
    );
    expect(result).toEqual({
      ok: true,
      providerId: "0100abc-000000",
      rfcMessageId: "<0100abc-000000@eu-west-1.amazonses.com>",
    });
    const req = await lastRequest();
    expect(req.url).toBe(
      "https://email.eu-west-1.amazonaws.com/v2/email/outbound-emails",
    );
    expect(req.method).toBe("POST");
    expect(req.redirect).toBe("manual");
    const simple = req.json.Content.Simple;
    expect(simple.Headers).toEqual([
      { Name: "In-Reply-To", Value: "<a@example.org>" },
      { Name: "References", Value: "<a@example.org>" },
    ]);
    expect(simple.Subject).toEqual({ Data: "Hi", Charset: "UTF-8" });
    expect(simple.Body.Html.Data).toBe("<p>hi</p>");
    expect(simple.Body.Text.Data).toBe("hello");
    expect(simple.Attachments).toEqual([
      {
        FileName: "a.txt",
        ContentType: "text/plain",
        RawContent: btoa("hello bytes"),
        ContentTransferEncoding: "BASE64",
        ContentDisposition: "INLINE",
        ContentId: "cid1",
      },
    ]);
    expect(req.json.Destination).toEqual({
      ToAddresses: ["ada@example.org"],
      CcAddresses: ["c@example.org"],
      BccAddresses: ["b@example.org"],
    });
    expect(req.json.ReplyToAddresses).toEqual(["r@example.com"]);
    expect(req.json.ConfigurationSetName).toBe("tx-set");
    expect(req.json.TenantName).toBeUndefined();
    expect(req.json.EmailTags).toEqual([
      { Name: "cx_message", Value: "m123" },
      { Name: "campaign", Value: "launch" },
    ]);
    expect(req.text).not.toContain("Message-ID");
    // Signed with SigV4, including the session token.
    expect(req.headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 /);
    expect(req.headers.get("x-amz-security-token")).toBe(creds.sessionToken);
  });

  // Without ContentTransferEncoding, SES writes each part as 7bit and every
  // non-ASCII byte arrives as U+FFFD (seen live on 0.1.15).
  test("every attachment is sent BASE64 and its RawContent decodes to the original bytes", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ MessageId: "id1" }));
    // Every byte value, long enough to cross the encoder's 32 KiB chunks.
    const pdf = Uint8Array.from({ length: 70_000 }, (_, i) => (i * 7) % 256);
    const png = Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
      0x49, 0x48, 0x44, 0x52, 0xff, 0xfe, 0x80, 0x7f,
    ]);
    await sendViaSes(
      creds,
      payload({
        html: '<p><img src="cid:band@example.com"></p>',
        attachments: [
          {
            filename: "report.pdf",
            contentType: "application/pdf",
            content: pdf.buffer as ArrayBuffer,
            disposition: "attachment",
          },
          {
            filename: "band.png",
            contentType: "image/png",
            content: png.buffer as ArrayBuffer,
            contentId: "band@example.com",
            disposition: "inline",
          },
        ],
      }),
    );
    const attachments = (await lastRequest()).json.Content.Simple
      .Attachments as Record<string, string>[];
    expect(attachments).toHaveLength(2);
    for (const a of attachments) {
      expect(a.ContentTransferEncoding).toBe("BASE64");
    }
    const decode = (b64: string) =>
      Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    expect(decode(attachments[0]?.RawContent as string)).toEqual(pdf);
    expect(decode(attachments[1]?.RawContent as string)).toEqual(png);
    expect(attachments[0]).toMatchObject({
      FileName: "report.pdf",
      ContentDisposition: "ATTACHMENT",
    });
    expect(attachments[0]).not.toHaveProperty("ContentId");
    expect(attachments[1]).toMatchObject({
      FileName: "band.png",
      ContentDisposition: "INLINE",
      ContentId: "band@example.com",
    });
  });

  test("us-east-1 builds the rfc Message-ID on the `email` host", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ MessageId: "id1" }));
    const result = await sesAdapter.send(
      { ...creds, region: "us-east-1" },
      payload(),
    );
    expect(result).toMatchObject({
      rfcMessageId: "<id1@email.amazonses.com>",
    });
  });

  test("TenantName only when a tenant is set; bulk picks the bulk set", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ MessageId: "id1" }));
    await sesAdapter.send(creds, payload({ tenant: "acme", stream: "bulk" }));
    const req = await lastRequest();
    expect(req.json.TenantName).toBe("acme");
    expect(req.json.ConfigurationSetName).toBe("bulk-set");
  });

  test("bulk falls back to the transactional set when none is configured", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ MessageId: "id1" }));
    const { bulk: _bulk, ...only } = creds.configurationSets;
    await sesAdapter.send(
      { ...creds, configurationSets: only },
      payload({ stream: "bulk" }),
    );
    expect((await lastRequest()).json.ConfigurationSetName).toBe("tx-set");
  });

  test("a 5xx is retryable and is not retried inside the client", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ message: "boom" }, 503));
    const result = await sesAdapter.send(creds, payload());
    expect(result).toMatchObject({ ok: false, retryable: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("a 5xx is retryable and ambiguous", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ message: "boom" }, 503));
    expect(await sesAdapter.send(creds, payload())).toMatchObject({
      ok: false,
      retryable: true,
      ambiguous: true,
    });
    fetchMock.mockResolvedValue(
      jsonResponse({ __type: "ValidationError", message: "bad" }, 400),
    );
    expect(await sesAdapter.send(creds, payload())).not.toHaveProperty(
      "ambiguous",
    );
    fetchMock.mockResolvedValue(
      jsonResponse({ message: "slow down" }, 429, {
        "x-amzn-errortype": "TooManyRequestsException",
      }),
    );
    expect(await sesAdapter.send(creds, payload())).not.toHaveProperty(
      "ambiguous",
    );
  });

  test("throttling is retryable (429 and by type)", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ message: "slow down" }, 429, {
        "x-amzn-errortype": "TooManyRequestsException",
      }),
    );
    expect(await sesAdapter.send(creds, payload())).toEqual({
      ok: false,
      retryable: true,
      error: "TooManyRequestsException: slow down",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockResolvedValue(
      jsonResponse({ __type: "ThrottlingException", message: "x" }, 400),
    );
    expect(await sesAdapter.send(creds, payload())).toMatchObject({
      retryable: true,
    });
  });

  test.each([
    ["MessageRejected", 400],
    ["MailFromDomainNotVerifiedException", 400],
    ["AccountSuspendedException", 400],
    ["BadRequestException", 400],
    ["NotFoundException", 404],
  ])("%s is permanent", async (type, status) => {
    fetchMock.mockResolvedValue(
      jsonResponse({ message: "nope" }, status, {
        "x-amzn-errortype": `${type}:http://internal.amazon.com/coral/`,
      }),
    );
    expect(await sesAdapter.send(creds, payload())).toEqual({
      ok: false,
      retryable: false,
      error: `${type}: nope`,
    });
  });

  test("a network error is a fixed retryable message", async () => {
    fetchMock.mockRejectedValue(new Error(`boom ${creds.secretAccessKey}`));
    expect(await sesAdapter.send(creds, payload())).toEqual({
      ok: false,
      retryable: true,
      ambiguous: true,
      error: "SES request failed",
    });
  });

  test("credentials never reach the error text", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        {
          message: `bad key ${creds.accessKeyId} secret ${creds.secretAccessKey} token ${creds.sessionToken}`,
        },
        403,
      ),
    );
    const result = await sesAdapter.send(creds, payload());
    expect(result.ok).toBe(false);
    const text = JSON.stringify(result);
    for (const secret of [
      creds.accessKeyId,
      creds.secretAccessKey,
      creds.sessionToken as string,
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  test("a 2xx without a MessageId is a permanent failure (no double send)", async () => {
    fetchMock.mockResolvedValue(jsonResponse({}));
    expect(await sesAdapter.send(creds, payload())).toMatchObject({
      ok: false,
      retryable: false,
      ambiguous: true,
    });
  });
});

// ---- SNS verification -------------------------------------------------------

function pemBytes(pem: string): Uint8Array<ArrayBuffer> {
  const body = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const bin = atob(body);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function sign(canonical: string, version: "1" | "2"): Promise<string> {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemBytes(testKey),
    {
      name: "RSASSA-PKCS1-v1_5",
      hash: version === "1" ? "SHA-1" : "SHA-256",
    },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(canonical),
  );
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

type Envelope = Record<string, string>;

async function notification(
  message: unknown,
  over: Envelope = {},
  version: "1" | "2" = "1",
  withSubject = false,
): Promise<Envelope> {
  const base: Envelope = {
    Type: "Notification",
    MessageId: "sns-msg-1",
    TopicArn: TOPIC,
    ...(withSubject ? { Subject: "Amazon SES Email Event Notification" } : {}),
    Message: typeof message === "string" ? message : JSON.stringify(message),
    Timestamp: "2026-12-03T10:00:04.000Z",
    ...over,
  };
  const canonical =
    `Message\n${base.Message}\nMessageId\n${base.MessageId}\n` +
    (base.Subject ? `Subject\n${base.Subject}\n` : "") +
    `Timestamp\n${base.Timestamp}\nTopicArn\n${base.TopicArn}\nType\n${base.Type}\n`;
  return {
    ...base,
    SignatureVersion: version,
    Signature: await sign(canonical, version),
    SigningCertURL: CERT_URL,
  };
}

async function confirmation(
  over: Envelope = {},
  type = "SubscriptionConfirmation",
): Promise<Envelope> {
  const base: Envelope = {
    Type: type,
    MessageId: "sns-conf-1",
    Token: "tok",
    TopicArn: TOPIC,
    Message: "You have chosen to subscribe",
    SubscribeURL: SUBSCRIBE_URL,
    Timestamp: "2026-12-03T10:00:00.000Z",
    ...over,
  };
  const canonical =
    `Message\n${base.Message}\nMessageId\n${base.MessageId}\n` +
    `SubscribeURL\n${base.SubscribeURL}\nTimestamp\n${base.Timestamp}\n` +
    `Token\n${base.Token}\nTopicArn\n${base.TopicArn}\nType\n${base.Type}\n`;
  return {
    ...base,
    SignatureVersion: "2",
    Signature: await sign(canonical, "2"),
    SigningCertURL: CERT_URL,
  };
}

function stubSns() {
  fetchMock.mockImplementation(async (input: string | Request) => {
    const url = typeof input === "string" ? input : input.url;
    if (url === CERT_URL) return new Response(testCert);
    if (url === SUBSCRIBE_URL) return new Response("<ok/>");
    return new Response("unexpected", { status: 500 });
  });
}

const verify = (envelope: Envelope | string) =>
  sesAdapter.verifyWebhook(creds, {
    headers: {},
    body: typeof envelope === "string" ? envelope : JSON.stringify(envelope),
  });

describe("verifyWebhook (SNS)", () => {
  test.each(["1", "2"] as const)(
    "a valid signature version %s verifies; payload is the verified envelope",
    async (version) => {
      stubSns();
      const envelope = await notification(sendFixture, {}, version);
      const result = await verify(envelope);
      expect(result).toEqual({
        ok: true,
        payload: envelope,
        deliveryId: "sns-msg-1",
      });
    },
  );

  test("a Subject, when present, is part of the signed string", async () => {
    stubSns();
    const ok = await verify(await notification(sendFixture, {}, "2", true));
    expect(ok).toMatchObject({ ok: true });
    const tampered = {
      ...(await notification(sendFixture, {}, "2", true)),
      Subject: "other",
    };
    expect(await verify(tampered)).toMatchObject({ ok: false, status: 401 });
  });

  test("the certificate is fetched once and cached", async () => {
    stubSns();
    await verify(await notification(sendFixture));
    await verify(await notification(sendFixture, { MessageId: "sns-msg-2" }));
    const certFetches = fetchMock.mock.calls.filter(([u]) => u === CERT_URL);
    expect(certFetches).toHaveLength(1);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
  });

  test("an untrusted topic is 401 and nothing is fetched", async () => {
    stubSns();
    const env = await notification(sendFixture, {
      TopicArn: "arn:aws:sns:eu-west-1:999999999999:other",
    });
    expect(await verify(env)).toMatchObject({ ok: false, status: 401 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test.each([
    "https://evil.example.com/SimpleNotificationService-test.pem",
    "http://sns.eu-west-1.amazonaws.com/SimpleNotificationService-test.pem",
    "https://sns.eu-west-1.amazonaws.com.evil.com/SimpleNotificationService-test.pem",
    "https://evil.com/sns.eu-west-1.amazonaws.com/SimpleNotificationService-test.pem",
    "https://sns.eu-west-1.amazonaws.com@evil.com/SimpleNotificationService-test.pem",
    "https://user:pw@sns.eu-west-1.amazonaws.com/SimpleNotificationService-test.pem",
    "https://sns.eu-west-1.amazonaws.com:8443/SimpleNotificationService-test.pem",
    "https://sns.s3.amazonaws.com/SimpleNotificationService-test.pem",
    "https://sns.eu-west-1.amazonaws.com/other.pem",
    "https://sns.eu-west-1.amazonaws.com/x/SimpleNotificationService-test.pem",
    "https://sns.eu-west-1.amazonaws.com/SimpleNotificationService-test.pem.evil",
    "https://sns.us-east-1.amazonaws.com/SimpleNotificationService-test.pem",
    "not a url",
  ])("a certificate url %s is 401 with no fetch", async (url) => {
    stubSns();
    const env = { ...(await notification(sendFixture)), SigningCertURL: url };
    expect(await verify(env)).toMatchObject({ ok: false, status: 401 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("a tampered message is 401", async () => {
    stubSns();
    const env = await notification(sendFixture);
    const tampered = { ...env, Message: JSON.stringify({ evil: true }) };
    expect(await verify(tampered)).toMatchObject({ ok: false, status: 401 });
  });

  test("an unknown signature version is 401", async () => {
    stubSns();
    const env = { ...(await notification(sendFixture)), SignatureVersion: "3" };
    expect(await verify(env)).toMatchObject({ ok: false, status: 401 });
  });

  test("a signature from another key is 401", async () => {
    stubSns();
    const env = await notification(sendFixture);
    const other = btoa("x".repeat(256));
    expect(await verify({ ...env, Signature: other })).toMatchObject({
      ok: false,
      status: 401,
    });
  });

  // A certificate fetch that fails for want of an answer throws, so ingest
  // answers 500 and SNS delivers again; it is not a verification failure.
  test("a certificate fetch answered non-2xx throws (SNS retries)", async () => {
    fetchMock.mockResolvedValue(new Response("nope", { status: 503 }));
    await expect(verify(await notification(sendFixture))).rejects.toThrow(
      "certificate fetch failed",
    );
  });

  test("a certificate fetch network error throws (SNS retries)", async () => {
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    await expect(verify(await notification(sendFixture))).rejects.toThrow(
      "certificate fetch failed",
    );
  });

  test("a redirecting certificate fetch is not followed, and throws", async () => {
    fetchMock.mockResolvedValue(
      new Response(null, { status: 302, headers: { location: "https://x" } }),
    );
    await expect(verify(await notification(sendFixture))).rejects.toThrow(
      "certificate fetch failed",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("a malformed certificate is 401", async () => {
    fetchMock.mockResolvedValue(new Response("not a certificate"));
    expect(await verify(await notification(sendFixture))).toMatchObject({
      ok: false,
      status: 401,
    });
  });

  test("an oversize certificate is refused", async () => {
    fetchMock.mockResolvedValue(new Response("A".repeat(64 * 1024)));
    expect(await verify(await notification(sendFixture))).toMatchObject({
      ok: false,
      status: 401,
    });
  });

  test("a non-JSON body is 400", async () => {
    expect(await verify("not json")).toMatchObject({ ok: false, status: 400 });
    expect(await verify("[1]")).toMatchObject({ ok: false, status: 400 });
  });

  test("a non-JSON Message verifies and is ignored by parseWebhook", async () => {
    stubSns();
    const result = await verify(await notification("plain text"));
    expect(result).toMatchObject({ ok: true, deliveryId: "sns-msg-1" });
    if (!result.ok || "handled" in result) throw new Error("unexpected");
    expect(
      sesAdapter.parseWebhook(result.payload, "sns-msg-1", {}),
    ).toMatchObject({ ignored: 1 });
  });

  test("a subscription confirmation fetches the SubscribeURL", async () => {
    stubSns();
    const result = await verify(await confirmation());
    expect(result).toEqual({ ok: true, handled: true, status: 200 });
    const urls = fetchMock.mock.calls.map(([u]) => u);
    expect(urls).toContain(SUBSCRIBE_URL);
    const call = fetchMock.mock.calls.find(([u]) => u === SUBSCRIBE_URL);
    expect(call?.[1]).toMatchObject({ redirect: "manual" });
  });

  test.each([
    "https://evil.example.com/?Token=abc",
    "https://sns.s3.amazonaws.com/?Token=abc",
    "https://sns.us-east-1.amazonaws.com/?Token=abc",
  ])("SubscribeURL %s is 401 and is not fetched", async (url) => {
    stubSns();
    const env = await confirmation({ SubscribeURL: url });
    expect(await verify(env)).toMatchObject({ ok: false, status: 401 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("a topic outside AWS ARN shape is 401 and nothing is fetched", async () => {
    stubSns();
    const arn = "not-an-arn";
    const env = await notification(sendFixture, { TopicArn: arn });
    const result = await sesAdapter.verifyWebhook(
      { ...creds, trustedTopicArns: [arn] },
      { headers: {}, body: JSON.stringify(env) },
    );
    expect(result).toMatchObject({ ok: false, status: 401 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("a confirmation from an untrusted topic is not fetched", async () => {
    stubSns();
    const env = await confirmation({ TopicArn: "arn:aws:sns:x:1:other" });
    expect(await verify(env)).toMatchObject({ ok: false, status: 401 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("an unsigned confirmation is not fetched", async () => {
    stubSns();
    const env = { ...(await confirmation()), Signature: btoa("bad") };
    expect(await verify(env)).toMatchObject({ ok: false, status: 401 });
    expect(fetchMock.mock.calls.map(([u]) => u)).not.toContain(SUBSCRIBE_URL);
  });

  test("an unsubscribe confirmation is acknowledged without a fetch of its URL", async () => {
    stubSns();
    const result = await verify(
      await confirmation({}, "UnsubscribeConfirmation"),
    );
    expect(result).toEqual({ ok: true, handled: true, status: 200 });
    expect(fetchMock.mock.calls.map(([u]) => u)).not.toContain(SUBSCRIBE_URL);
  });
});

// ---- parseWebhook -----------------------------------------------------------

const parse = (p: unknown) => sesAdapter.parseWebhook(p, "d1", {});

describe("parseWebhook", () => {
  test("Send -> sent; SES's bare commonHeaders.messageId is not an RFC Message-ID", () => {
    const r = parse(sendFixture);
    expect(r.events).toEqual([
      {
        providerId: "0100019aexample-0000000-000000",
        providerEventId: "d1",
        type: "sent",
        at: Date.parse("2026-12-03T10:00:00.000Z"),
        recipients: ["ada@example.org"],
        recipientsNamed: true,
      },
    ]);
    expect(r.events[0]).not.toHaveProperty("rfcMessageId");
  });

  test("a Send commonHeaders.messageId that is a full <x@y> is taken as the Message-ID", () => {
    const p = structuredClone(sendFixture);
    p.mail.commonHeaders.messageId = "<abc@email.amazonses.com>";
    expect(parse(p).events[0]?.rfcMessageId).toBe("<abc@email.amazonses.com>");
  });

  test("a Send messageId with @ but without angle brackets is bracketed", () => {
    const p = structuredClone(sendFixture);
    p.mail.commonHeaders.messageId = "abc@email.amazonses.com";
    expect(parse(p).events[0]?.rfcMessageId).toBe("<abc@email.amazonses.com>");
  });

  test("a bracketed id without @ is ignored too", () => {
    const p = structuredClone(sendFixture);
    p.mail.commonHeaders.messageId = " <0100019aexample-0000000-000000> ";
    expect(parse(p).events[0]).not.toHaveProperty("rfcMessageId");
  });

  test("an SNS envelope is unwrapped", async () => {
    const r = parse(await notification(deliveryFixture));
    expect(r.events[0]?.type).toBe("delivered");
  });

  test("a missing event timestamp falls back to the envelope Timestamp", async () => {
    const bare = structuredClone(sendFixture) as Record<string, unknown> & {
      mail: Record<string, unknown>;
    };
    bare.mail.timestamp = undefined;
    const r = parse(
      await notification(bare, { Timestamp: "2026-12-03T09:00:00.000Z" }),
    );
    expect(r.events[0]?.at).toBe(Date.parse("2026-12-03T09:00:00.000Z"));
  });

  test("Delivery -> delivered", () => {
    const e = parse(deliveryFixture).events[0];
    expect(e).toMatchObject({
      type: "delivered",
      at: Date.parse("2026-12-03T10:00:02.000Z"),
      recipients: ["ada@example.org"],
      detail: "250 2.6.0 Message received",
    });
    expect(e?.rfcMessageId).toBeUndefined();
  });

  test("DeliveryDelay -> delivery_delayed", () => {
    expect(parse(delayFixture).events[0]).toMatchObject({
      type: "delivery_delayed",
      recipients: ["ada@example.org"],
      detail: "TransientCommunicationFailure",
      at: Date.parse("2026-12-03T10:05:00.000Z"),
    });
  });

  test.each([
    ["Permanent", "hard"],
    ["Transient", "soft"],
    ["Undetermined", "undetermined"],
  ])("Bounce %s -> bounced/%s", (raw, expected) => {
    const p = structuredClone(bounceFixture);
    p.bounce.bounceType = raw;
    const e = parse(p).events[0];
    expect(e).toMatchObject({
      type: "bounced",
      bounceType: expected,
      recipients: ["ada@example.org"],
    });
    expect(e?.detail).toContain("550 5.1.1 user unknown");
  });

  test("Complaint -> complained", () => {
    expect(parse(complaintFixture).events[0]).toMatchObject({
      type: "complained",
      recipients: ["ada@example.org"],
      detail: "abuse",
    });
  });

  test("Reject -> rejected", () => {
    expect(parse(rejectFixture).events[0]).toMatchObject({
      type: "rejected",
      detail: "Bad content",
      recipients: ["ada@example.org"],
    });
  });

  test("Rendering Failure -> failed", () => {
    expect(parse(renderingFixture).events[0]).toMatchObject({
      type: "failed",
      providerId: "0100019aexample-0000000-000000",
    });
  });

  describe("recipients on a message with two recipients", () => {
    const BOTH = ["ada@example.org", "bob@example.org"];
    /** The fixture, sent to two addresses. */
    function toTwo<T extends { mail: { destination: string[] } }>(f: T): T {
      const p = structuredClone(f);
      p.mail.destination = [...BOTH];
      return p;
    }
    const bounce = () => toTwo(bounceFixture);
    const complaint = () => toTwo(complaintFixture);
    const delivery = () => toTwo(deliveryFixture);
    const delay = () => toTwo(delayFixture);

    const BOB = "bob@example.org";
    test.each([
      [
        "Bounce",
        () => {
          const p = bounce();
          p.bounce.bouncedRecipients = [
            { ...p.bounce.bouncedRecipients[0], emailAddress: BOB },
          ];
          return p;
        },
      ],
      [
        "Complaint",
        () => {
          const p = complaint();
          p.complaint.complainedRecipients = [{ emailAddress: BOB }];
          return p;
        },
      ],
      [
        "Delivery",
        () => {
          const p = delivery();
          p.delivery.recipients = [BOB];
          return p;
        },
      ],
      [
        "DeliveryDelay",
        () => {
          const p = delay();
          p.deliveryDelay.delayedRecipients = [
            { ...p.deliveryDelay.delayedRecipients[0], emailAddress: BOB },
          ];
          return p;
        },
      ],
    ] as const)(
      "%s names the address in its per-recipient list",
      (_name, make) => {
        expect(parse(make()).events[0]).toMatchObject({
          recipients: [BOB],
          recipientsNamed: true,
        });
      },
    );

    test.each([
      [
        "Bounce",
        () => {
          const p = bounce();
          p.bounce.bouncedRecipients = [];
          return p;
        },
      ],
      [
        "Complaint",
        () => {
          const p = complaint();
          p.complaint.complainedRecipients = [];
          return p;
        },
      ],
      [
        "Delivery",
        () => {
          const p = delivery();
          p.delivery.recipients = [];
          return p;
        },
      ],
      [
        "DeliveryDelay",
        () => {
          const p = delay();
          p.deliveryDelay.delayedRecipients = [];
          return p;
        },
      ],
    ] as const)(
      "%s with an empty list falls back to the destination, not named",
      (_name, make) => {
        expect(parse(make()).events[0]).toMatchObject({
          recipients: BOTH,
          recipientsNamed: false,
        });
      },
    );

    test.each([
      ["Send", toTwo(sendFixture)],
      ["Reject", toTwo(rejectFixture)],
      ["Rendering Failure", toTwo(renderingFixture)],
    ] as const)(
      "%s is about the whole message: the destination, named",
      (_name, payload) => {
        expect(parse(payload).events[0]).toMatchObject({
          recipients: BOTH,
          recipientsNamed: true,
        });
      },
    );
  });

  test("unknown event types and junk are ignored", () => {
    expect(parse({ eventType: "Open", mail: { messageId: "x" } }).ignored).toBe(
      1,
    );
    expect(parse("nope").ignored).toBe(1);
    expect(parse({ eventType: "Send" }).ignored).toBe(1);
  });

  test("a receipt notification becomes an inbound notification", () => {
    const r = parse(receivedFixture);
    expect(r.events).toEqual([]);
    expect(r.inbound).toEqual([
      {
        providerId: "o3vrnil0e2ic28trm7dfhrc2v0clambda4nbp0g1",
        recipients: ["support@example.com"],
        from: "grace@example.net",
        location: {
          kind: "s3",
          bucket: "my-inbound-bucket",
          key: "mail/o3vrnil0e2ic28trm7dfhrc2v0clambda4nbp0g1",
        },
        verdicts: {
          spf: "pass",
          dkim: "fail",
          dmarc: "neutral",
          spam: "pass",
          virus: "pass",
        },
      },
    ]);
  });

  test("a Bcc'd receipt names the envelope recipient, not the headers", () => {
    const p = structuredClone(receivedFixture);
    p.mail.commonHeaders.to = ["someone@else.io"];
    p.mail.destination = ["someone@else.io"];
    p.receipt.recipients = ["bcc@example.com"];
    expect(parse(p).inbound[0]?.recipients).toEqual(["bcc@example.com"]);
  });

  test("PROCESSING_FAILED -> temperror; unknown statuses are omitted", () => {
    const p = structuredClone(receivedFixture);
    p.receipt.spfVerdict.status = "PROCESSING_FAILED";
    p.receipt.dkimVerdict.status = "WEIRD";
    const v = parse(p).inbound[0]?.verdicts;
    expect(v).toEqual({
      spf: "temperror",
      dmarc: "neutral",
      spam: "pass",
      virus: "pass",
    });
  });

  /** The fixture's receipt with these spam and virus results. */
  const scanned = (spamVerdict: unknown, virusVerdict: unknown) =>
    parse({
      ...receivedFixture,
      receipt: { ...receivedFixture.receipt, spamVerdict, virusVerdict },
    }).inbound[0]?.verdicts;

  test("GRAY and PROCESSING_FAILED are kept apart from FAIL", () => {
    expect(
      scanned({ status: "GRAY" }, { status: "PROCESSING_FAILED" }),
    ).toMatchObject({ spam: "gray", virus: "processing_failed" });
    expect(
      scanned({ status: "PROCESSING_FAILED" }, { status: "GRAY" }),
    ).toMatchObject({ spam: "processing_failed", virus: "gray" });
    expect(scanned({ status: "FAIL" }, { status: "FAIL" })).toMatchObject({
      spam: "fail",
      virus: "fail",
    });
  });

  test("DISABLED and a missing verdict are absent", () => {
    const authOnly = { spf: "pass", dkim: "fail", dmarc: "neutral" };
    expect(scanned({ status: "DISABLED" }, undefined)).toEqual(authOnly);
    expect(scanned(undefined, { status: "DISABLED" })).toEqual(authOnly);
    // Nothing the library doesn't know reads as a result, least of all a pass.
    for (const status of ["pass", "PASSED", " PASS", "", "constructor", 1]) {
      expect(scanned({ status }, { status })).toEqual(authOnly);
    }
    expect(scanned("PASS", ["PASS"])).toEqual(authOnly);
  });

  test("the mail's own Message-ID is taken from the common headers", () => {
    const p = structuredClone(receivedFixture);
    const mail = {
      ...p.mail,
      commonHeaders: { ...p.mail.commonHeaders, messageId: "<q1@x.io>" },
    };
    expect(parse({ ...p, mail }).inbound[0]?.rfcMessageId).toBe("<q1@x.io>");
    expect(parse(p).inbound[0]).not.toHaveProperty("rfcMessageId");
  });

  test("a receipt without an S3 action is ignored", () => {
    const p = structuredClone(receivedFixture) as Record<string, unknown> & {
      receipt: { action: unknown };
    };
    p.receipt.action = { type: "SNS", topicArn: "arn" };
    expect(parse(p)).toMatchObject({ inbound: [], ignored: 1 });
  });
});

// ---- fetchInbound -----------------------------------------------------------

const eml = [
  "From: Grace <grace@example.net>",
  "To: support@example.com",
  "Subject: Question",
  "Message-ID: <q1@example.net>",
  "Date: Thu, 03 Dec 2026 12:00:00 +0000",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "Hello there",
  "",
].join("\r\n");

const notif = (key = "mail/abc", bucket = "my-inbound-bucket") => ({
  providerId: "abc",
  recipients: ["support@example.com"],
  location: { kind: "s3" as const, bucket, key },
});

describe("fetchInbound", () => {
  test("GETs the object path-style, signed, and parses the MIME", async () => {
    fetchMock.mockResolvedValue(new Response(eml));
    const parsed = await sesAdapter.fetchInbound(creds, notif(), keep);
    expect(parsed.subject).toBe("Question");
    expect(parsed.text).toContain("Hello there");
    expect(parsed.messageId).toBe("<q1@example.net>");
    const req = await lastRequest();
    expect(req.url).toBe(
      "https://s3.eu-west-1.amazonaws.com/my-inbound-bucket/mail/abc",
    );
    expect(req.method).toBe("GET");
    expect(req.redirect).toBe("manual");
    expect(req.headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 /);
  });

  test("the object key is encoded per path segment", async () => {
    fetchMock.mockResolvedValue(new Response(eml));
    await sesAdapter.fetchInbound(creds, notif("in box/a b+c?#%.eml"), keep);
    expect((await lastRequest()).url).toBe(
      "https://s3.eu-west-1.amazonaws.com/my-inbound-bucket/in%20box/a%20b%2Bc%3F%23%25.eml",
    );
  });

  test.each(["../other-bucket/x", "a/../b", "./x", "a//..", ""])(
    "key %j is refused",
    async (key) => {
      await expect(
        sesAdapter.fetchInbound(creds, notif(key), keep),
      ).rejects.toThrow("invalid S3 object key");
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  test.each(["A-bucket", "a", "bucket/evil", "b@evil.com", "x..", "-ab"])(
    "bucket %j is refused",
    async (bucket) => {
      await expect(
        sesAdapter.fetchInbound(creds, notif("k", bucket), keep),
      ).rejects.toThrow("invalid S3 bucket name");
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  test.each([
    ["not listed", ["other-bucket"]],
    ["an empty list", []],
    ["no list", undefined],
  ])("a bucket is refused with %s, with no fetch", async (_n, list) => {
    const { inboundBuckets: _drop, ...rest } = creds;
    const c = list === undefined ? rest : { ...rest, inboundBuckets: list };
    await expect(sesAdapter.fetchInbound(c, notif(), keep)).rejects.toThrow(
      "S3 bucket is not an allowed inbound bucket",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("an invalid region is refused", async () => {
    await expect(
      sesAdapter.fetchInbound({ ...creds, region: "x/../y" }, notif(), keep),
    ).rejects.toThrow("invalid SES region");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("a declared Content-Length over the cap fails without reading", async () => {
    fetchMock.mockResolvedValue(
      new Response("tiny", {
        headers: { "content-length": String(43 * 1024 * 1024) },
      }),
    );
    await expect(sesAdapter.fetchInbound(creds, notif(), keep)).rejects.toThrow(
      "SES inbound message exceeds the size limit",
    );
  });

  test("a redirected inbound fetch cancels its body", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    fetchMock.mockResolvedValue(
      new Response(body, { status: 302, headers: { location: "https://x" } }),
    );
    await expect(sesAdapter.fetchInbound(creds, notif(), keep)).rejects.toThrow(
      "SES inbound fetch was redirected",
    );
    expect(cancelled).toBe(true);
  });

  test("an inbound body that errors mid-stream throws a fixed message", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1]));
        controller.error(new Error("https://s3.example/o?X-Amz-Signature=abc"));
      },
    });
    fetchMock.mockResolvedValue(new Response(body));
    await expect(sesAdapter.fetchInbound(creds, notif(), keep)).rejects.toThrow(
      /^SES inbound fetch failed$/,
    );
  });

  test("a stream that passes the cap is aborted", async () => {
    let pulls = 0;
    let cancelled = false;
    const chunk = new Uint8Array(1024 * 1024);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    fetchMock.mockResolvedValue(new Response(body));
    await expect(sesAdapter.fetchInbound(creds, notif(), keep)).rejects.toThrow(
      "SES inbound message exceeds the size limit",
    );
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(50);
  });

  test("a mail over the limit for a whole one is read as it comes in", async () => {
    const mail = [
      "Subject: Large",
      'Content-Type: multipart/mixed; boundary="b"',
      "",
      "--b",
      "",
      "Hello",
      "--b",
      "Content-Type: image/png",
      "Content-Disposition: attachment; filename=a.png",
      "Content-Transfer-Encoding: base64",
      "",
      "QUJD",
      "--b--",
      "",
    ].join("\r\n");
    const answer = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const ch of mail) {
              controller.enqueue(new TextEncoder().encode(ch));
            }
            controller.close();
          },
        }),
      );
    fetchMock.mockImplementation(async () => answer());
    const own = createFakeKeep({ maxWhole: mail.length - 1 });
    const parsed = await sesAdapter.fetchInbound(creds, notif(), own);
    expect(parsed).toMatchObject({ subject: "Large", text: "Hello" });
    expect(parsed.attachments).toMatchObject([
      { filename: "a.png", size: 3, stored: { storageId: "0", size: 3 } },
    ]);
    expect(own.files).toHaveLength(1);

    const whole = createFakeKeep({ maxWhole: mail.length });
    const same = await sesAdapter.fetchInbound(creds, notif(), whole);
    expect(whole.files).toEqual([]);
    expect(new TextDecoder().decode(same.attachments[0]?.content)).toBe("ABC");
  });

  test("a redirect is refused", async () => {
    fetchMock.mockResolvedValue(
      new Response(null, { status: 307, headers: { location: "https://x" } }),
    );
    await expect(sesAdapter.fetchInbound(creds, notif(), keep)).rejects.toThrow(
      "SES inbound fetch was redirected",
    );
  });

  test("an S3 error carries only the status", async () => {
    fetchMock.mockResolvedValue(
      new Response(`<Error>${creds.secretAccessKey}</Error>`, { status: 403 }),
    );
    await expect(sesAdapter.fetchInbound(creds, notif(), keep)).rejects.toThrow(
      "SES inbound fetch failed (403)",
    );
  });

  test("a failed inbound fetch cancels its body", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    fetchMock.mockResolvedValue(new Response(body, { status: 403 }));
    await expect(sesAdapter.fetchInbound(creds, notif(), keep)).rejects.toThrow(
      "SES inbound fetch failed (403)",
    );
    expect(cancelled).toBe(true);
  });

  test("a network error is a fixed message", async () => {
    fetchMock.mockRejectedValue(new Error(creds.secretAccessKey));
    await expect(sesAdapter.fetchInbound(creds, notif(), keep)).rejects.toThrow(
      /^SES inbound fetch failed$/,
    );
  });

  test("a non-S3 notification is refused", async () => {
    await expect(
      sesAdapter.fetchInbound(
        creds,
        {
          providerId: "x",
          recipients: [],
          location: { kind: "resend", emailId: "e" },
        },
        keep,
      ),
    ).rejects.toThrow("not an SES inbound notification");
  });
});

// ---- hostile certificates -----------------------------------------------------

const toPem = (der: Uint8Array) => {
  const b64 = btoa(String.fromCharCode(...der));
  return `-----BEGIN CERTIFICATE-----\n${b64.match(/.{1,64}/g)?.join("\n")}\n-----END CERTIFICATE-----\n`;
};
const validDer = pemBytes(testCert);

/** Drops the `[0] version` field and fixes the two enclosing lengths. */
function withoutVersion(): Uint8Array {
  const der = Uint8Array.from(validDer);
  // 30 82 hh ll | 30 82 hh ll | a0 03 02 01 02 ...
  expect(der.slice(8, 13)).toEqual(Uint8Array.of(0xa0, 3, 2, 1, 2));
  const out = new Uint8Array(der.length - 5);
  out.set(der.subarray(0, 8));
  out.set(der.subarray(13), 8);
  const dec = (at: number) => {
    const n = ((out[at] as number) << 8) + (out[at + 1] as number) - 5;
    out[at] = n >> 8;
    out[at + 1] = n & 0xff;
  };
  dec(2);
  dec(6);
  return out;
}

describe("hostile signing certificates", () => {
  const withTag = Uint8Array.from(validDer);
  withTag[4] = 0x31;
  const cases: [string, string][] = [
    ["an empty body", ""],
    [
      "bad base64",
      "-----BEGIN CERTIFICATE-----\n!!!!@@@@\n-----END CERTIFICATE-----\n",
    ],
    ["truncated DER", toPem(validDer.slice(0, 100))],
    ["indefinite length", toPem(Uint8Array.of(0x30, 0x80, 0, 0))],
    [
      "a 5-byte length form",
      toPem(Uint8Array.of(0x30, 0x85, 0, 0, 0, 0, 1, 0)),
    ],
    [
      "a length past the buffer",
      toPem(Uint8Array.of(0x30, 0x82, 0xff, 0xff, 1)),
    ],
    ["a wrong tag at the tbs position", toPem(withTag)],
    ["an EC key", ecCert],
  ];

  test.each(cases)(
    "%s is 401, does not throw and is not cached",
    async (_n, pem) => {
      fetchMock.mockResolvedValue(new Response(pem));
      const env = await notification(sendFixture);
      expect(await verify(env)).toMatchObject({ ok: false, status: 401 });
      stubSns();
      expect(await verify(env)).toMatchObject({ ok: true });
    },
  );

  test("a certificate without the optional version field still parses", async () => {
    fetchMock.mockResolvedValue(new Response(toPem(withoutVersion())));
    expect(await verify(await notification(sendFixture))).toMatchObject({
      ok: true,
    });
  });
});

// ---- timeouts -----------------------------------------------------------------

/** Makes `AbortSignal.timeout` controllable; records the requested durations. */
function controllableTimeout() {
  const controller = new AbortController();
  const spy = vi
    .spyOn(AbortSignal, "timeout")
    .mockReturnValue(controller.signal);
  return { controller, spy };
}

/** A fetch that never resolves on its own, only rejects when its signal aborts. */
function hangingFetch() {
  fetchMock.mockImplementation(
    (input: string | Request, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal ?? (input as Request).signal;
        if (!signal) return;
        signal.addEventListener("abort", () =>
          reject(new DOMException("aborted", "TimeoutError")),
        );
      }),
  );
}

describe("timeouts", () => {
  afterEach(() => vi.restoreAllMocks());

  test("SES send: 30 s, mapped to the fixed retryable message", async () => {
    const { controller, spy } = controllableTimeout();
    hangingFetch();
    const pending = sesAdapter.send(creds, payload());
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    controller.abort();
    expect(await pending).toEqual({
      ok: false,
      retryable: true,
      ambiguous: true,
      error: "SES request failed",
    });
    expect(spy).toHaveBeenCalledWith(30_000);
  });

  test("S3 GetObject: 60 s, mapped to the fixed message", async () => {
    vi.useFakeTimers();
    try {
      hangingFetch();
      const pending = sesAdapter.fetchInbound(creds, notif(), keep);
      const failed = vi.fn();
      pending.catch(failed);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(59_000);
      expect(failed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(pending).rejects.toThrow(/^SES inbound fetch failed$/);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("S3 GetObject of a large mail: 5 minutes more", async () => {
    vi.useFakeTimers();
    try {
      let send: ReadableStreamDefaultController<Uint8Array> | undefined;
      fetchMock.mockImplementation(async (request: Request) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            send = controller;
            request.signal.addEventListener("abort", () =>
              controller.error(new DOMException("aborted", "AbortError")),
            );
          },
        });
        return new Response(body);
      });
      const own = createFakeKeep({ maxWhole: 10 });
      const pending = sesAdapter.fetchInbound(creds, notif(), own);
      pending.catch(() => {});
      await vi.waitFor(() => expect(send).toBeDefined());
      send?.enqueue(new TextEncoder().encode(eml));
      await vi.advanceTimersByTimeAsync(299_000);
      send?.enqueue(new TextEncoder().encode("more\r\n"));
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(pending).rejects.toThrow(/^SES inbound fetch failed$/);
    } finally {
      vi.useRealTimers();
    }
  });

  test("certificate fetch: 10 s, then throws (SNS retries)", async () => {
    const { controller, spy } = controllableTimeout();
    hangingFetch();
    const env = await notification(sendFixture);
    const pending = verify(env);
    pending.catch(() => {});
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    controller.abort();
    await expect(pending).rejects.toThrow("certificate fetch failed");
    expect(spy).toHaveBeenCalledWith(10_000);
  });

  test("SubscribeURL fetch: 10 s, 400", async () => {
    const { controller, spy } = controllableTimeout();
    fetchMock.mockImplementation(async (input: string | Request) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === CERT_URL) return new Response(testCert);
      return new Promise((_r, reject) => {
        controller.signal.addEventListener("abort", () =>
          reject(new DOMException("aborted", "TimeoutError")),
        );
      });
    });
    const pending = verify(await confirmation());
    await vi.waitFor(() =>
      expect(fetchMock.mock.calls.map(([u]) => u)).toContain(SUBSCRIBE_URL),
    );
    controller.abort();
    expect(await pending).toMatchObject({ ok: false, status: 400 });
    expect(spy).toHaveBeenCalledWith(10_000);
  });
});

describe("response size", () => {
  test("an oversize API error body is not read in full and status wins", async () => {
    fetchMock.mockResolvedValue(
      new Response("x", {
        status: 503,
        headers: { "content-length": String(2 * 1024 * 1024) },
      }),
    );
    expect(await sesAdapter.send(creds, payload())).toEqual({
      ok: false,
      retryable: true,
      ambiguous: true,
      error: "SES responded 503",
    });
  });

  test("an oversize 2xx body yields no id and no retry", async () => {
    fetchMock.mockResolvedValue(
      new Response("x", {
        headers: { "content-length": String(2 * 1024 * 1024) },
      }),
    );
    expect(await sesAdapter.send(creds, payload())).toMatchObject({
      ok: false,
      retryable: false,
      ambiguous: true,
    });
  });
});
