import {
  componentsGeneric,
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
export default http;
