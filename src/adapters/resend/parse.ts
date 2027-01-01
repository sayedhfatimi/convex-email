import { domainOf, parseAddressList } from "../../shared/address.js";
import type {
  AdapterOptions,
  EventType,
  NormalizedEvent,
  ParsedWebhook,
} from "../../shared/types.js";

type Json = Record<string, unknown>;

const EVENT_TYPES: Record<string, EventType> = {
  "email.sent": "sent",
  "email.delivered": "delivered",
  "email.delivery_delayed": "delivery_delayed",
  "email.bounced": "bounced",
  "email.complained": "complained",
  "email.failed": "failed",
};

const isObject = (x: unknown): x is Json =>
  typeof x === "object" && x !== null && !Array.isArray(x);

const asList = (x: unknown): string[] =>
  typeof x === "string" ? [x] : Array.isArray(x) ? x.filter(isString) : [];

function isString(x: unknown): x is string {
  return typeof x === "string";
}

function addresses(...fields: unknown[]): string[] {
  const out: string[] = [];
  for (const f of fields) {
    for (const a of parseAddressList(asList(f))) {
      if (a.address && !out.includes(a.address)) out.push(a.address);
    }
  }
  return out;
}

function bounceType(raw: unknown): NormalizedEvent["bounceType"] {
  const t = typeof raw === "string" ? raw.toLowerCase() : "";
  if (t === "permanent") return "hard";
  if (t === "transient") return "soft";
  return "undetermined";
}

function detailOf(type: EventType, data: Json): string | undefined {
  const section = (k: string) => (isObject(data[k]) ? (data[k] as Json) : {});
  const text =
    type === "bounced"
      ? section("bounce").message
      : type === "failed"
        ? section("failed").reason
        : undefined;
  return typeof text === "string" && text ? text : undefined;
}

export function parseResendWebhook(
  payload: unknown,
  deliveryId: string,
  options: AdapterOptions,
): ParsedWebhook {
  const result: ParsedWebhook = { events: [], inbound: [], ignored: 0 };
  if (!isObject(payload) || typeof payload.type !== "string") {
    result.ignored = 1;
    return result;
  }
  const data = isObject(payload.data) ? payload.data : {};
  const emailId = typeof data.email_id === "string" ? data.email_id : "";

  if (payload.type === "email.received") {
    // `received_for` is Resend's delivery-recipient list (from the `for`
    // clause of the message's `Received` headers). Bcc'd mail names our
    // address only there, so it counts for the own-domain check. `recipients`
    // is `received_for` when present, else the headers, and keeps only our
    // own domains: on a shared account both can name other products' mail.
    const deliveredFor = addresses(data.received_for);
    const headers = addresses(data.to, data.cc, data.bcc);
    const own = new Set(
      (options.resend?.ownDomains ?? []).map((d) => d.toLowerCase()),
    );
    const isOwn = (r: string) => own.has(domainOf(r));
    const recipients = (
      deliveredFor.length > 0 ? deliveredFor : headers
    ).filter(isOwn);
    // Resend delivers every domain on the account to every webhook: only mail
    // for a domain this deployment owns is ours.
    const ours = [...deliveredFor, ...headers].some(isOwn);
    if (emailId && own.size === 0) {
      // A misconfiguration, not someone else's mail: with no ownDomains no
      // message can be ours, and nothing else would say why it vanished.
      // (Mail for a configured domain that isn't ours stays silent: that is
      // normal on a shared Resend account.)
      console.error(
        `[convex-email] Resend inbound message ${emailId} dropped: resend.ownDomains is empty, so no Resend inbound mail can be accepted. To receive mail on Resend, list "resend" in providers and set resend.ownDomains to your receiving domains. If this deployment receives no mail on Resend, unsubscribe its Resend webhook from email.received.`,
      );
    }
    if (!emailId || !ours) {
      result.ignored = 1;
      return result;
    }
    const from = addresses(data.from)[0];
    result.inbound.push({
      providerId: emailId,
      recipients,
      ...(from ? { from } : {}),
      ...(typeof data.message_id === "string" && data.message_id
        ? { rfcMessageId: data.message_id }
        : {}),
      location: { kind: "resend", emailId },
    });
    return result;
  }

  const type = EVENT_TYPES[payload.type];
  if (!type || !emailId) {
    result.ignored = 1;
    return result;
  }
  const stamp = Date.parse(String(payload.created_at ?? data.created_at ?? ""));
  const event: NormalizedEvent = {
    providerId: emailId,
    providerEventId: deliveryId,
    type,
    at: Number.isNaN(stamp) ? Date.now() : stamp,
    recipients: addresses(data.to),
    // Resend's `data.to` is the message's To list as far as its docs say
    // (they don't promise it is narrowed to the bounced or complaining
    // address), and the payload has no Cc or Bcc.
    recipientsNamed: false,
  };
  if (type === "bounced") {
    event.bounceType = bounceType(
      isObject(data.bounce) ? data.bounce.type : undefined,
    );
  }
  const detail = detailOf(type, data);
  if (detail) event.detail = detail;
  if (typeof data.message_id === "string" && data.message_id) {
    event.rfcMessageId = data.message_id;
  }
  result.events.push(event);
  return result;
}
