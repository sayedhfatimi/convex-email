import type { Keep } from "../shared/largeMime.js";
import type {
  AdapterOptions,
  Capabilities,
  InboundNotification,
  OutboundPayload,
  ParsedInbound,
  ParsedWebhook,
  ProviderName,
  SendResult,
  VerifyResult,
  WebhookRequest,
} from "../shared/types.js";

export type { AdapterOptions };

export interface ProviderAdapter<C> {
  name: ProviderName;
  capabilities: Capabilities;
  send(creds: C, msg: OutboundPayload): Promise<SendResult>;
  verifyWebhook(creds: C, req: WebhookRequest): Promise<VerifyResult>;
  parseWebhook(
    payload: unknown,
    deliveryId: string,
    options: AdapterOptions,
  ): ParsedWebhook;
  /** `keep` is for what is too large to be in memory with the rest of a mail. */
  fetchInbound(
    creds: C,
    n: InboundNotification,
    keep: Keep,
  ): Promise<ParsedInbound>;
}
