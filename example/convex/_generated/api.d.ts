/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as email from "../email.js";
import type * as guides_auditTrail from "../guides/auditTrail.js";
import type * as guides_forwardToPerson from "../guides/forwardToPerson.js";
import type * as guides_newsletter from "../guides/newsletter.js";
import type * as guides_replyByEmail from "../guides/replyByEmail.js";
import type * as guides_supportDesk from "../guides/supportDesk.js";
import type * as guides_teamInbox from "../guides/teamInbox.js";
import type * as http from "../http.js";
import type * as probes from "../probes.js";
import type * as readmeExamples from "../readmeExamples.js";
import type * as referenceNames from "../referenceNames.js";
import type * as referenceSignatures from "../referenceSignatures.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  email: typeof email;
  "guides/auditTrail": typeof guides_auditTrail;
  "guides/forwardToPerson": typeof guides_forwardToPerson;
  "guides/newsletter": typeof guides_newsletter;
  "guides/replyByEmail": typeof guides_replyByEmail;
  "guides/supportDesk": typeof guides_supportDesk;
  "guides/teamInbox": typeof guides_teamInbox;
  http: typeof http;
  probes: typeof probes;
  readmeExamples: typeof readmeExamples;
  referenceNames: typeof referenceNames;
  referenceSignatures: typeof referenceSignatures;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  email: import("../../../src/component/_generated/component.js").ComponentApi<"email">;
};
