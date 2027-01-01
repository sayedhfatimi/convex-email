import {
  type ParserOptions,
  Tokenizer,
  type TokenizerCallbacks,
} from "htmlparser2";
import { CLOSES, VOID } from "./htmlTags.js";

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

/** What is asked of the parser besides, which its types keep to itself. */
type Open = {
  /** The open elements, the innermost first. */
  stack: string[];
  /** Closes the innermost. */
  popElement: (implied: boolean) => void;
};

/** Elements that are open but were left out, by name. */
class LeftOut {
  #count = new Map<string, number>();
  #all = 0;

  get none() {
    return this.#all === 0;
  }
  add(name: string) {
    this.#count.set(name, (this.#count.get(name) ?? 0) + 1);
    this.#all++;
  }
  /** Whether there was one to close. */
  close(name: string): boolean {
    const count = this.#count.get(name) ?? 0;
    if (count === 0) return false;
    this.#count.set(name, count - 1);
    this.#all--;
    return true;
  }
  clear() {
    this.#count.clear();
    this.#all = 0;
  }
}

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
 *
 * How deep it is, is asked of the parser each time: broken HTML would sooner or
 * later put a count of our own out of step with it. `cut`: a tag was left out.
 */
export function limitNesting(max = MAX_DEPTH): {
  parser: ParserOptions;
  cut: () => boolean;
} {
  let cut = false;
  /**
   * How deep the reading is that goes on now. sanitize-html reads what is in an
   * `iframe` by itself, in the middle of the rest: that counts on from there, so
   * that all of them together stay within the limit.
   */
  let depth = () => 0;

  class Limited extends Tokenizer {
    #html = "";

    constructor(
      options: ConstructorParameters<typeof Tokenizer>[0],
      callbacks: TokenizerCallbacks,
    ) {
      super(options, callbacks);
      const parser = callbacks as TokenizerCallbacks & Open;
      const { stack } = parser;
      const opens = parser.onopentagname.bind(parser);
      const closes = parser.onclosetag.bind(parser);
      const ends = parser.onend.bind(parser);
      const around = depth;
      depth = () => around() + stack.length;

      /** Whether a too deep element is open that drops all in it. */
      const hidden = () =>
        stack.slice(0, Math.max(0, depth() - max)).some((n) => HIDES.has(n));
      /** In the innermost element that wasn't, and in the one that hides. */
      const leftOut = new LeftOut();
      const leftOutHidden = new LeftOut();
      const settle = () => {
        if (depth() < max) leftOut.clear();
        if (!hidden()) leftOutHidden.clear();
      };
      const pop = () => {
        parser.popElement(true);
        settle();
      };
      const nameAt = (start: number, end: number) =>
        this.#html.slice(start, end).toLowerCase();

      // Without a name, the parser passes over the rest of a start tag too.
      parser.onopentagname = (start, end) => {
        if (depth() < max) return opens(start, end);
        const name = nameAt(start, end);
        // What this one closes, as the parser would, makes room for it.
        const ended = CLOSES.get(name);
        while (
          depth() >= max &&
          (hidden() ? leftOutHidden : leftOut).none &&
          ended?.has(stack[0] ?? "")
        ) {
          pop();
        }
        const empty =
          VOID.has(name) ||
          (name === "image" && !parser.isInForeignContext?.());
        const fits =
          depth() < max ||
          (!hidden() &&
            (empty ||
              HIDES.has(name) ||
              (name === "iframe" && depth() < max + MAX_IFRAMES)));
        if (fits) {
          opens(start, end);
          settle();
          return;
        }
        cut = true;
        if (!empty) (hidden() ? leftOutHidden : leftOut).add(name);
      };
      parser.onclosetag = (start, end) => {
        const name = nameAt(start, end);
        if (leftOutHidden.close(name)) return;
        if (leftOut.close(name)) {
          // It stood around the one that hides, so that ends with it.
          while (hidden()) pop();
          return;
        }
        closes(start, end);
        settle();
      };
      parser.onend = () => {
        ends();
        depth = around;
      };
    }

    // All the HTML comes in one piece.
    override write(html: string): void {
      this.#html = html;
      super.write(html);
    }
  }

  return { parser: { Tokenizer: Limited }, cut: () => cut };
}
