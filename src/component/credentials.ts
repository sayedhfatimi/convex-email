import type { FunctionHandle } from "convex/server";
import type {
  CredentialPurpose,
  ProviderName,
  RuntimeConfig,
} from "../shared/types.js";
import type { ActionCtx } from "./_generated/server.js";

/** The only error text a failing credentials callback ever leaves behind. */
export const CREDENTIALS_FAILED = "credentials callback failed";

/** Every string value in `value` (the `provider` name is not a secret). */
export function secretStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    if (value !== "") out.push(value);
  } else if (Array.isArray(value)) {
    for (const x of value) secretStrings(x, out);
  } else if (typeof value === "object" && value !== null) {
    for (const [k, x] of Object.entries(value)) {
      if (k !== "provider") secretStrings(x, out);
    }
  }
  return out;
}

/** Adapter text may echo a credential back; scrub it before it is kept. */
export function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of [...new Set(secrets)].sort(
    (a, b) => b.length - a.length,
  )) {
    out = out.split(secret).join("[redacted]");
  }
  return out;
}

/**
 * Call the app's credentials callback. Whatever it throws is dropped: its
 * message may carry a secret, so ours is the only text that escapes.
 */
export async function fetchCredentials(
  ctx: ActionCtx,
  config: Pick<RuntimeConfig, "credentialsHandle">,
  args: {
    /** `null` for the unsubscribe secret, which belongs to no provider. */
    provider: ProviderName | null;
    tenant?: string;
    purpose: CredentialPurpose;
  },
): Promise<unknown> {
  try {
    return await ctx.runAction(
      config.credentialsHandle as FunctionHandle<"action">,
      {
        provider: args.provider,
        tenant: args.tenant ?? null,
        purpose: args.purpose,
      },
    );
  } catch {
    throw new Error(CREDENTIALS_FAILED);
  }
}
