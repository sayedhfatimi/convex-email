import { REFUSED_EXTENSIONS } from "../../shared/refusedFiles.js";
import type { SesCredentials } from "../../shared/types.js";
import type { ProviderAdapter } from "../types.js";
import { fetchSesInbound } from "./inbound.js";
import { parseSesWebhook } from "./parse.js";
import { SES_MAX_BYTES, sendViaSes } from "./send.js";
import { verifySnsWebhook } from "./sns.js";

export const sesAdapter: ProviderAdapter<SesCredentials> = {
  name: "ses",
  capabilities: {
    tenants: true,
    listManagement: true,
    inbound: true,
    maxMessageBytes: SES_MAX_BYTES,
    maxAttachmentBytes: SES_MAX_BYTES,
    refusedExtensions: REFUSED_EXTENSIONS.ses,
    events: [
      "sent",
      "delivered",
      "delivery_delayed",
      "bounced",
      "complained",
      "rejected",
      "failed",
    ],
  },
  send: sendViaSes,
  verifyWebhook: (creds, req) => verifySnsWebhook(creds.trustedTopicArns, req),
  parseWebhook: parseSesWebhook,
  fetchInbound: fetchSesInbound,
};
