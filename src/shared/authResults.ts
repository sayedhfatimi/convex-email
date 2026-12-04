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

/**
 * Whitespace is ASCII space, tab, CR and LF only (RFC 5322 folding), never
 * `\s`: that also matches NBSP and other Unicode spaces, which a sender could
 * use to make a clause look different to us than to the verifying server.
 */
const RESULT =
  /^(spf|dkim|dmarc)(?:\/\d+)?[ \t\r\n]*=[ \t\r\n]*([A-Za-z]+)(?![^ \t\r\n])/i;

/**
 * Parse an Authentication-Results header (RFC 8601). The header is tokenised
 * once so quoted strings and comments are opaque: only the first token of each
 * `;`-separated clause after the authserv-id can be a method result. The first
 * clause per method wins; unknown result words leave the method unset. A
 * clause cut off by an unterminated comment or quote may report a failure but
 * never a pass.
 */
export function parseAuthenticationResults(header: string | undefined): {
  spf?: Verdict;
  dkim?: Verdict;
  dmarc?: Verdict;
} {
  const out: { spf?: Verdict; dkim?: Verdict; dmarc?: Verdict } = {};
  if (!header) return out;
  const { clauses, cut } = splitClauses(header);
  for (const [index, clause] of clauses.entries()) {
    if (index === 0) continue;
    const match = RESULT.exec(clause.replace(/^[ \t\r\n]+/, ""));
    if (!match) continue;
    const method = (match[1] as string).toLowerCase() as
      | "spf"
      | "dkim"
      | "dmarc";
    const verdict = toVerdict(match[2]);
    if (!verdict) continue;
    // A cut-off last clause may report a failure, never a pass.
    if (cut && index === clauses.length - 1 && verdict === "pass") continue;
    if (out[method] === undefined) out[method] = verdict;
  }
  return out;
}

/**
 * Split on `;` outside quotes and comments. Comments become a space; a quoted
 * string becomes a single opaque placeholder. When the scan ends inside a quote
 * or comment the last clause is still returned, flagged `cut`: what precedes
 * the opener is kept so a `fail` there is not lost, and the caller refuses to
 * trust a `pass` from it.
 */
function splitClauses(s: string): { clauses: string[]; cut: boolean } {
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
  return { clauses, cut: inQuote || depth > 0 };
}
