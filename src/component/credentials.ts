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

const base64 = (s: string): string => {
  let binary = "";
  for (const byte of new TextEncoder().encode(s)) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
};

/** Every form a secret is likely to take when an adapter echoes it back. */
function secretForms(secret: string): string[] {
  if (secret.length < 8) return [secret];
  const b64 = base64(secret).replace(/=+$/, "");
  return [
    secret,
    b64,
    b64.replace(/\+/g, "-").replace(/\//g, "_"),
    encodeURIComponent(secret),
    JSON.stringify(secret).slice(1, -1),
  ];
}

/**
 * Adapter text may echo a credential back, raw or encoded (base64, base64url,
 * percent-encoded or JSON-escaped); scrub it before it is kept. Secrets under
 * 8 characters are removed verbatim only: their encodings are too likely to
 * match ordinary text.
 */
export function redact(text: string, secrets: string[]): string {
  let out = text;
  const forms = [...new Set(secrets)].flatMap(secretForms);
  for (const form of [...new Set(forms)].sort((a, b) => b.length - a.length)) {
    if (form !== "") out = out.split(form).join("[redacted]");
  }
  return out;
}

/**
 * Error text fit to store: secrets scrubbed, one line (no stack frames) and
 * no URL that carries a query string (it may be pre-signed).
 */
export function cleanError(text: string, secrets: string[]): string {
  const line = redact(text, secrets).split(/\r?\n/, 1)[0] ?? "";
  return line.replace(/https?:\/\/[^\s?#"'<>]*\?[^\s"'<>]*/g, "[url]");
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
