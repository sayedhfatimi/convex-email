import type { Keep } from "../shared/largeMime.js";
import type {
  Capabilities,
  OutboundPayload,
  ParsedInbound,
  ParsedWebhook,
  SendResult,
  VerifyResult,
} from "../shared/types.js";
import type { ProviderAdapter } from "./types.js";

export type FakeScript = {
  /** Results returned by `send`, in order. Once exhausted, sends succeed. */
  sendResults: SendResult[];
  verify: VerifyResult;
  capabilities: Partial<Capabilities>;
  /** Canned result of `parseWebhook`. */
  parsed: ParsedWebhook;
  /** Canned result of `fetchInbound`. */
  inbound: ParsedInbound;
};

const defaultCapabilities = (): Capabilities => ({
  tenants: true,
  listManagement: true,
  inbound: true,
  maxMessageBytes: 40 * 1024 * 1024,
  maxAttachmentBytes: 40 * 1024 * 1024,
  refusedExtensions: [],
  events: [
    "sent",
    "delivered",
    "delivery_delayed",
    "bounced",
    "complained",
    "failed",
    "rejected",
  ],
});

const emptyInbound = (): ParsedInbound => ({
  references: [],
  from: { address: "sender@example.com" },
  to: [],
  cc: [],
  replyTo: [],
  subject: "",
  headers: [],
  attachments: [],
});

export function createFakeAdapter(
  script: Partial<FakeScript> = {},
): ProviderAdapter<{ provider: "fake" }> & { sent: OutboundPayload[] } {
  const sent: OutboundPayload[] = [];
  let next = 0;
  return {
    // "resend" only because `name` is typed `ProviderName`; the registry keys
    // by provider name, so tests may install this fake under any name.
    name: "resend",
    capabilities: { ...defaultCapabilities(), ...script.capabilities },
    sent,
    async send(_creds, msg) {
      sent.push(msg);
      const scripted = script.sendResults?.[next];
      next += 1;
      return scripted ?? { ok: true, providerId: `fake-${next}` };
    },
    async verifyWebhook(_creds, req) {
      return (
        script.verify ?? {
          ok: true,
          payload: JSON.parse(req.body || "{}"),
          deliveryId: "fake-delivery",
        }
      );
    },
    parseWebhook() {
      return script.parsed ?? { events: [], inbound: [], ignored: 0 };
    },
    async fetchInbound() {
      return script.inbound ?? emptyInbound();
    },
  };
}

/** Keeps the files of a large mail in memory; `over` is for lower limits. */
export function createFakeKeep(
  over: Partial<Keep> = {},
): Keep & { files: Blob[] } {
  const files: Blob[] = [];
  return {
    maxWhole: 1_000_000_000,
    maxBodies: 1_000_000_000,
    maxFile: 1_000_000_000,
    files,
    store: async (file) => {
      const hash = await crypto.subtle.digest(
        "SHA-256",
        await file.arrayBuffer(),
      );
      files.push(file);
      return {
        storageId: `${files.length - 1}`,
        size: file.size,
        sha256: Array.from(new Uint8Array(hash), (b) =>
          b.toString(16).padStart(2, "0"),
        ).join(""),
      };
    },
    ...over,
  };
}
