const MAX_REFERENCES = 20;

export function generateMessageId(domain: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  return `<${hex}@${domain}>`;
}

export function buildReferences(parent: {
  rfcMessageId: string;
  references: string[];
}): string[] {
  // De-duplicate keeping the LAST occurrence, so the parent id is always last.
  const all = [...parent.references, parent.rfcMessageId];
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (let i = all.length - 1; i >= 0; i--) {
    const id = all[i] as string;
    if (!seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }
  return ordered.reverse().slice(-MAX_REFERENCES);
}

/** The index behind the comment or quoted string at `start`; -1: it never ends. */
function endOfAside(raw: string, start: number): number {
  const quoted = raw[start] === '"';
  let depth = 0;
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\") i++;
    else if (quoted) {
      if (ch === '"' && i > start) return i + 1;
    } else if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return i + 1;
  }
  return -1;
}

/**
 * Every id in an `In-Reply-To` or `References` header, in `<…>` form and in
 * the order they are written. RFC 5322 has only ids there, each in angle
 * brackets, and comments in parentheses, which can name an address. Mail
 * programs also write words around an id, or ids without brackets. Words count
 * as ids only when nothing else is there but ids: each has an `@`, or it is
 * the only one.
 *
 * Takes linear time for any input: only one comment and one quoted string can
 * be read to the end in vain.
 */
export function messageIds(raw: string): string[] {
  const found: { id: string; bare: boolean }[] = [];
  const asides = new Set(["(", '"']);
  let word = "";
  const endWord = () => {
    let end = word.length;
    while (end > 0 && word[end - 1] === ">") end--;
    if (end > 0) found.push({ id: word.slice(0, end), bare: true });
    word = "";
  };
  let at = 0;
  while (at < raw.length) {
    const ch = raw[at] as string;
    if (asides.has(ch)) {
      const end = endOfAside(raw, at);
      if (end !== -1) {
        endWord();
        at = end;
        continue;
      }
      // It is a character like any other, and so is each one after it.
      asides.delete(ch);
    }
    at++;
    if (ch === "<") {
      endWord();
      let end = at;
      while (end < raw.length && raw[end] !== "<" && raw[end] !== ">") end++;
      if (raw[end] !== ">") continue;
      // No id has a space in it, but some servers fold a long one.
      const id = raw.slice(at, end).replace(/\s+/g, "");
      if (id) found.push({ id, bare: false });
      at = end + 1;
    } else if (/[\s,;]/.test(ch)) endWord();
    else word += ch;
  }
  endWord();
  const onlyIds =
    found.length === 1 || found.every((f) => !f.bare || f.id.includes("@"));
  return found.flatMap((f) => (f.bare && !onlyIds ? [] : [`<${f.id}>`]));
}
