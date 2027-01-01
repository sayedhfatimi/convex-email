import {
  type ParserOptions,
  Tokenizer,
  type TokenizerCallbacks,
} from "htmlparser2";
import { VOID } from "./htmlTags.js";

/**
 * How many elements can stand in one another. Browsers draw about 512, and put
 * what is deeper side by side.
 */
export const MAX_DEPTH = 1024;

/** sanitize-html drops what is in these, as it stands in no page. */
export const DROPPED = ["script", "style", "textarea", "option", "xmp"];
const HIDES = new Set(DROPPED);

/** So many in one another has sanitize-html read what is in an `iframe`. */
const MAX_IFRAMES = 8;

/**
 * Keeps one cleaning by sanitize-html from nesting deeper than `MAX_DEPTH`. Its
 * parser looks through, and moves, all the open elements for a tag, and it holds
 * a record for each: 1.5 MiB of tags that nobody closes took minutes, and more
 * memory than a function has.
 *
 * The HTML is read once, by one tokenizer, so nothing can be read in two ways: a
 * start tag that is too deep is left out between the tokenizer and the parser,
 * with the end tag that belongs to it. What is in it stays, and is cleaned like
 * all else. An element whose content is dropped is never left out, as its
 * content would show. HTML that isn't so deep gives what it gave without this.
 */
export function limitNesting(max = MAX_DEPTH): {
  parser: ParserOptions;
  onOpenTag: (name: string) => void;
  onCloseTag: () => void;
} {
  // One for the cleaning and those it starts for what is in an `iframe`, so that
  // all of them together stay within the limit.
  let depth = 0;
  /** How deep the element stands that drops all in it, if it is too deep. */
  let hidesAt = Number.POSITIVE_INFINITY;
  /** The elements left out in the innermost one that isn't, by name. */
  const leftOut = new Map<string, number>();

  const fits = (name: string, html: boolean) =>
    depth < max ||
    VOID.has(name) ||
    (name === "image" && html) ||
    (HIDES.has(name) && hidesAt > depth) ||
    (name === "iframe" && depth < max + MAX_IFRAMES);

  class Limited extends Tokenizer {
    #html = "";

    constructor(
      options: ConstructorParameters<typeof Tokenizer>[0],
      parser: TokenizerCallbacks,
    ) {
      super(options, parser);
      const opens = parser.onopentagname.bind(parser);
      const closes = parser.onclosetag.bind(parser);
      const nameAt = (start: number, end: number) =>
        this.#html.slice(start, end).toLowerCase();
      // Without a name, the parser passes over the rest of a start tag too.
      parser.onopentagname = (start, end) => {
        const name = nameAt(start, end);
        if (fits(name, !parser.isInForeignContext?.())) opens(start, end);
        else leftOut.set(name, (leftOut.get(name) ?? 0) + 1);
      };
      parser.onclosetag = (start, end) => {
        const name = nameAt(start, end);
        const left = leftOut.get(name) ?? 0;
        if (left > 0) leftOut.set(name, left - 1);
        else closes(start, end);
      };
    }

    // All the HTML comes in one piece.
    override write(html: string): void {
      this.#html = html;
      super.write(html);
    }
  }

  return {
    parser: { Tokenizer: Limited },
    onOpenTag: (name) => {
      if (HIDES.has(name) && depth >= max && hidesAt > depth) {
        hidesAt = depth;
      }
      depth++;
    },
    onCloseTag: () => {
      depth--;
      if (depth <= hidesAt) hidesAt = Number.POSITIVE_INFINITY;
      if (depth < max) leftOut.clear();
    },
  };
}
