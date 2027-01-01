import type { OutboundPayload, SendResult } from "../../shared/types.js";

export const RESEND_API = "https://api.resend.com";

/**
 * 10 MiB raw (bodies plus attachments). Resend itself takes 40 MB after base64
 * (about 30 MiB raw), but a send reads every attachment and builds the base64
 * body in memory, in Convex's default runtime: this is held well below that
 * runtime's memory limit. The live probes (Task 14) measure the real ceiling.
 */
export const RESEND_MAX_BYTES = 10 * 1024 * 1024;

/** Provider error text kept on a failed message, at most. */
const MAX_ERROR = 1000;

/** The reserved tag that carries the component message id (idempotency key). */
export const MESSAGE_TAG = "cx_message";

function toBase64(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes);
  const parts: string[] = [];
  for (let i = 0; i < view.length; i += 0x8000) {
    parts.push(String.fromCharCode(...view.subarray(i, i + 0x8000)));
  }
  return btoa(parts.join(""));
}

/**
 * `send` validates app tags against Resend's charset, so every app tag goes
 * through; reserved `cx_` entries never go to Resend.
 */
function resendTags(tags: Record<string, string>) {
  return Object.entries(tags)
    .filter(([name]) => !name.startsWith("cx_"))
    .map(([name, value]) => ({ name, value }));
}

function scrub(text: string, apiKey: string): string {
  return apiKey ? text.split(apiKey).join("[redacted]") : text;
}

export async function sendViaResend(
  creds: { apiKey: string },
  msg: OutboundPayload,
): Promise<SendResult> {
  const headers: Record<string, string> = {};
  for (const h of msg.headers) headers[h.name] = h.value;

  const body: Record<string, unknown> = {
    from: msg.from,
    to: msg.to,
    subject: msg.subject,
  };
  if (msg.cc.length > 0) body.cc = msg.cc;
  if (msg.bcc.length > 0) body.bcc = msg.bcc;
  if (msg.replyTo.length > 0) body.reply_to = msg.replyTo;
  if (msg.html !== undefined) body.html = msg.html;
  if (msg.text !== undefined) body.text = msg.text;
  if (Object.keys(headers).length > 0) body.headers = headers;
  if (msg.attachments.length > 0) {
    body.attachments = msg.attachments.map((a) => ({
      filename: a.filename,
      content: toBase64(a.content),
      content_type: a.contentType,
      ...(a.contentId ? { content_id: a.contentId } : {}),
    }));
  }
  const tags = resendTags(msg.tags);
  if (tags.length > 0) body.tags = tags;

  const requestHeaders: Record<string, string> = {
    Authorization: `Bearer ${creds.apiKey}`,
    "Content-Type": "application/json",
  };
  const idempotencyKey = msg.tags[MESSAGE_TAG];
  if (idempotencyKey) requestHeaders["Idempotency-Key"] = idempotencyKey;

  let res: Response;
  try {
    res = await fetch(`${RESEND_API}/emails`, {
      method: "POST",
      headers: requestHeaders,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    // Fixed text: a network error message must never carry request details.
    return {
      ok: false,
      retryable: true,
      ambiguous: true,
      error: "Resend request failed",
    };
  }

  let json: { id?: unknown; message?: unknown; name?: unknown } = {};
  try {
    json = (await res.json()) as typeof json;
  } catch {
    // Non-JSON body: fall through to the status handling.
  }

  if (res.ok) {
    if (typeof json.id === "string" && json.id) {
      return { ok: true, providerId: json.id };
    }
    // The Idempotency-Key makes a retry safe.
    return {
      ok: false,
      retryable: true,
      ambiguous: true,
      error: "Resend accepted the request but returned no id",
    };
  }

  const message =
    typeof json.message === "string" && json.message
      ? scrub(json.message, creds.apiKey).slice(0, MAX_ERROR)
      : `Resend responded ${res.status}`;
  // An exhausted quota stays exhausted for hours: retrying only burns attempts.
  const quota =
    res.status === 429 &&
    (json.name === "daily_quota_exceeded" ||
      json.name === "monthly_quota_exceeded");
  const retryable =
    (res.status === 429 && !quota) ||
    res.status >= 500 ||
    (res.status === 409 && json.name === "concurrent_idempotent_requests");
  // A 5xx may follow an acceptance, so the message may already be delivered.
  if (res.status >= 500) {
    return { ok: false, retryable, ambiguous: true, error: message };
  }
  return { ok: false, retryable, error: message };
}
