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
