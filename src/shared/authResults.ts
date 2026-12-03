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

export function parseAuthenticationResults(header: string | undefined): {
  spf?: Verdict;
  dkim?: Verdict;
  dmarc?: Verdict;
} {
  const out: { spf?: Verdict; dkim?: Verdict; dmarc?: Verdict } = {};
  if (!header) return out;
  const text = stripComments(header);
  for (const method of ["spf", "dkim", "dmarc"] as const) {
    const match = new RegExp(
      `(?:^|[\\s;])${method}\\s*=\\s*([a-z]+)`,
      "i",
    ).exec(text);
    const verdict = match?.[1]?.toLowerCase();
    if (verdict && VERDICTS.has(verdict)) out[method] = verdict as Verdict;
  }
  return out;
}

/** Remove (possibly nested) parenthesised RFC 5322 comments. */
function stripComments(s: string): string {
  let prev: string;
  let cur = s;
  do {
    prev = cur;
    cur = cur.replace(/\([^()]*\)/g, " ");
  } while (cur !== prev);
  return cur;
}
