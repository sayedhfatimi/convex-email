/** The first line of the forwarded block, in both the text and HTML parts. */
export const FORWARD_SEPARATOR = "---------- Forwarded message ---------";

const MAX_SUBJECT = 998;
const HAS_PREFIX = /^\s*fwd?\s*:/i;

/** Cut to `max` UTF-16 units without leaving half a surrogate pair. */
function cut(s: string, max: number): string {
  if (s.length <= max) return s;
  const c = s.charCodeAt(max - 1);
  return s.slice(0, c >= 0xd800 && c <= 0xdbff ? max - 1 : max);
}

/**
 * The default subject of a forward: `Fwd: <original>`, or the original as it
 * is when it already starts with a forward prefix (`Fwd:`, `FW:`, `fwd :`),
 * so a forward of a forward never reads `Fwd: Fwd:`. Control characters (a
 * folded subject keeps its tab) become spaces, so a stranger's subject always
 * passes `send`'s rules. Cut to 998 characters.
 */
export function forwardSubject(original: string): string {
  const s = oneLine(original);
  return cut(HAS_PREFIX.test(s) ? s : `Fwd: ${s}`, MAX_SUBJECT);
}

/** The original's headers as shown in the forwarded block, already formatted. */
export type ForwardOriginal = {
  from: string;
  date: string;
  subject: string;
  to: string;
  cc?: string;
};

/** Every control character (CR, LF, tab, DEL, …) becomes a space. */
export function oneLine(value: string): string {
  let out = "";
  for (const ch of value) {
    const c = ch.charCodeAt(0);
    out += c < 32 || c === 127 ? " " : ch;
  }
  return out;
}

/**
 * The plain-text forwarded block: the separator, then From, Date, Subject, To
 * and (only when there was one) Cc, one per line. A value can never break
 * onto a line of its own.
 */
export function forwardHeaderBlock(o: ForwardOriginal): string {
  const lines = [
    FORWARD_SEPARATOR,
    `From: ${oneLine(o.from)}`,
    `Date: ${oneLine(o.date)}`,
    `Subject: ${oneLine(o.subject)}`,
    `To: ${oneLine(o.to)}`,
  ];
  if (o.cc !== undefined) lines.push(`Cc: ${oneLine(o.cc)}`);
  return lines.join("\n");
}

type Addr = { address: string; name?: string };

const display = (a: Addr) => (a.name ? `${a.name} <${a.address}>` : a.address);

/**
 * The block's values from a stored inbound message row: names from `addrs`
 * when it has them, else the bare addresses; Date from the first `Date`
 * header, else the time the message was received.
 */
export function originalFromRow(row: {
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  headers: { name: string; value: string }[];
  createdAt: number;
  addrs?: { from: Addr; to: Addr[]; cc: Addr[] };
}): ForwardOriginal {
  const from = row.addrs ? display(row.addrs.from) : row.from;
  const to = row.addrs ? row.addrs.to.map(display) : row.to;
  const cc = row.addrs ? row.addrs.cc.map(display) : row.cc;
  const date =
    row.headers.find((h) => h.name.toLowerCase() === "date")?.value ??
    new Date(row.createdAt).toUTCString();
  return {
    from,
    date,
    subject: row.subject,
    to: to.join(", "),
    ...(cc.length > 0 ? { cc: cc.join(", ") } : {}),
  };
}

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Escape `& < > " '` for HTML text and attribute values. */
function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c] as string);
}

/**
 * The body of a forward: an optional note, the forwarded header block, the
 * original body, and (when some attachments were too large to carry) a list
 * of what was left out. The HTML part exists only when the note or the
 * original has HTML; every value placed in it from text is escaped.
 */
export function composeForward(a: {
  note?: { text?: string; html?: string };
  original: ForwardOriginal;
  text?: string;
  html?: string;
  omitted: { filename: string; size: number }[];
}): { text: string; html?: string } {
  const block = forwardHeaderBlock(a.original);
  const noteText = a.note?.text;
  const noteHtml = a.note?.html;

  let text = "";
  if (noteText) text += `${noteText}\n\n`;
  text += `${block}\n\n${a.text ?? ""}`;
  if (a.omitted.length > 0) {
    text += `\n\nNot attached (too large):\n${a.omitted
      .map((o) => `- ${oneLine(o.filename)} (${o.size} bytes)`)
      .join("\n")}`;
  }

  if (!noteHtml && !a.html) return { text };

  const parts: string[] = [];
  if (noteHtml) parts.push(noteHtml);
  else if (noteText) parts.push(`<p>${escapeHtml(noteText)}</p>`);
  parts.push(`<div>${block.split("\n").map(escapeHtml).join("<br>")}</div>`);
  parts.push(
    a.html ??
      `<pre style="white-space:pre-wrap">${escapeHtml(a.text ?? "")}</pre>`,
  );
  if (a.omitted.length > 0) {
    parts.push(
      `<p>Not attached (too large):</p><ul>${a.omitted
        .map(
          (o) =>
            `<li>${escapeHtml(`${oneLine(o.filename)} (${o.size} bytes)`)}</li>`,
        )
        .join("")}</ul>`,
    );
  }
  return { text, html: parts.join("") };
}

