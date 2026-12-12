import { readCapped } from "../../shared/readCapped.js";
import type {
  OutboundPayload,
  SendResult,
  SesCredentials,
} from "../../shared/types.js";
import {
  assertRegion,
  awsClient,
  awsDomain,
  scrubCredentials,
} from "./sigv4.js";

/**
 * 10 MiB raw (bodies plus attachments). SES itself takes 40 MB after base64
 * (about 30 MiB raw), but a send reads every attachment and builds the base64
 * body in memory, in Convex's default runtime: this is held well below that
 * runtime's memory limit. The live probes (Task 14) measure the real ceiling.
 */
export const SES_MAX_BYTES = 10 * 1024 * 1024;

/**
 * The attachment file extensions SES refuses ("SES unsupported attachment
 * types"), in the order AWS lists them:
 * https://docs.aws.amazon.com/ses/latest/dg/attachments.html#mime-types
 * (checked 2026-12-12; 90 entries). SES rejects the whole message when one
 * attachment has one of these extensions.
 */
export const SES_REFUSED_EXTENSIONS: string[] = [
  ".ade",
  ".adp",
  ".app",
  ".asp",
  ".bas",
  ".bat",
  ".cer",
  ".chm",
  ".cmd",
  ".com",
  ".cpl",
  ".crt",
  ".csh",
  ".der",
  ".exe",
  ".fxp",
  ".gadget",
  ".hlp",
  ".hta",
  ".inf",
  ".ins",
  ".isp",
  ".its",
  ".js",
  ".jse",
  ".ksh",
  ".lib",
  ".lnk",
  ".mad",
  ".maf",
  ".mag",
  ".mam",
  ".maq",
  ".mar",
  ".mas",
  ".mat",
  ".mau",
  ".mav",
  ".maw",
  ".mda",
  ".mdb",
  ".mde",
  ".mdt",
  ".mdw",
  ".mdz",
  ".msc",
  ".msh",
  ".msh1",
  ".msh2",
  ".mshxml",
  ".msh1xml",
  ".msh2xml",
  ".msi",
  ".msp",
  ".mst",
  ".ops",
  ".pcd",
  ".pif",
  ".plg",
  ".prf",
  ".prg",
  ".reg",
  ".scf",
  ".scr",
  ".sct",
  ".shb",
  ".shs",
  ".sys",
  ".ps1",
  ".ps1xml",
  ".ps2",
  ".ps2xml",
  ".psc1",
  ".psc2",
  ".tmp",
  ".url",
  ".vb",
  ".vbe",
  ".vbs",
  ".vps",
  ".vsmacros",
  ".vss",
  ".vst",
  ".vsw",
  ".vxd",
  ".ws",
  ".wsc",
  ".wsf",
  ".wsh",
  ".xnk",
];

const SEND_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;

const THROTTLED = new Set([
  "TooManyRequestsException",
  "ThrottlingException",
  "Throttling",
  "RequestLimitExceeded",
]);

function toBase64(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes);
  const parts: string[] = [];
  for (let i = 0; i < view.length; i += 0x8000) {
    parts.push(String.fromCharCode(...view.subarray(i, i + 0x8000)));
  }
  return btoa(parts.join(""));
}

const utf8 = (Data: string) => ({ Data, Charset: "UTF-8" });

/** UTF-8 bytes per encoded word: 60 base64 chars + 12 of `=?UTF-8?B?…?=`. */
const WORD_BYTES = 45;

/** RFC 2047 `B` encoded words, never splitting a character between two. */
function encodeWords(text: string): string {
  const enc = new TextEncoder();
  const words: string[] = [];
  let chunk: number[] = [];
  const flush = () => {
    if (chunk.length === 0) return;
    words.push(`=?UTF-8?B?${btoa(String.fromCharCode(...chunk))}?=`);
    chunk = [];
  };
  for (const ch of text) {
    const b = enc.encode(ch);
    if (chunk.length + b.length > WORD_BYTES) flush();
    chunk.push(...b);
  }
  flush();
  return words.join(" ");
}

/**
 * SESv2 takes `FromEmailAddress` as a header value, so a display name
 * outside ASCII must be RFC 2047 encoded. An ASCII or bare From is sent as
 * given. (To, Cc and Reply-To are bare addresses: nothing to encode.)
 */
function encodeFrom(from: string): string {
  const text = from.trim();
  const open = text.lastIndexOf("<");
  const close = text.lastIndexOf(">");
  if (open === -1 || close < open) return text;
  let name = text.slice(0, open).trim();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ASCII range test
  if (/^[\x00-\x7f]*$/.test(name)) return text;
  if (name.length >= 2 && name.startsWith('"') && name.endsWith('"')) {
    name = name.slice(1, -1).replace(/\\(.)/g, "$1");
  }
  return `${encodeWords(name)} ${text.slice(open, close + 1)}`;
}

