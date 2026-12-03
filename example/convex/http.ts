import { httpRouter } from "convex/server";
import { mail, need } from "./email";

const http = httpRouter();

// An absolute URL of the app's own page; it POSTs the `t` token it receives
// back to /email/unsubscribe to complete the unsubscribe.
const unsubscribedPage = `${need("EMAIL_APP_URL")}/unsubscribed`;

// Each configured provider keeps its own route; both stay mounted in a cutover.
http.route({
  path: "/email/webhook/resend",
  method: "POST",
  handler: mail.webhookHandler("resend"),
});
http.route({
  path: "/email/webhook/ses",
  method: "POST",
  handler: mail.webhookHandler("ses"),
});
// Tenants with their own provider accounts mount a tenant path segment.
http.route({
  pathPrefix: "/email/webhook/ses/",
  method: "POST",
  handler: mail.webhookHandler("ses", {
    tenantPathPrefix: "/email/webhook/ses/",
  }),
});

http.route({
  path: "/email/unsubscribe",
  method: "GET",
  handler: mail.unsubscribeHandler({ redirectTo: unsubscribedPage }),
});
http.route({
  path: "/email/unsubscribe",
  method: "POST",
  handler: mail.unsubscribeHandler({ redirectTo: unsubscribedPage }),
});

export default http;
