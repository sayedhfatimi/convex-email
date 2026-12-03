import { readCapped } from "../../shared/readCapped.js";
import type { VerifyResult, WebhookRequest } from "../../shared/types.js";

const SNS_HOST = /^sns\.([a-z]{2}(?:-[a-z]+)+-\d+)\.amazonaws\.com(?:\.cn)?$/;
const CERT_PATH = /^\/SimpleNotificationService-[A-Za-z0-9]+\.pem$/;
const TOPIC_ARN =
  /^arn:aws(?:-cn)?:sns:([a-z]{2}(?:-[a-z]+)+-\d+):[0-9]+:[^:]+$/;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_CERT_BYTES = 16 * 1024;
const MAX_CERTS = 16;
const CERT_TTL_MS = 60 * 60 * 1000;

type Json = Record<string, unknown>;

const reject = (status: 401 | 400, reason: string): VerifyResult => ({
  ok: false,
  status,
  reason,
});

const isObject = (x: unknown): x is Json =>
  typeof x === "object" && x !== null && !Array.isArray(x);

/**
 * Only an https URL on `sns.<region>.amazonaws.com` (never `sns.s3.…`, an S3
 * bucket named "sns"), in the topic's own region, without credentials or port.
 */
export function isSnsUrl(
  raw: unknown,
  region: string,
  pathPattern?: RegExp,
): raw is string {
  if (typeof raw !== "string") return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    SNS_HOST.exec(url.hostname)?.[1] === region &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    (!pathPattern || pathPattern.test(url.pathname))
  );
}

// Field order is part of the signature: AWS documents these exact lists.
const NOTIFICATION_FIELDS = [
  "Message",
  "MessageId",
  "Subject",
  "Timestamp",
  "TopicArn",
  "Type",
];
const CONFIRMATION_FIELDS = [
  "Message",
  "MessageId",
  "SubscribeURL",
  "Timestamp",
  "Token",
  "TopicArn",
  "Type",
];

/** `Key\nValue\n` per field; `Subject` is only present on some notifications. */
export function canonicalString(msg: Json): string | null {
  const fields =
    msg.Type === "Notification" ? NOTIFICATION_FIELDS : CONFIRMATION_FIELDS;
  let out = "";
  for (const key of fields) {
    const value = msg[key];
    if (value === undefined || value === null) {
      if (key === "Subject") continue;
      return null;
    }
    if (typeof value !== "string") return null;
    out += `${key}\n${value}\n`;
  }
  return out;
}

// ---- X.509: extract the SubjectPublicKeyInfo -------------------------------

type Tlv = { tag: number; start: number; end: number };

function readTlv(bytes: Uint8Array, at: number): Tlv {
  const tag = bytes[at];
  const first = bytes[at + 1];
  if (tag === undefined || first === undefined) throw new Error("bad DER");
  let length = first;
  let start = at + 2;
  if (first & 0x80) {
    const count = first & 0x7f;
    if (count < 1 || count > 4) throw new Error("bad DER");
    length = 0;
    for (let i = 0; i < count; i++) {
      const b = bytes[start + i];
      if (b === undefined) throw new Error("bad DER");
      length = length * 256 + b;
    }
    start += count;
  }
  const end = start + length;
  if (end > bytes.length) throw new Error("bad DER");
  return { tag, start, end };
}

const SEQUENCE = 0x30;

/**
 * Certificate -> tbsCertificate -> [0] version (optional), serial, signature
 * algorithm, issuer, validity, subject -> the next SEQUENCE is the SPKI.
 * WebCrypto cannot import an X.509 certificate, only the SPKI inside it.
 */
export function extractSpki(der: Uint8Array): Uint8Array<ArrayBuffer> {
  const cert = readTlv(der, 0);
  if (cert.tag !== SEQUENCE) throw new Error("bad certificate");
  const tbs = readTlv(der, cert.start);
  if (tbs.tag !== SEQUENCE) throw new Error("bad certificate");
  let at = tbs.start;
  let field = readTlv(der, at);
  if (field.tag === 0xa0) {
    at = field.end;
    field = readTlv(der, at);
  }
  // serial, signature algorithm, issuer, validity, subject
  for (const expected of [0x02, SEQUENCE, SEQUENCE, SEQUENCE, SEQUENCE]) {
    if (field.tag !== expected) throw new Error("bad certificate");
    at = field.end;
    field = readTlv(der, at);
  }
  if (field.tag !== SEQUENCE) throw new Error("bad certificate");
  return Uint8Array.from(der.subarray(at, field.end));
}