/** An inline file a forward carries, whose bytes are read only when needed. */
export type InlineFile = {
  contentId: string;
  size: number;
  /** The file's bytes, or null when it is gone from storage. */
  read: () => Promise<Uint8Array | null>;
};

/** A `data:` image source exactly as the inbound HTML cleaner keeps one. */
const DATA_IMAGE =
  /^data:image\/(?:png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+)=*$/i;
/**
 * A content id that stands in a `cid:` URL as it is: no character that HTML
 * would need escaped in an attribute, that a URL would need percent-encoded,
 * or that the inbound cleaner refuses in a `cid:` source (space, `:`).
 */
const PLAIN_CONTENT_ID = /^[A-Za-z0-9._~!$*+=@/-]+$/;
/** An `<img>` start tag; quoted values may hold `>`. */
const IMG_TAG = /<img\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
/**
 * One attribute of a start tag, read from where the last one ended. An
 * unquoted value runs to a space or `>`, as browsers read it.
 */
const ATTRIBUTE =
  /\s+([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/y;

/**
 * Where the first `src` value of an `<img>` start tag sits in the tag, read
 * attribute by attribute so a value that merely contains ` src=` is never
 * taken for one. Undefined when there is none or the tag does not read
 * cleanly.
 */
function srcOf(tag: string): { start: number; value: string } | undefined {
  ATTRIBUTE.lastIndex = 4; // after `<img`
  for (;;) {
    const m = ATTRIBUTE.exec(tag);
    if (!m) return undefined;
    if ((m[1] as string).toLowerCase() !== "src") continue;
    const value = m[2] ?? m[3] ?? m[4];
    if (value === undefined) return undefined;
    // A quoted value ends one character before the match does.
    const end =
      m[4] === undefined ? ATTRIBUTE.lastIndex - 1 : ATTRIBUTE.lastIndex;
    return { start: end - value.length, value };
  }
}

/** The bytes of base64 text with its padding removed; null when invalid. */
function decodeBase64(data: string): Uint8Array | null {
  if (data.length % 4 === 1) return null;
  let bin: string;
  try {
    bin = atob(data);
  } catch {
    return null;
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * The forwarded original's HTML with each `data:` image whose bytes are those
 * of an inline file the forward carries pointed at that file instead
 * (`cid:<content id>`), for mail clients that refuse `data:` images (Gmail).
 * Resend's Receiving API hands a `cid:` image over as a `data:` URI. A
 * `data:` image no file matches is left as it is, and so is one whose file's
 * content id would need escaping, or whose `cid:` source would be longer
 * than the `data:` one, so the HTML never grows past what the forward's size
 * check counted. Files are read only when their size matches an image.
 */
export async function dataImagesToCid(
  html: string,
  files: InlineFile[],
): Promise<string> {
  const usable = files.filter((f) => PLAIN_CONTENT_ID.test(f.contentId));
  if (usable.length === 0 || !/data:image\//i.test(html)) return html;

  const sources = new Set<string>();
  for (const [tag] of html.matchAll(IMG_TAG)) {
    const src = srcOf(tag);
    if (src && DATA_IMAGE.test(src.value)) sources.add(src.value);
  }

  const read = new Map<InlineFile, Promise<Uint8Array | null>>();
  const bytesOf = (f: InlineFile) => {
    let p = read.get(f);
    if (p === undefined) {
      p = f.read();
      read.set(f, p);
    }
    return p;
  };
  const cids = new Map<string, string>();
  for (const value of sources) {
    const data = (DATA_IMAGE.exec(value) as RegExpExecArray)[1] as string;
    const size = Math.floor((data.length * 3) / 4);
    const candidates = usable.filter(
      (f) => f.size === size && `cid:${f.contentId}`.length <= value.length,
    );
    if (candidates.length === 0) continue;
    const image = decodeBase64(data);
    if (image === null) continue;
    for (const f of candidates) {
      const bytes = await bytesOf(f);
      if (bytes !== null && sameBytes(bytes, image)) {
        cids.set(value, `cid:${f.contentId}`);
        break;
      }
    }
  }
  if (cids.size === 0) return html;

  return html.replace(IMG_TAG, (tag) => {
    const src = srcOf(tag);
    const cid = src && cids.get(src.value);
    if (!src || cid === undefined) return tag;
    return (
      tag.slice(0, src.start) + cid + tag.slice(src.start + src.value.length)
    );
  });
}
