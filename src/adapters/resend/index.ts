import { REFUSED_EXTENSIONS } from "../../shared/refusedFiles.js";
import type { ResendCredentials } from "../../shared/types.js";
import type { ProviderAdapter } from "../types.js";
import { fetchResendInbound } from "./inbound.js";
import { parseResendWebhook } from "./parse.js";
import { RESEND_MAX_BYTES, sendViaResend } from "./send.js";
import { verifyResendWebhook } from "./webhook.js";

export const resendAdapter: ProviderAdapter<ResendCredentials> = {
  name: "resend",
  capabilities: {
    tenants: false,
    listManagement: false,
    inbound: true,
    maxMessageBytes: RESEND_MAX_BYTES,
    maxAttachmentBytes: RESEND_MAX_BYTES,
    refusedExtensions: REFUSED_EXTENSIONS.resend,
    events: [
      "sent",
      "delivered",
      "delivery_delayed",
      "bounced",
      "complained",
      "failed",
    ],
  },
  send: sendViaResend,
  verifyWebhook: (creds, req) => verifyResendWebhook(creds, req),
  parseWebhook: parseResendWebhook,
  fetchInbound: fetchResendInbound,
};
