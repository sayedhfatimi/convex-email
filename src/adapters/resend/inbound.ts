import { parseAddressList } from "../../shared/address.js";
import { toVerdict } from "../../shared/authResults.js";
import type { Keep } from "../../shared/largeMime.js";
import { addressesFromHeaders } from "../../shared/mime.js";
import {
  discardBody,
  readCapped,
  readCappedBlob,
} from "../../shared/readCapped.js";
import { citedIn, decodedHeader } from "../../shared/threading.js";
import type {
  Addr,
  InboundNotification,
  ParsedAttachment,
  ParsedInbound,
} from "../../shared/types.js";
import { RESEND_API, RESEND_MAX_BYTES } from "./send.js";

const MAX_ATTACHMENTS = 100;
/** Of all the attachments together, as much as a mail of 40 MB can have. */
const MAX_TOTAL_BYTES = 42 * 1024 * 1024;

type Json = Record<string, unknown>;

const isObject = (x: unknown): x is Json =>
  typeof x === "object" && x !== null && !Array.isArray(x);
const str = (x: unknown): string => (typeof x === "string" ? x : "");

/**
 * A Receiving API response is read through `readCapped` at the message cap.
 * In Resend's default `html_format` (`data_uri`) inline images ride inside
 * `html` as base64, and Resend inlines HTML up to about 100 MB: an unbounded
 * read could exhaust the action's memory on every attempt.
 */
