import {
  componentsGeneric,
  httpActionGeneric,
  httpRouter,
  makeFunctionReference,
} from "convex/server";
import { Email, type EmailOptions } from "../../src/client/index.js";
import type { ComponentApi } from "../../src/component/_generated/component.js";

/** A route table for client tests: no `redirectTo`, so GET renders the confirm page. */
const mail = new Email(componentsGeneric().email as unknown as ComponentApi, {
  providers: ["resend"],
  sendVia: "resend",
  credentials: makeFunctionReference<"action">(
    "credentials:get",
  ) as unknown as EmailOptions["credentials"],
  testMode: false,
  unsubscribe: { url: "https://app.example/unsub" },
});

const http = httpRouter();
http.route({
  path: "/unsub",
  method: "GET",
  handler: mail.unsubscribeHandler(),
});
http.route({
  path: "/unsub",
  method: "POST",
  handler: mail.unsubscribeHandler(),
});

// Webhook routes: the component's own handler, and an app route that calls
// `mail.handleWebhook` itself (as an app filtering foreign events would).
http.route({
  path: "/webhook",
  method: "POST",
  handler: mail.webhookHandler("resend"),
});
http.route({
  pathPrefix: "/webhook/",
  method: "POST",
  handler: mail.webhookHandler("resend", { tenantPathPrefix: "/webhook/" }),
});
http.route({
  path: "/own/webhook",
  method: "POST",
  handler: httpActionGeneric(async (ctx, request) =>
    mail.handleWebhook(ctx, request, "resend"),
  ),
});
http.route({
  path: "/own/webhook-t1",
  method: "POST",
  handler: httpActionGeneric(async (ctx, request) =>
    mail.handleWebhook(ctx, request, "resend", { tenant: "t1" }),
  ),
});
export default http;
