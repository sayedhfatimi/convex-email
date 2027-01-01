import { Tokenizer, type TokenizerCallbacks } from "htmlparser2";

/**
 * Reads HTML tag by tag, as `Parser` of htmlparser2 does, with its tokenizer and
 * its rules for tags that are left out. But `Parser` looks through, and moves,
 * all the open elements for a tag, so 2 MiB of tags that nobody closes keep it
 * busy for minutes. This takes time in proportion to the HTML.
 */

type Handler = {
  onopentag: (name: string, attribs: Map<string, string>) => void;
  ontext: (data: string) => void;
  /** For each opened element, in turn, one without an end tag too. */
  onclosetag: (name: string) => void;
};

const words = (s: string) => s.split(" ");

const FORM = words("input option optgroup select button datalist textarea");
const HEADING = words("h1 h2 h3 h4 h5 h6 p");
/** Opening one of these closes each of those, as long as one is the innermost. */
export const CLOSES = new Map<string, Set<string>>(
  (
    [
      ["tr", "tr th td"],
      ["th", "th"],
      ["td", "thead th td"],
      ["body", "head link script"],
      ["a", "a"],
      ["li", "li"],
      ["option", "option"],
      ["optgroup", "optgroup option"],
      ["h1 h2 h3 h4 h5 h6", HEADING.join(" ")],
      ["select input output button datalist textarea", FORM.join(" ")],
      ["dd dt", "dd dt"],
      ["rt rp", "rt rp"],
      ["tbody tfoot", "thead tbody"],
      [
        "p address article aside blockquote details div dl fieldset figcaption figure footer form header hr main nav ol pre section table ul",
        "p",
      ],
    ] as const
  ).flatMap(([opened, closed]) =>
    words(opened).map((name) => [name, new Set(words(closed))] as const),
  ),
);

/** Elements that hold nothing. */
export const VOID = new Set(
  words(
    "area base basefont br col command embed frame hr img input isindex keygen link meta param source track wbr",
  ),
);

/** SVG and MathML have rules of their own, up to an element that holds HTML. */
const FOREIGN = new Set(["svg", "math"]);
const HOLDS_HTML = new Set(
  words("mi mo mn ms mtext annotation-xml desc title"),
);

export function readTags(html: string, to: Handler): void {
  /** The open elements, the innermost last. `within`: what it stands in. */
  const open: { name: string; within: string }[] = [];
  const count = new Map<string, number>();
  /** `svg`, `math`, or empty for HTML. */
  let context = "";
  let tag = "";
  let attribs: Map<string, string> | undefined;
  let attribute = "";
  let value = "";

  const close = () => {
    const last = open.pop();
    if (!last) return;
    count.set(last.name, (count.get(last.name) ?? 1) - 1);
    context = last.within;
    to.onclosetag(last.name);
  };
  const isOpen = (name: string) => (count.get(name) ?? 0) > 0;

  const begin = (name: string) => {
    tag = name;
    // A form in a form doesn't count.
    if (name === "form" && isOpen(name)) {
      tag = "";
      return;
    }
    const closes = CLOSES.get(name);
    while (closes?.has(open.at(-1)?.name ?? "")) close();
    attribs = new Map();
    if (VOID.has(name)) return;
    open.push({ name, within: context });
    count.set(name, (count.get(name) ?? 0) + 1);
    if (FOREIGN.has(name)) context = name;
    else if (
      HOLDS_HTML.has(name) ||
      (name === "foreignobject" && context === "svg")
    ) {
      context = "";
    }
  };
  const end = () => {
    if (attribs) {
      to.onopentag(tag, attribs);
      if (VOID.has(tag)) to.onclosetag(tag);
    }
    attribs = undefined;
  };
  const endAndClose = () => {
    end();
    if (tag !== "" && open.at(-1)?.name === tag) close();
  };
  const nameAt = (start: number, stop: number) => {
    const name = html.slice(start, stop).toLowerCase();
    return name === "image" && context === "" ? "img" : name;
  };
  const nothing = () => {};

  const callbacks: TokenizerCallbacks = {
    isInForeignContext: () => context !== "",
    ontext: (start, stop) => to.ontext(html.slice(start, stop)),
    ontextentity: (code) => to.ontext(String.fromCodePoint(code)),
    oncdata: (start, stop, offset) => {
      if (context !== "") to.ontext(html.slice(start, stop - offset));
    },
    onopentagname: (start, stop) => begin(nameAt(start, stop)),
    onopentagend: end,
    onselfclosingtag: () => (context === "" ? end() : endAndClose()),
    onattribname: (start, stop) => {
      attribute = html.slice(start, stop).toLowerCase();
    },
    onattribdata: (start, stop) => {
      value += html.slice(start, stop);
    },
    onattribentity: (code) => {
      value += String.fromCodePoint(code);
    },
    onattribend: () => {
      if (attribs && !attribs.has(attribute)) attribs.set(attribute, value);
      value = "";
    },
    onclosetag: (start, stop) => {
      const name = nameAt(start, stop);
      if (isOpen(name)) {
        while (open.at(-1)?.name !== name) close();
        close();
      } else if (name === "p") {
        begin(name);
        endAndClose();
      } else if (name === "br") {
        to.onopentag(name, new Map());
        to.onclosetag(name);
      }
    },
    oncomment: nothing,
    ondeclaration: nothing,
    onprocessinginstruction: nothing,
    onend: () => {
      while (open.length > 0) close();
    },
  };
  const tokenizer = new Tokenizer({ decodeEntities: true }, callbacks);
  tokenizer.write(html);
  tokenizer.end();
}
