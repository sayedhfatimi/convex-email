import { decodeWords } from "postal-mime";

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
  // White space in a folded id can be a tab, which SES takes in no header. And
  // somebody else made these ids up: one with other characters is left out.
  const all = [...parent.references, parent.rfcMessageId]
    .map((id) => id.replace(/\s+/g, " "))
    .filter((id) => /^[ -~]+$/.test(id));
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
 * Every id in a decoded `In-Reply-To` or `References` header, in `<…>` form and
 * in the order they are written. RFC 5322 has only ids there, each in angle
 * brackets, and comments in parentheses, which can name an address. Mail
 * programs also write words around an id, or ids without brackets. Words count
 * as ids only when nothing else is there but ids: each has an `@`, or it is
 * the only one. A quoted string right before an `@` is a part of the id. No id
 * has an angle bracket in it, so what comes out is read the same again.
 *
 * An id with white space in it keeps it, as some programs put it there. But a
 * server may also have folded a long one, so look for it without as well.
 *
 * Takes linear time for any input: only one comment and one quoted string can
 * be read to the end in vain. And little memory: a word is cut out whole, as
 * one put together by the character takes some 60 times its size.
 */
export function messageIds(raw: string): string[] {
  const found: { id: string; bare: boolean }[] = [];
  const asides = new Set(["(", '"']);
  let at = 0;
  /** Where the word began that goes on up to `at`; -1: there is none. */
  let word = -1;
  const endWord = (end: number) => {
    const id = word === -1 ? "" : raw.slice(word, end).replaceAll(">", "");
    if (id) found.push({ id, bare: true });
    word = -1;
  };
  while (at < raw.length) {
    const ch = raw[at] as string;
    if (asides.has(ch)) {
      const end = endOfAside(raw, at);
      if (end !== -1) {
        endWord(at);
        if (
          ch === '"' &&
          raw[end] === "@" &&
          !/[<>]/.test(raw.slice(at, end))
        ) {
          word = at;
        }
        at = end;
        continue;
      }
      // It is a character like any other, and so is each one after it.
      asides.delete(ch);
    }
    at++;
    if (ch === "<") {
      endWord(at - 1);
      let end = at;
      while (end < raw.length && raw[end] !== "<" && raw[end] !== ">") end++;
      if (raw[end] !== ">") continue;
      const id = raw
        .slice(at, end)
        .replace(/[\r\n]+/g, "")
        .trim();
      if (id) found.push({ id, bare: false });
      at = end + 1;
    } else if (/[\s,;]/.test(ch)) endWord(at - 1);
    else if (word === -1) word = at - 1;
  }
  endWord(raw.length);
  const onlyIds =
    found.length === 1 || found.every((f) => !f.bare || f.id.includes("@"));
  return found.flatMap((f) => (f.bare && !onlyIds ? [] : [`<${f.id}>`]));
}

/**
 * A header with the encoded words in it (`=?utf-8?Q?…?=`) as the text that they
 * stand for: some mail programs write a long list of ids in them.
 */
export const decodedHeader = (raw: string): string => decodeWords(raw);

/** Every id in an `In-Reply-To` or `References` header as it was written. */
export const idsInHeader = (raw: string): string[] =>
  messageIds(decodedHeader(raw));

/**
 * What a mail answers, from the decoded values of its `In-Reply-To` and
 * `References` headers. It should have one of each, but all count.
 */
export function citedIn(answers: string[], references: string[]) {
  const inReplyTo = (
    answers.length > 1 ? answers.flatMap(messageIds).join(" ") : answers[0]
  )?.trim();
  return {
    ...(inReplyTo ? { inReplyTo } : {}),
    references: references.flatMap(messageIds),
  };
}

/** The id in a text that has one, also when it is there twice. */
export function onlyId(raw: string): string | undefined {
  const [id, ...others] = new Set(messageIds(raw));
  return others.length === 0 ? id : undefined;
}

/**
 * The id in a decoded `Message-ID` header, read as where another mail cites it,
 * so without what some servers write behind it, such as `(added by …)`. The
 * header as it is when it doesn't have exactly one.
 */
export const ownMessageId = (raw: string): string => onlyId(raw) ?? raw;

/**
 * An id in `<…>` form, however many brackets it came with; undefined when
 * there is none. They go by index scans: no regex ever runs over an id that a
 * sender made up.
 */
export function bracketed(raw: string): string | undefined {
  const t = raw.trim();
  let start = 0;
  let end = t.length;
  while (start < end && t[start] === "<") start++;
  while (end > start && t[end - 1] === ">") end--;
  const inner = t.slice(start, end).trim();
  return inner ? `<${inner}>` : undefined;
}
