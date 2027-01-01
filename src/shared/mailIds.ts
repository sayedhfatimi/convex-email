import { normalizeAddress } from "./address";
import { addressesFromHeaders } from "./mime";
import {
  bracketed,
  decodedHeader,
  idsInHeader,
  messageIds,
  ownMessageId,
} from "./threading";
import type { Addr, InboundForApp, ParsedInbound } from "./types";

/** The most UTF-8 bytes of an id that are kept: a longer one is left out. */
export const MAX_ID = 512;
/** A stored header value is cut to this many UTF-8 bytes. */
export const MAX_HEADER_VALUE = 8 * 1024;
const MAX_REFERENCES = 50;
/** Kept of `In-Reply-To`, which has one as a rule. */
const MAX_ANSWERED = 10;

const encoder = new TextEncoder();

/**
 * Whether a header value may have been cut to be stored. A cut ends at most 3
 * bytes short, as it never splits a character.
 */
export const mayBeCut = (value: string): boolean =>
  encoder.encode(value).byteLength > MAX_HEADER_VALUE - 4;

/** The ids of a mail as they are stored, each in `<…>` form. */
type StoredIds = {
  rfcMessageId?: string;
  /** With a space between them when there are several. */
  inReplyTo?: string;
  references: string[];
  /** Set when the mail cites more than is kept, or an id that is too long. */
  citedIdsCut?: true;
};

/**
 * The ids of a mail as they are stored, whatever form an adapter (or raw MIME)
 * handed over, so that an id from one source matches another's. `cut`: one was
 * left out, the mail's own included.
 */
export function readIds(
  mail: Pick<ParsedInbound, "messageId" | "inReplyTo" | "references"> & {
    /** Everybody in `From`, `To`, `Cc` and `Reply-To`. */
    people: Addr[];
  },
): StoredIds & { cut: boolean } {
  let cut = false;
  const fits = (s: string, max: number) => {
    if (encoder.encode(s).byteLength <= max) return true;
    cut = true;
    return false;
  };
  const stored = (raw: string) => {
    if (!fits(raw, MAX_ID + 2)) return undefined;
    const id = bracketed(raw);
    return id !== undefined && fits(id, MAX_ID) ? id : undefined;
  };
  // Only the last (nearest) ones are kept; the rest are never read.
  const nearest = (ids: string[], max: number) => {
    if (ids.length > max) cut = true;
    return ids.slice(-max).flatMap((id) => stored(id) ?? []);
  };
  const references = nearest(mail.references, MAX_REFERENCES);
  // `<id> from Bob <bob@x.io>` names a person too. That is no id, unless the
  // header says nothing else: then it only looks like an address.
  const named = new Set(
    mail.people.map((a) => `<${normalizeAddress(a.address)}>`),
  );
  const answer = mail.inReplyTo ?? "";
  const only = bracketed(answer);
  const answered = nearest(
    messageIds(answer).filter((x) => !named.has(x.toLowerCase()) || x === only),
    MAX_ANSWERED,
  );
  const citedCut = cut;
  const rfcMessageId = stored(ownMessageId(mail.messageId ?? ""));
  return {
    ...(rfcMessageId === undefined ? {} : { rfcMessageId }),
    ...(answered.length > 0 ? { inReplyTo: answered.join(" ") } : {}),
    references,
    ...(citedCut ? { citedIdsCut: true as const } : {}),
    cut,
  };
}

/**
 * The ids a mail cites as they are stored, each once, nearest first: those in
 * In-Reply-To, then those in References, each from the last.
 */
export const nearestFirst = (
  inReplyTo: string | undefined,
  references: string[],
): string[] => [
  ...new Set([
    ...messageIds(inReplyTo ?? "").reverse(),
    ...[...references].reverse(),
  ]),
];

export const withoutSpace = (s: string): string => s.replace(/\s+/g, "");

/**
 * The one form of an id, for an app to compare: two ids that the lookups take
 * for one have the same. It has no white space, and no comment beside the id,
 * which can stand inside the brackets too: a Message-ID without any gets them
 * around all that it came with. Quotes before an `@` are a part of the id.
 */
export function plainId(id: string): string {
  // A `>` at the start is one that a mail program put on the wrong side.
  const inner = withoutSpace(id).slice(1, -1).replace(/^>+/, "");
  const [only, ...others] = messageIds(inner);
  if (only && others.length === 0) {
    const before = inner.slice(0, inner.indexOf(only.slice(1, -1)));
    if (!before.includes('"')) return only;
  }
  return `<${inner}>`;
}

/** What an app is told of a mail's ids. */
export function idsForApp(
  ids: StoredIds,
): Pick<InboundForApp, "mailId" | "citedIds" | "citedIdsCut"> {
  const own = ids.rfcMessageId;
  const [id, ...others] = messageIds(own ?? "");
  const cited = nearestFirst(ids.inReplyTo, ids.references).map(plainId);
  return {
    ...(own === undefined
      ? {}
      : { mailId: plainId(id && others.length === 0 ? id : own) }),
    ...(cited.length > 0 ? { citedIds: [...new Set(cited)] } : {}),
    ...(ids.citedIdsCut ? { citedIdsCut: true as const } : {}),
  };
}

/** A cut header up to where it is whole, so that no part of an id counts. */
function whole(value: string): string {
  const end = Math.max(value.lastIndexOf(">"), value.search(/\s\S*$/));
  const text = decodedHeader(value.slice(0, end + 1));
  const open = text.lastIndexOf("<");
  return open > text.lastIndexOf(">") ? text.slice(0, open) : text;
}

/**
 * A mail's own Message-ID and the ids it cites, as `onInbound` gets them in
 * `mailId`, `citedIds` and `citedIdsCut`, from the mail's headers. For mail
 * that your app stored before it got those.
 */
export function readMessageIds(headers: { name: string; value: string }[]): {
  mailId?: string;
  citedIds?: string[];
  citedIdsCut?: true;
} {
  const first = (name: string) =>
    headers.find((h) => h.name.toLowerCase() === name)?.value ?? "";
  const answer = first("in-reply-to");
  const references = first("references");
  const { citedIdsCut, ...ids } = readIds({
    messageId: decodedHeader(first("message-id")),
    inReplyTo: mayBeCut(answer) ? whole(answer) : decodedHeader(answer),
    references: mayBeCut(references)
      ? messageIds(whole(references))
      : idsInHeader(references),
    people: ["from", "to", "cc", "reply-to"].flatMap(
      (name) => addressesFromHeaders(headers, name) ?? [],
    ),
  });
  return idsForApp({
    ...ids,
    ...(citedIdsCut || mayBeCut(answer) || mayBeCut(references)
      ? { citedIdsCut: true as const }
      : {}),
  });
}