/** The error type from `x-amzn-ErrorType` (`Name:http://…`) or the body. */
function errorType(res: Response, json: Record<string, unknown>): string {
  const raw =
    res.headers.get("x-amzn-errortype") ??
    (typeof json.__type === "string" ? json.__type : "");
  const name = raw.split(":")[0] ?? "";
  return name.split("#").pop() ?? "";
}

export async function sendViaSes(
  creds: SesCredentials,
  msg: OutboundPayload,
): Promise<SendResult> {
  const region = assertRegion(creds.region);
  const destination: Record<string, string[]> = { ToAddresses: msg.to };
  if (msg.cc.length > 0) destination.CcAddresses = msg.cc;
  if (msg.bcc.length > 0) destination.BccAddresses = msg.bcc;

  // SES replaces any Message-ID with its own, so none is sent.
  const headers = msg.headers
    .filter((h) => h.name.toLowerCase() !== "message-id")
    .map((h) => ({ Name: h.name, Value: h.value }));

  const body: Record<string, unknown> = {
    FromEmailAddress: encodeFrom(msg.from),
    Destination: destination,
    Content: {
      Simple: {
        Subject: utf8(msg.subject),
        Body: {
          ...(msg.html !== undefined ? { Html: utf8(msg.html) } : {}),
          ...(msg.text !== undefined ? { Text: utf8(msg.text) } : {}),
        },
        ...(headers.length > 0 ? { Headers: headers } : {}),
        ...(msg.attachments.length > 0
          ? {
              // RawContent is base64 only on the wire. SES encodes each MIME
              // part as ContentTransferEncoding says, and its default (7bit)
              // turns every non-ASCII byte into U+FFFD.
              Attachments: msg.attachments.map((a) => ({
                FileName: a.filename,
                ContentType: a.contentType,
                RawContent: toBase64(a.content),
                ContentTransferEncoding: "BASE64",
                ContentDisposition:
                  a.disposition === "inline" ? "INLINE" : "ATTACHMENT",
                ...(a.contentId ? { ContentId: a.contentId } : {}),
              })),
            }
          : {}),
      },
    },
    ConfigurationSetName:
      (msg.stream === "bulk" ? creds.configurationSets.bulk : undefined) ??
      creds.configurationSets.transactional,
  };
  if (msg.replyTo.length > 0) body.ReplyToAddresses = msg.replyTo;
  if (msg.tenant) body.TenantName = msg.tenant;
  const tags = Object.entries(msg.tags).map(([Name, Value]) => ({
    Name,
    Value,
  }));
  if (tags.length > 0) body.EmailTags = tags;

  let res: Response;
  try {
    res = await awsClient(creds, "ses").fetch(
      `https://email.${region}.${awsDomain(region)}/v2/email/outbound-emails`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      },
    );
  } catch {
    // Fixed text: a network error message must never carry request details.
    return {
      ok: false,
      retryable: true,
      ambiguous: true,
      error: "SES request failed",
    };
  }

  let json: Record<string, unknown> = {};
  try {
    const bytes = await readCapped(res, MAX_RESPONSE_BYTES);
    const parsed: unknown = bytes
      ? JSON.parse(new TextDecoder().decode(bytes))
      : null;
    if (typeof parsed === "object" && parsed !== null) {
      json = parsed as Record<string, unknown>;
    }
  } catch {
    // Non-JSON body: fall through to the status handling.
  }

  if (res.ok) {
    if (typeof json.MessageId === "string" && json.MessageId) {
      const host = region === "us-east-1" ? "email" : region;
      return {
        ok: true,
        providerId: json.MessageId,
        rfcMessageId: `<${json.MessageId}@${host}.amazonses.com>`,
      };
    }
    // Not retryable: SES has no idempotency key, so a retry could double-send.
    return {
      ok: false,
      retryable: false,
      ambiguous: true,
      error: "SES accepted the request but returned no message id",
    };
  }

  const type = errorType(res, json);
  const text = typeof json.message === "string" ? json.message : "";
  const message = scrubCredentials(
    [type || `SES responded ${res.status}`, text].filter(Boolean).join(": "),
    creds,
  ).slice(0, 500);
  const retryable =
    res.status === 429 || res.status >= 500 || THROTTLED.has(type);
  // A 5xx may follow an acceptance, so the message may already be delivered.
  if (res.status >= 500) {
    return { ok: false, retryable, ambiguous: true, error: message };
  }
  return { ok: false, retryable, error: message };
}