function pemToDer(pem: string): Uint8Array<ArrayBuffer> {
  const match =
    /-----BEGIN CERTIFICATE-----([^-]+)-----END CERTIFICATE-----/.exec(pem);
  if (!match?.[1]) throw new Error("no certificate");
  const bin = atob(match[1].replace(/\s+/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ---- Certificate fetch + cache ---------------------------------------------

const certCache = new Map<
  string,
  { spki: Uint8Array<ArrayBuffer>; at: number }
>();

export function resetSnsCertCacheForTesting(): void {
  certCache.clear();
}

/**
 * The certificate could not be fetched (network error, timeout, non-2xx):
 * nothing was verified either way, so the caller throws and SNS retries.
 */
class CertFetchError extends Error {
  constructor() {
    super("certificate fetch failed");
  }
}

async function signingKeySpki(url: string): Promise<Uint8Array<ArrayBuffer>> {
  const hit = certCache.get(url);
  if (hit && Date.now() - hit.at < CERT_TTL_MS) return hit.spki;
  // No redirects: the URL was checked, a redirect target would not be.
  let res: Response;
  try {
    res = await fetch(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    throw new CertFetchError();
  }
  if (!res.ok || res.type === "opaqueredirect") {
    await res.body?.cancel().catch(() => {});
    throw new CertFetchError();
  }
  let body: ArrayBuffer | null;
  try {
    body = await readCapped(res, MAX_CERT_BYTES);
  } catch {
    throw new CertFetchError();
  }
  if (!body) throw new Error("certificate too large");
  const spki = extractSpki(pemToDer(new TextDecoder().decode(body)));
  // Cache only a usable RSA key: an EC key throws here and is never kept.
  await crypto.subtle.importKey(
    "spki",
    spki,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  if (certCache.size >= MAX_CERTS) {
    const oldest = certCache.keys().next().value;
    if (oldest !== undefined) certCache.delete(oldest);
  }
  certCache.set(url, { spki, at: Date.now() });
  return spki;
}

async function signatureValid(msg: Json, certUrl: string): Promise<boolean> {
  const version = msg.SignatureVersion;
  const hash =
    version === "1" ? "SHA-1" : version === "2" ? "SHA-256" : undefined;
  const canonical = canonicalString(msg);
  if (!hash || canonical === null || typeof msg.Signature !== "string") {
    return false;
  }
  const spki = await signingKeySpki(certUrl);
  const key = await crypto.subtle.importKey(
    "spki",
    spki,
    { name: "RSASSA-PKCS1-v1_5", hash },
    false,
    ["verify"],
  );
  return crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    fromBase64(msg.Signature),
    new TextEncoder().encode(canonical),
  );
}

// ---- Public entry -----------------------------------------------------------

/**
 * Verifies an SNS HTTP(S) delivery. Every check that needs no network (topic,
 * URL hosts) runs before the signing certificate is fetched.
 */
export async function verifySnsWebhook(
  trustedTopicArns: string[],
  req: WebhookRequest,
): Promise<VerifyResult> {
  let msg: unknown;
  try {
    msg = JSON.parse(req.body);
  } catch {
    return reject(400, "body is not JSON");
  }
  if (!isObject(msg)) return reject(400, "body is not an SNS message");

  const type = msg.Type;
  if (
    type !== "Notification" &&
    type !== "SubscriptionConfirmation" &&
    type !== "UnsubscribeConfirmation"
  ) {
    return reject(400, "unsupported SNS message type");
  }
  if (
    typeof msg.TopicArn !== "string" ||
    !trustedTopicArns.includes(msg.TopicArn)
  ) {
    return reject(401, "untrusted topic");
  }
  const topicRegion = TOPIC_ARN.exec(msg.TopicArn)?.[1];
  if (!topicRegion) return reject(401, "untrusted topic");
  const certUrl = msg.SigningCertURL;
  if (!isSnsUrl(certUrl, topicRegion, CERT_PATH)) {
    return reject(401, "invalid signing certificate url");
  }
  const subscribeUrl = msg.SubscribeURL;
  if (type !== "Notification" && !isSnsUrl(subscribeUrl, topicRegion)) {
    return reject(401, "invalid subscribe url");
  }
  if (typeof msg.MessageId !== "string" || !msg.MessageId) {
    return reject(400, "missing message id");
  }

  try {
    if (!(await signatureValid(msg, certUrl))) {
      return reject(401, "invalid signature");
    }
  } catch (e) {
    // No answer is not a verdict: throwing makes ingest answer 500, so SNS
    // delivers again. A certificate that arrived but is unusable is a 401.
    if (e instanceof CertFetchError) throw e;
    return reject(401, "invalid signature");
  }

  // The verified envelope: parseWebhook unwraps `Message` and keeps the
  // envelope Timestamp as a fallback event time.
  if (type === "Notification") {
    return { ok: true, payload: msg, deliveryId: msg.MessageId };
  }

  if (type === "SubscriptionConfirmation") {
    try {
      const res = await fetch(String(subscribeUrl), {
        redirect: "manual",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      await res.body?.cancel();
      if (!res.ok) return reject(400, "subscription confirmation failed");
    } catch {
      return reject(400, "subscription confirmation failed");
    }
  }
  // An UnsubscribeConfirmation is acknowledged only: fetching its URL would
  // re-subscribe the endpoint.
  return { ok: true, handled: true, status: 200 };
}
