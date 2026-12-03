export type Verdict =
  | "pass"
  | "fail"
  | "softfail"
  | "neutral"
  | "none"
  | "temperror"
  | "permerror";

const VERDICTS: ReadonlySet<string> = new Set([
  "pass",
  "fail",
  "softfail",
  "neutral",
  "none",
  "temperror",
  "permerror",
]);

/** A verdict word in the shared vocabulary, folded to lower case; anything else is undefined. */
export function toVerdict(value: unknown): Verdict | undefined {
  if (typeof value !== "string") return undefined;
  const v = value.trim().toLowerCase();
  return VERDICTS.has(v) ? (v as Verdict) : undefined;
}

const RESULT = /^(spf|dkim|dmarc)(?:\/\d+)?\s*=\s*([A-Za-z]+)(?![^\s])/i;

/**
 * Parse an Authentication-Results header (RFC 8601). The header is tokenised
 * once so quoted strings and comments are opaque: only the first token of each
 * `;`-separated clause after the authserv-id can be a method result. The first
 * clause per method wins; unknown result words leave the method unset.
 */
export function parseAuthenticationResults(header: string | undefined): {
  spf?: Verdict;
  dkim?: Verdict;
  dmarc?: Verdict;
} {
  const out: { spf?: Verdict; dkim?: Verdict; dmarc?: Verdict } = {};
  if (!header) return out;
  for (const clause of splitClauses(header).slice(1)) {
    const match = RESULT.exec(clause.trim());
    if (!match) continue;
    const method = (match[1] as string).toLowerCase() as
      | "spf"
      | "dkim"
      | "dmarc";
    const verdict = toVerdict(match[2]);
    if (verdict && out[method] === undefined) out[method] = verdict;
  }
  return out;
}

/**
 * Split on `;` outside quotes and comments. Comments become a space; a quoted
 * string becomes a single opaque placeholder. An unterminated quote or comment
 * ends the scan there: nothing after the opener is trusted (fail closed).
 */
function splitClauses(s: string): string[] {
  const clauses: string[] = [];
  let cur = "";
  let depth = 0;
  let inQuote = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i] as string;
    if (c === "\\" && (inQuote || depth > 0)) {
      i++;
      continue;
    }
    if (inQuote) {
      if (c === '"') inQuote = false;
      continue;
    }
    if (depth > 0) {
      if (c === "(") depth++;
      else if (c === ")") {
        depth--;
        if (depth === 0) cur += " ";
      }
      continue;
    }
    if (c === '"') {
      inQuote = true;
      cur += "\u0000";
    } else if (c === "(") depth = 1;
    else if (c === ";") {
      clauses.push(cur);
      cur = "";
    } else cur += c;
  }
  clauses.push(cur);
  return clauses;
}
