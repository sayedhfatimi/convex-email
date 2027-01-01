/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as attachments from "../attachments.js";
import type * as byMessageId from "../byMessageId.js";
import type * as cleanup from "../cleanup.js";
import type * as config from "../config.js";
import type * as credentials from "../credentials.js";
import type * as crons from "../crons.js";
import type * as deliver from "../deliver.js";
import type * as events from "../events.js";
import type * as forward from "../forward.js";
import type * as held from "../held.js";
import type * as inbound from "../inbound.js";
import type * as purge from "../purge.js";
import type * as queries from "../queries.js";
import type * as rateLimit from "../rateLimit.js";
import type * as runOrSchedule from "../runOrSchedule.js";
import type * as send from "../send.js";
import type * as status from "../status.js";
import type * as suppression from "../suppression.js";
import type * as unsubscribe from "../unsubscribe.js";
import type * as webhooks from "../webhooks.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";
import { anyApi, componentsGeneric } from "convex/server";

const fullApi: ApiFromModules<{
  attachments: typeof attachments;
  byMessageId: typeof byMessageId;
  cleanup: typeof cleanup;
  config: typeof config;
  credentials: typeof credentials;
  crons: typeof crons;
  deliver: typeof deliver;
  events: typeof events;
  forward: typeof forward;
  held: typeof held;
  inbound: typeof inbound;
  purge: typeof purge;
  queries: typeof queries;
  rateLimit: typeof rateLimit;
  runOrSchedule: typeof runOrSchedule;
  send: typeof send;
  status: typeof status;
  suppression: typeof suppression;
  unsubscribe: typeof unsubscribe;
  webhooks: typeof webhooks;
}> = anyApi as any;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
> = anyApi as any;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
> = anyApi as any;

export const components = componentsGeneric() as unknown as {
  transactional: import("@convex-dev/workpool/_generated/component.js").ComponentApi<"transactional">;
  bulk: import("@convex-dev/workpool/_generated/component.js").ComponentApi<"bulk">;
  callbacks: import("@convex-dev/workpool/_generated/component.js").ComponentApi<"callbacks">;
};
