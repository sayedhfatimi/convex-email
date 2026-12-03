export type UnsubPayload = {
  tenant?: string;
  address: string;
  category: string;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, "="));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(data));
  return toBase64Url(new Uint8Array(sig));
}

function constantTimeEqual(a: string, b: string): boolean {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

/** Token = base64url(JSON payload) "." base64url(HMAC-SHA256 of the payload part). */
export async function signUnsubToken(
  secret: string,
  p: UnsubPayload,
): Promise<string> {
  const body: UnsubPayload = { address: p.address, category: p.category };
  if (p.tenant !== undefined) body.tenant = p.tenant;
  const payload = toBase64Url(encoder.encode(JSON.stringify(body)));
  return `${payload}.${await hmac(secret, payload)}`;
}

export async function verifyUnsubToken(
  secret: string,
  token: string,
): Promise<UnsubPayload | null> {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, sig] = parts as [string, string];
  if (!payload || !sig) return null;
  if (!constantTimeEqual(await hmac(secret, payload), sig)) return null;
  try {
    const parsed: unknown = JSON.parse(decoder.decode(fromBase64Url(payload)));
    if (typeof parsed !== "object" || parsed === null) return null;
    const { tenant, address, category } = parsed as Record<string, unknown>;
    if (typeof address !== "string" || typeof category !== "string")
      return null;
    if (tenant !== undefined && typeof tenant !== "string") return null;
    return tenant === undefined
      ? { address, category }
      : { tenant, address, category };
  } catch {
    return null;
  }
}

/**
 * The tenant a token CLAIMS, read without checking the signature. It only
 * picks which secret to verify with; nothing else may use it. `null` means
 * the token is not shaped like one.
 */
export function peekUnsubTenant(token: string): string | undefined | null {
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  try {
    const parsed: unknown = JSON.parse(decoder.decode(fromBase64Url(parts[0])));
    if (typeof parsed !== "object" || parsed === null) return null;
    const { tenant } = parsed as Record<string, unknown>;
    if (tenant === undefined) return undefined;
    return typeof tenant === "string" ? tenant : null;
  } catch {
    return null;
  }
}
