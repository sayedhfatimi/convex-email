import { Parser } from "htmlparser2";

/** Content of these never reaches the text. */
const SKIPPED = new Set([
  "style",
  "script",
  "head",
  "title",
  "template",
  "noscript",
  "img",
]);
/** A paragraph break (blank line) on both sides. */
const PARAGRAPH = new Set([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "table",
  "ul",
  "ol",
]);
/** A line break on both sides. */
const LINE = new Set(["div", "tr", "li", "center", "hr", "pre"]);
const CELLS = new Set(["td", "th"]);

const ZERO_WIDTH = /\u200B|\u200C|\u200D|\u2060|\uFEFF|\u034F|\u00AD/g;
const HORIZONTAL = /[ \t\u00A0\u2000-\u200A\u202F\u205F\u3000]+/g;
const HIDDEN_STYLE = /(^|;)\s*(display\s*:\s*none|visibility\s*:\s*hidden)\b/i;
const LINK_HREF = /^(https?:\/\/|mailto:)/i;

/** One line of visible text, for comparing a link's text with its href. */
const flat = (s: string) =>
  s.replace(ZERO_WIDTH, "").replace(/\s+/g, " ").trim();

/** `https://example.com/` and `example.com` are the same link text. */
const bare = (s: string) =>
  s
    .toLowerCase()
    .replace(/^(https?:\/\/|mailto:)/, "")
    .replace(/\/+$/, "");

/**
 * Plain text from (already cleaned) HTML, for mail that has no text part.
 * Streams through htmlparser2, keeps no tree and does not recurse, so deep
 * nesting is safe. Pure JS: runs in Convex's default runtime.
 *
 * Images are dropped whole, alt text included: in mail they are logos,
 * spacers and tracking pixels far more often than content.
 */
export function htmlToText(html: string): string {
  const out: string[] = [];
  /** Newlines at the very end of `out`. */
  let trailing = 0;
  /** Line breaks owed before the next text (1 = new line, 2 = blank line). */
  let owed = 0;
  /** Elements opened inside a skipped one (so the skip ends at its own close). */
  let skip = 0;
  let pre = 0;
  const links: { href: string; at: number }[] = [];
  // Parallel to the open elements, to pair each close with its open.
  const open: ("link" | "pre" | "skipped" | "other")[] = [];

  const write = (s: string) => {
    if (s === "") return;
    // Breaks owed never stack on newlines already there, or at the start.
    if (owed > 0 && out.length > 0) {
      const need = owed - trailing;
      if (need > 0) out.push("\n".repeat(need));
    }
    owed = 0;
    out.push(s);
    const tail = /\n*$/.exec(s)?.[0].length ?? 0;
    trailing = tail === s.length ? trailing + tail : tail;
  };
  const owe = (n: number) => {
    owed = Math.max(owed, n);
  };

  const parser = new Parser(
    {
      onopentag(name, attribs) {
        if (skip > 0) {
          skip++;
          open.push("skipped");
          return;
        }
        if (
          SKIPPED.has(name) ||
          attribs.hidden !== undefined ||
          HIDDEN_STYLE.test(attribs.style ?? "")
        ) {
          skip = 1;
          open.push("skipped");
          return;
        }
        if (name === "br") {
          // A hard break: two in a row make a blank line.
          write("\n");
          open.push("other");
          return;
        }
        if (PARAGRAPH.has(name)) owe(2);
        else if (LINE.has(name)) owe(1);
        if (name === "li") write("- ");
        if (name === "pre") {
          pre++;
          open.push("pre");
        } else if (name === "a") {
          links.push({ href: (attribs.href ?? "").trim(), at: out.length });
          open.push("link");
        } else {
          open.push("other");
        }
      },
      ontext(data) {
        if (skip > 0) return;
        write(pre > 0 ? data : data.replace(/[ \t\r\n\f]+/g, " "));
      },
      onclosetag(name) {
        const kind = open.pop();
        if (kind === "skipped") {
          skip--;
          return;
        }
        if (skip > 0) return;
        if (kind === "pre") pre--;
        if (kind === "link") {
          const link = links.pop();
          if (link && LINK_HREF.test(link.href)) {
            const text = flat(out.slice(link.at).join(""));
            if (text && bare(text) !== bare(link.href)) {
              write(` [${link.href}]`);
            }
          }
        }
        if (PARAGRAPH.has(name)) owe(2);
        else if (LINE.has(name)) owe(1);
        else if (CELLS.has(name)) write(" ");
      },
    },
    { decodeEntities: true },
  );
  parser.write(html);
  parser.end();

  return out
    .join("")
    .replace(ZERO_WIDTH, "")
    .split("\n")
    .map((line) => line.replace(HORIZONTAL, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
