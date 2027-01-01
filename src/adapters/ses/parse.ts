import type { Verdict } from "../../shared/authResults.js";
import type {
  AdapterOptions,
  EventType,
  InboundNotification,
  NormalizedEvent,
  ParsedWebhook,
  ScanVerdict,
} from "../../shared/types.js";

type Json = Record<string, unknown>;

const EVENT_TYPES: Record<string, EventType> = {
  Send: "sent",
  Delivery: "delivered",
  DeliveryDelay: "delivery_delayed",
  Bounce: "bounced",
  Complaint: "complained",
  Reject: "rejected",
  "Rendering Failure": "failed",
};

const isObject = (x: unknown): x is Json =>
  typeof x === "object" && x !== null && !Array.isArray(x);
const section = (parent: Json, key: string): Json => {
  const v = parent[key];
  return isObject(v) ? v : {};
};
const str = (x: unknown): string => (typeof x === "string" ? x : "");
const strings = (x: unknown): string[] =>
  Array.isArray(x) ? x.filter((v): v is string => typeof v === "string") : [];

/** `emailAddress` of each `{ emailAddress }` entry. */
function addressesOf(x: unknown): string[] {
  if (!Array.isArray(x)) return [];
  return x.flatMap((r) =>
    isObject(r) && typeof r.emailAddress === "string" ? [r.emailAddress] : [],
  );
}

function bounceType(raw: unknown): NormalizedEvent["bounceType"] {
  const t = str(raw).toLowerCase();
  if (t === "permanent") return "hard";
  if (t === "transient") return "soft";
  return "undetermined";
}

const VERDICTS: Record<string, Verdict> = {
  PASS: "pass",
  FAIL: "fail",
  GRAY: "neutral",
  PROCESSING_FAILED: "temperror",
};

/** Spam and virus results keep SES's own four words, apart from each other. */
const SCAN_VERDICTS: Record<string, ScanVerdict> = {
  PASS: "pass",
  FAIL: "fail",
  GRAY: "gray",
  PROCESSING_FAILED: "processing_failed",
};

/** The status in our words; one `words` doesn't list (`DISABLED`) is absent. */
function verdictOf<V>(
  words: Record<string, V>,
  receipt: Json,
  key: string,
): V | undefined {
  const status = str(section(receipt, key).status);
  return Object.hasOwn(words, status) ? words[status] : undefined;
}

function bracketed(id: string): string {
  const t = id.trim();
  return t.startsWith("<") ? t : `<${t}>`;
}

/** First parseable candidate; the SNS envelope Timestamp, then now, last. */
function stamp(fallback: string, ...candidates: unknown[]): number {
  for (const c of [...candidates, fallback]) {
    const t = Date.parse(str(c));
    if (!Number.isNaN(t)) return t;
  }
  return Date.now();
}

/**
 * What each event type contributes: recipients, a timestamp and a detail.
 * `named` is false only when a per-recipient event falls back to the
 * message's `destination`: then SES didn't say which recipient it was.
 * Whole-message events (Send, Reject, Rendering Failure) name `destination`.
 */
function eventParts(
  eventType: string,
  payload: Json,
  mail: Json,
  fallback: string,
): { recipients: string[]; named: boolean; at: number; detail?: string } {
  const destination = strings(mail.destination);
  switch (eventType) {
    case "Delivery": {
      const d = section(payload, "delivery");
      const recipients = strings(d.recipients);
      return {
        recipients: recipients.length > 0 ? recipients : destination,
        named: recipients.length > 0,
        at: stamp(fallback, d.timestamp, mail.timestamp),
        detail: str(d.smtpResponse) || undefined,
      };
    }
    case "DeliveryDelay": {
      const d = section(payload, "deliveryDelay");
      const delayed = addressesOf(d.delayedRecipients);
      return {
        recipients: delayed.length > 0 ? delayed : destination,
        named: delayed.length > 0,
        at: stamp(fallback, d.timestamp, mail.timestamp),
        detail: str(d.delayType) || undefined,
      };
    }
    case "Bounce": {
      const b = section(payload, "bounce");
      const bounced = addressesOf(b.bouncedRecipients);
      const first = Array.isArray(b.bouncedRecipients)
        ? b.bouncedRecipients[0]
        : undefined;
      const diagnostic = isObject(first) ? str(first.diagnosticCode) : "";
      const kind = [str(b.bounceType), str(b.bounceSubType)]
        .filter(Boolean)
        .join("/");
      return {
        recipients: bounced.length > 0 ? bounced : destination,
        named: bounced.length > 0,
        at: stamp(fallback, b.timestamp, mail.timestamp),
        detail: [kind, diagnostic].filter(Boolean).join(": ") || undefined,
      };
    }
    case "Complaint": {
      const c = section(payload, "complaint");
      const complained = addressesOf(c.complainedRecipients);
      return {
        recipients: complained.length > 0 ? complained : destination,
        named: complained.length > 0,
        at: stamp(fallback, c.timestamp, mail.timestamp),
        detail: str(c.complaintFeedbackType) || undefined,
      };
    }
    case "Reject":
      return {
        recipients: destination,
        named: true,
        at: stamp(fallback, mail.timestamp),
        detail: str(section(payload, "reject").reason) || undefined,
      };
    case "Rendering Failure":
      return {
        recipients: destination,
        named: true,
        at: stamp(fallback, mail.timestamp),
        detail:
          str(section(payload, "failure").errorMessage) ||
          str(section(payload, "renderingFailure").errorMessage) ||
          undefined,
      };
    default:
      return {
        recipients: destination,
        named: true,
        at: stamp(fallback, mail.timestamp),
      };
  }
}

