import type { VerifyResult, WebhookRequest } from "../../shared/types.js";

const TOLERANCE_SECONDS = 5 * 60;

function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const reject = (status: 401 | 400, reason: string): VerifyResult => ({
  ok: false,
  status,
  reason,
});

/** Svix signature scheme, on WebCrypto. */
export async function verifyResendWebhook(
  creds: { webhookSecret: string },
  req: WebhookRequest,
  nowMs: number = Date.now(),
): Promise<VerifyResult> {
  const header = (name: string) =>
    Object.entries(req.headers).find(([k]) => k.toLowerCase() === name)?.[1];
  const id = header("svix-id");
  const timestamp = header("svix-timestamp");
  const signatures = header("svix-signature");
  if (!id || !timestamp || !signatures) {
    return reject(400, "missing svix headers");
  }
  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return reject(401, "invalid timestamp");
  if (Math.abs(nowMs / 1000 - ts) > TOLERANCE_SECONDS) {
    return reject(401, "timestamp outside tolerance");
  }

  let key: CryptoKey;
  try {
    const raw = creds.webhookSecret.startsWith("whsec_")
      ? creds.webhookSecret.slice(6)
      : creds.webhookSecret;
    key = await crypto.subtle.importKey(
      "raw",
      fromBase64(raw),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
  } catch {
    return reject(401, "invalid signature");
  }

  const signed = new TextEncoder().encode(`${id}.${timestamp}.${req.body}`);
  let matched = false;
  for (const candidate of signatures.split(" ")) {
    const [version, sig] = candidate.split(",");
    if (version !== "v1" || !sig) continue;
    try {
      // `verify` compares in constant time.
      if (await crypto.subtle.verify("HMAC", key, fromBase64(sig), signed)) {
        matched = true;
      }
    } catch {
      // Malformed base64: not a match.
    }
  }
  if (!matched) return reject(401, "invalid signature");

  let payload: unknown;
  try {
    payload = JSON.parse(req.body);
  } catch {
    return reject(400, "body is not JSON");
  }
  return { ok: true, payload, deliveryId: id };
}
