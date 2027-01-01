import { Parser } from "htmlparser2";
import { describe, expect, it } from "vitest";
import { readTags } from "./htmlTags";

type Event = [string, string, Record<string, string>?];

const record = (read: (to: Parameters<typeof readTags>[1]) => void) => {
  const events: Event[] = [];
  read({
    onopentag: (name, attribs) =>
      events.push(["open", name.toLowerCase(), Object.fromEntries(attribs)]),
    ontext: (data) => events.push(["text", data]),
    onclosetag: (name) => events.push(["close", name.toLowerCase()]),
  });
  return events;
};

const ours = (html: string) => record((to) => readTags(html, to));
const theirs = (html: string) =>
  record((to) => {
    const parser = new Parser(
      {
        ...to,
        onopentag: (name, attribs) =>
          to.onopentag(name, new Map(Object.entries(attribs))),
      },
      { decodeEntities: true },
    );
    parser.write(html);
    parser.end();
  });

/** The same numbers each time, so that a failure can be seen again. */
function numbers(seed: number) {
  let x = seed;
  return (below: number) => {
    x = (x * 48271) % 2147483647;
    return x % below;
  };
}

const NAMES =
  "a b i p div span table tbody thead tr td th ul li ol dl dt dd h1 h2 form input select option optgroup button br hr img image svg math mi desc title foreignObject g style script textarea head body pre address ruby rt rp".split(
    " ",
  );
const TEXTS = ["x", " ", "\n", "&amp;", "&#65;", "&nope", "a < b", "<", ">"];
const ATTRIBUTES = [
  "",
  " hidden",
  ' style="a:b"',
  " href=x",
  " HREF='y' href=z",
];

describe("readTags", () => {
  it("says what htmlparser2's own parser says", () => {
    const next = numbers(7);
    const pick = (xs: string[]) => xs[next(xs.length)] as string;
    for (let i = 0; i < 20_000; i++) {
      // Few names at a time, so that they meet.
      const names = Array.from({ length: 1 + next(6) }, () => pick(NAMES));
      let html = "";
      for (let n = next(14); n >= 0; n--) {
        const kind = next(10);
        if (kind < 4) html += `<${pick(names)}${pick(ATTRIBUTES)}>`;
        else if (kind < 7) html += `</${pick(names)}>`;
        else if (kind === 7) html += `<${pick(names).toUpperCase()}/>`;
        else if (kind === 8) html += pick(TEXTS);
        else html += pick(["<!-- c -->", "<![CDATA[d]]>", "<!doctype html>"]);
      }
      expect(ours(html), html).toEqual(theirs(html));
    }
  });
});
