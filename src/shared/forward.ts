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