function parseReceipt(payload: Json): InboundNotification | null {
  const mail = section(payload, "mail");
  const receipt = section(payload, "receipt");
  const action = section(receipt, "action");
  const bucket = str(action.bucketName);
  const key = str(action.objectKey);
  const providerId = str(mail.messageId);
  if (!providerId || !bucket || !key) return null;
  const recipients = strings(receipt.recipients);
  const from =
    str(mail.source) || strings(section(mail, "commonHeaders").from)[0];
  const rfcMessageId = str(section(mail, "commonHeaders").messageId);
  const verdicts: InboundNotification["verdicts"] = {};
  for (const [name, field] of [
    ["spf", "spfVerdict"],
    ["dkim", "dkimVerdict"],
    ["dmarc", "dmarcVerdict"],
  ] as const) {
    const v = verdictOf(VERDICTS, receipt, field);
    if (v) verdicts[name] = v;
  }
  for (const [name, field] of [
    ["spam", "spamVerdict"],
    ["virus", "virusVerdict"],
  ] as const) {
    const v = verdictOf(SCAN_VERDICTS, receipt, field);
    if (v) verdicts[name] = v;
  }
  return {
    providerId,
    recipients: recipients.length > 0 ? recipients : strings(mail.destination),
    ...(from ? { from } : {}),
    ...(rfcMessageId ? { rfcMessageId } : {}),
    location: { kind: "s3", bucket, key },
    ...(Object.keys(verdicts).length > 0 ? { verdicts } : {}),
  };
}

/**
 * Takes the verified SNS envelope (its `Message` is the SES JSON); the bare
 * SES JSON is accepted too.
 */
export function parseSesWebhook(
  payload: unknown,
  deliveryId: string,
  _options: AdapterOptions,
): ParsedWebhook {
  const result: ParsedWebhook = { events: [], inbound: [], ignored: 0 };
  let body = payload;
  let envelopeTimestamp = "";
  if (isObject(body) && body.Type === "Notification" && "Message" in body) {
    envelopeTimestamp = str(body.Timestamp);
    try {
      body = JSON.parse(str(body.Message));
    } catch {
      body = null;
    }
  }
  if (!isObject(body)) {
    result.ignored = 1;
    return result;
  }

  if (body.notificationType === "Received") {
    const inbound = parseReceipt(body);
    if (inbound) result.inbound.push(inbound);
    else result.ignored = 1;
    return result;
  }

  const eventType = str(body.eventType);
  const type = EVENT_TYPES[eventType];
  const mail = section(body, "mail");
  const providerId = str(mail.messageId);
  if (!type || !providerId) {
    result.ignored = 1;
    return result;
  }
  const parts = eventParts(eventType, body, mail, envelopeTimestamp);
  const event: NormalizedEvent = {
    providerId,
    providerEventId: deliveryId,
    type,
    at: parts.at,
    recipients: parts.recipients,
    recipientsNamed: parts.named,
  };
  if (type === "bounced") {
    event.bounceType = bounceType(section(body, "bounce").bounceType);
  }
  if (parts.detail) event.detail = parts.detail.slice(0, 500);
  if (type === "sent") {
    const rfc = str(section(mail, "commonHeaders").messageId).trim();
    // Real SES puts its bare internal id here (no "@"), which no reply will
    // ever cite; only a full Message-ID is authoritative. Otherwise keep the
    // `<id@region.amazonses.com>` stored at send time.
    if (rfc.replace(/^<|>$/g, "").includes("@")) {
      event.rfcMessageId = bracketed(rfc);
    }
  }
  result.events.push(event);
  return result;
}
