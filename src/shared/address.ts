export type ParsedAddress = { address: string; name?: string };

function stripQuotes(s: string): string {
  const t = s.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    return t.slice(1, -1).replace(/\\(.)/g, "$1").trim();
  }
  return t;
}

/** Split on commas that are outside double quotes and angle brackets. */
function splitList(raw: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inQuotes = false;
  let depth = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] as string;
    if (ch === "\\" && inQuotes && i + 1 < raw.length) {
      current += ch + raw[++i];
      continue;
    }
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && ch === "<") depth++;
    else if (!inQuotes && ch === ">" && depth > 0) depth--;
    if (ch === "," && !inQuotes && depth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}

function parseOne(raw: string): ParsedAddress | null {
  const text = raw.trim();
  if (!text) return null;
  const open = text.lastIndexOf("<");
  const close = text.lastIndexOf(">");
  if (open !== -1 && close > open) {
    const address = text
      .slice(open + 1, close)
      .trim()
      .toLowerCase();
    if (!address) return null;
    const name = stripQuotes(text.slice(0, open));
    return name ? { address, name } : { address };
  }
  return { address: text.toLowerCase() };
}

/** Bare, lower-cased address: display name and angle brackets removed. */
export function normalizeAddress(raw: string): string {
  return parseOne(raw)?.address ?? "";
}

export function parseAddressList(raw: string | string[]): ParsedAddress[] {
  const items = Array.isArray(raw) ? raw : [raw];
  const out: ParsedAddress[] = [];
  for (const item of items) {
    for (const part of splitList(item)) {
      const parsed = parseOne(part);
      if (parsed) out.push(parsed);
    }
  }
  return out;
}

export function domainOf(address: string): string {
  const bare = normalizeAddress(address);
  const at = bare.lastIndexOf("@");
  return at === -1 ? "" : bare.slice(at + 1);
}
