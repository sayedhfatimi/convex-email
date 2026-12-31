const NUL = 0x00;
const TAB = 0x09;
const LF = 0x0a;
const CR = 0x0d;
const SPACE = 0x20;
const COLON = 0x3a;

/**
 * Whether the header block of a raw message (its bytes up to the first empty
 * line) isn't written as RFC 5322 says, so that two programs may read other
 * headers in it: one ends a line where the other goes on, or ends the headers
 * where the other still finds a `From`.
 *
 * One pass that never goes back and never reads past the block, for any bytes.
 */
export function hasMalformedHeaders(raw: Uint8Array): boolean {
  const size = raw.length;
  // How the first line ends: every other one has to end the same way.
  let crlf: boolean | undefined;
  let start = 0;
  while (start < size) {
    const first = raw[start];
    const continues = first === SPACE || first === TAB;
    // The first line has no header before it to continue.
    if (continues && start === 0) return true;
    let named = false;
    let blank = true;
    let at = start;
    for (; at < size; at++) {
      const byte = raw[at] as number;
      if (byte === LF || byte === CR) break;
      if (byte === NUL) return true;
      if (byte !== SPACE && byte !== TAB) blank = false;
      if (continues || named) continue;
      if (byte === COLON) {
        if (at === start) return true;
        named = true;
      } else if (byte <= SPACE || byte > 0x7e) {
        // No name holds it, a space before the colon included.
        return true;
      }
    }
    const empty = at === start;
    const cr = raw[at] === CR;
    if (cr && raw[at + 1] !== LF) return true;
    if (at < size) {
      crlf ??= cr;
      if (crlf !== cr) return true;
    }
    const next = at + (cr ? 2 : 1);
    // Some readers skip empty lines before the headers, for others there are
    // no headers then.
    if (empty) return start === 0 && next < size;
    if (continues ? blank : !named) return true;
    start = next;
  }
  return false;
}