async function getJson(
  apiKey: string,
  path: string,
  tooLarge: string,
): Promise<Json> {
  let res: Response;
  try {
    res = await fetch(`${RESEND_API}${path}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new Error("Resend receiving fetch failed");
  }
  if (!res.ok) {
    await discardBody(res);
    throw new Error(`Resend receiving fetch failed (${res.status})`);
  }
  let body: ArrayBuffer | null;
  try {
    body = await readCapped(res, RESEND_MAX_BYTES);
  } catch {
    throw new Error("Resend receiving fetch failed");
  }
  if (!body) throw new Error(tooLarge);
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(body));
  } catch {
    throw new Error("Resend receiving fetch failed");
  }
  if (!isObject(json)) throw new Error("Resend receiving fetch failed");
  return json;
}

/** Resend returns headers as an object or as `{ name, value }[]`. */
function normalizeHeaders(raw: unknown): { name: string; value: string }[] {
  const out: { name: string; value: string }[] = [];
  if (Array.isArray(raw)) {
    for (const h of raw) {
      if (isObject(h) && typeof h.name === "string") {
        out.push({ name: h.name, value: str(h.value) });
      }
    }
  } else if (isObject(raw)) {
    for (const [name, value] of Object.entries(raw)) {
      for (const v of Array.isArray(value) ? value : [value]) {
        if (typeof v === "string") out.push({ name, value: v });
      }
    }
  }
  return out;
}

function headerValue(
  headers: { name: string; value: string }[],
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  return headers.find((h) => h.name.toLowerCase() === lower)?.value;
}

function addrs(raw: unknown): Addr[] {
  const list = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : [];
  return parseAddressList(
    list.filter((x): x is string => typeof x === "string"),
  );
}

function stripAngles(id: string): string {
  return id.trim().replace(/^<|>$/g, "");
}

/** A byte count as a number or a numeric string; anything else is unknown. */
function sizeOf(x: unknown): number | undefined {
  const n =
    typeof x === "number"
      ? x
      : typeof x === "string" && /^\d+$/.test(x.trim())
        ? Number(x)
        : NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** The header's display name, only when it names the same address as `from`. */
function displayName(
  headerFrom: string | undefined,
  from: Addr,
): string | undefined {
  if (!headerFrom) return undefined;
  const [h] = parseAddressList([headerFrom]);
  if (!h?.name || h.address.toLowerCase() !== from.address.toLowerCase()) {
    return undefined;
  }
  return h.name;
}

/** Resend JSON-quotes the Date header; strip one pair of quotes. */
function headerDate(raw: string | undefined): number {
  let v = (raw ?? "").trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    v = v.slice(1, -1).trim();
  }
  return v ? Date.parse(v) : Number.NaN;
}

/** Null when the attachment was skipped for its size, or couldn't be stored. */
async function fetchAttachment(
  apiKey: string,
  emailId: string,
  meta: Json,
  limit: number,
  take: (
    file: Blob,
  ) => Promise<Pick<ParsedAttachment, "content" | "stored"> | null>,
): Promise<ParsedAttachment | null> {
  const id = str(meta.id);
  if (!id) return null;
  const listed = sizeOf(meta.size);
  if (listed !== undefined && listed > limit) return null;
  const detail = await getJson(
    apiKey,
    `/emails/receiving/${encodeURIComponent(emailId)}/attachments/${encodeURIComponent(id)}`,
    "Resend attachment details exceed the size limit",
  );
  const declared = sizeOf(detail.size);
  if (declared !== undefined && declared > limit) return null;
  const url = str(detail.download_url);
  let parsed: URL | null = null;
  try {
    parsed = new URL(url);
  } catch {
    parsed = null;
  }
  if (parsed?.protocol !== "https:") {
    throw new Error("Resend attachment download url is not https");
  }
  let res: Response;
  try {
    // No Authorization header: the download url is a pre-signed link. A
    // redirect could leave https, so none is followed.
    res = await fetch(parsed.toString(), {
      redirect: "manual",
      signal: AbortSignal.timeout(60_000),
    });
  } catch {
    throw new Error("Resend attachment download failed");
  }
  if (
    res.type === "opaqueredirect" ||
    (res.status >= 300 && res.status < 400)
  ) {
    await discardBody(res);
    throw new Error("Resend attachment download was redirected");
  }
  if (!res.ok) {
    await discardBody(res);
    throw new Error(`Resend attachment download failed (${res.status})`);
  }
  const source = { ...detail, ...meta };
  const contentType = str(source.content_type) || "application/octet-stream";
  let file: Blob | null;
  try {
    file = await readCappedBlob(res, limit, contentType);
  } catch {
    throw new Error("Resend attachment download failed");
  }
  if (!file) return null;
  const taken = await take(file);
  if (!taken) return null;
  const contentId = stripAngles(str(source.content_id));
  const disposition =
    str(source.content_disposition).toLowerCase() === "inline" ||
    (!source.content_disposition && contentId)
      ? "inline"
      : "attachment";
  return {
    filename: str(source.filename) || "attachment",
    contentType,
    size: file.size,
    ...(contentId ? { contentId } : {}),
    disposition,
    ...taken,
  };
}

export async function fetchResendInbound(
  creds: { apiKey: string },
  n: InboundNotification,
  keep: Keep,
): Promise<ParsedInbound> {
  if (n.location.kind !== "resend") {
    throw new Error("not a Resend inbound notification");
  }
  const emailId = n.location.emailId;
  const full = await getJson(
    creds.apiKey,
    `/emails/receiving/${encodeURIComponent(emailId)}`,
    "Resend inbound message exceeds the size limit",
  );

  const headers = normalizeHeaders(full.headers);
  // Message-IDs keep their angle brackets, as stored for every other source
  // (the pipeline normalises them again, so a bare id still matches).
  const messageId = decodedHeader(
    str(full.message_id) || headerValue(headers, "Message-ID") || "",
  ).trim();
  const all = (name: string) =>
    headers
      .filter((h) => h.name.toLowerCase() === name)
      .map((h) => decodedHeader(h.value));
  const bare =
    addrs(full.from)[0] ?? (n.from ? { address: n.from } : undefined);
  const name = bare && displayName(headerValue(headers, "From"), bare);
  const from = bare && (name ? { ...bare, name } : bare);
  let date = headerDate(headerValue(headers, "Date"));
  if (Number.isNaN(date)) date = Date.parse(str(full.created_at));

  const auth = isObject(full.authentication) ? full.authentication : {};
  const verdicts: NonNullable<ParsedInbound["verdicts"]> = {};
  for (const k of ["spf", "dkim", "dmarc"] as const) {
    const v = toVerdict(auth[k]);
    if (v) verdicts[k] = v;
  }

  const attachments: ParsedAttachment[] = [];
  const listed = Array.isArray(full.attachments) ? full.attachments : [];
  let truncated = listed.length > MAX_ATTACHMENTS;
  let total = 0;
  /** As many as one message can have in memory; the others are stored at once. */
  let inMemory = 0;
  for (const meta of listed.slice(0, MAX_ATTACHMENTS)) {
    if (!isObject(meta)) continue;
    const limit = Math.min(keep.maxFile, MAX_TOTAL_BYTES - total);
    const a = await fetchAttachment(
      creds.apiKey,
      emailId,
      meta,
      limit,
      async (file) => {
        if (inMemory + file.size > RESEND_MAX_BYTES) {
          const stored = await keep.store(file);
          return stored && { content: new ArrayBuffer(0), stored };
        }
        inMemory += file.size;
        return { content: await file.arrayBuffer() };
      },
    );
    if (!a) {
      truncated = true;
      continue;
    }
    total += a.size;
    attachments.push(a);
  }

  // The headers carry the visible To and Cc. The payload's `to` is the
  // delivery recipient, so for Bcc'd mail it names our address instead: with
  // headers, a To or Cc that names no one (none sent, or an empty group) is
  // empty. The payload's fields are used only when Resend sent no headers.
  const visible = (name: string, payload: unknown): Addr[] =>
    addressesFromHeaders(headers, name) ??
    (headers.length > 0 ? [] : addrs(payload));

  return {
    ...(messageId ? { messageId } : {}),
    ...citedIn(all("in-reply-to"), all("references")),
    from: from ?? { address: "" },
    to: visible("To", full.to),
    cc: visible("Cc", full.cc),
    replyTo: addrs(full.reply_to),
    subject: str(full.subject),
    ...(str(full.text) ? { text: str(full.text) } : {}),
    ...(str(full.html) ? { html: str(full.html) } : {}),
    headers,
    ...(Number.isNaN(date) ? {} : { date }),
    attachments,
    ...(truncated ? { truncated: true } : {}),
    ...(Object.keys(verdicts).length > 0 ? { verdicts } : {}),
  };
}
