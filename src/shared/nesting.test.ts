import { Parser } from "htmlparser2";
import sanitizeHtml from "sanitize-html";
import { describe, expect, it } from "vitest";
import { DROPPED, limitNesting, MAX_DEPTH } from "./nesting";
import { sanitizeInboundHtml } from "./sanitize";

/** The same numbers each time, so that a failure can be seen again. */
function numbers(seed: number) {
  let x = seed;
  return (below: number) => {
    x = (x * 48271) % 2147483647;
    return x % below;
  };
}

const NAMES =
  "a b i p div span table tbody tr td ul li dl dt dd h1 h2 form input select option button br hr img image svg math mi title foreignObject style script textarea xmp iframe noscript noembed plaintext template body pre x-y object".split(
    " ",
  );
const ATTRIBUTES = [
  "",
  "",
  ' onclick="x()"',
  ' href="javascript:x"',
  ' href="&#106;avascript:x"',
  ' href="https://x.example/>"',
  ' title="<script>"',
  " alt='<b>'",
  " src=x onerror=y",
  ' src="https://x.example/p.gif"',
  " data-remote-image",
  ' "',
  " =x",
  " \0x=y",
  "/",
  "\n",
];
const TEXTS = [
  "x",
  " ",
  "&amp;",
  "&lt;script&gt;",
  "&#60;b>",
  "&nope",
  "<",
  "<1",
  ">",
  "\0",
  "</",
  "</ b>",
  "<?php ?>",
  "<![CDATA[<b>]]>",
  "<![CDATA[",
  "<!-- <b> -->",
  "<!-->",
  "<!--",
  "-->",
  "<!doctype html>",
];

/** Documents of tags that meet, of few names each, with much that is broken. */
function* documents(count: number, seed: number, length = 20) {
  const next = numbers(seed);
  const pick = (xs: string[]) => xs[next(xs.length)] as string;
  for (let i = 0; i < count; i++) {
    const names = Array.from({ length: 1 + next(6) }, () => pick(NAMES));
    let html = "";
    for (let n = next(length); n >= 0; n--) {
      const kind = next(11);
      const name = next(5) === 0 ? pick(names).toUpperCase() : pick(names);
      if (kind < 5) html += `<${name}${pick(ATTRIBUTES)}>`;
      else if (kind < 8) html += `</${name}>`;
      else if (kind === 8) html += `<${name}/>`;
      else html += pick(TEXTS);
    }
    yield html;
  }
}

const TAGS = new Set([
  ...sanitizeHtml.defaults.allowedTags,
  ...["img", "h1", "h2"],
]);
const ATTRIBUTE = new Set(
  "a.href a.name a.target a.rel img.src img.alt img.width img.height img.data-remote-image".split(
    " ",
  ),
);

/** The deepest element, and all in cleaned HTML that should not be there. */
function look(html: string) {
  let depth = 0;
  let deepest = 0;
  const wrong: string[] = [];
  const parser = new Parser({
    onopentag(tag, attribs) {
      deepest = Math.max(deepest, ++depth);
      if (!TAGS.has(tag)) wrong.push(tag);
      for (const [name, value] of Object.entries(attribs)) {
        const url = name === "href" || name === "src";
        const scheme = /^\s*([a-z][a-z0-9+.-]*):/i.exec(value)?.[1];
        if (
          !ATTRIBUTE.has(`${tag}.${name}`) ||
          (url && scheme && !/^(https?|mailto|cid)$/i.test(scheme))
        ) {
          wrong.push(`${tag} ${name}=${value}`);
        }
      }
    },
    onclosetag: () => {
      depth--;
    },
  });
  parser.write(html);
  parser.end();
  return { deepest, wrong };
}

/** What is shown of cleaned HTML, in which each `<` begins a tag. */
const shown = (html: string) => html.replace(/<[^>]*>/g, "");

const allowed = {
  allowedTags: [...TAGS],
  allowedAttributes: { a: ["href", "name"], img: ["src", "alt"] },
};

const limited = (html: string, max?: number) =>
  sanitizeHtml(html, {
    ...allowed,
    ...limitNesting(max),
    nonTextTags: DROPPED,
  });

describe("limitNesting", () => {
  it("changes nothing of HTML that isn't too deep", () => {
    const different = [...documents(1500, 7)].filter(
      (html) => sanitizeHtml(html, allowed) !== limited(html),
    );
    expect(different).toEqual([]);
  });

  it("leaves nothing in that the cleaning removes, however deep", () => {
    const next = numbers(3);
    const found: [string, string[]][] = [];
    for (const html of documents(1500, 11)) {
      const { wrong } = look(limited(html, 1 + next(4)));
      if (wrong.length > 0) found.push([html, wrong]);
    }
    for (const html of documents(60, 13)) {
      // So deep that the limit falls somewhere in the document.
      const deep = "<div>".repeat(MAX_DEPTH - next(8)) + html;
      const { wrong } = look(sanitizeInboundHtml(deep).html);
      if (wrong.length > 0) found.push([html, wrong]);
    }
    expect(found).toEqual([]);
  });

  it("shows the same words of balanced HTML, each where it was", () => {
    const quotes = (n: number) =>
      `${"<blockquote><b>in".repeat(n)}${"</b>out</blockquote>".repeat(n)}end`;
    const { html } = sanitizeInboundHtml(quotes(MAX_DEPTH));
    expect(shown(html)).toBe(shown(quotes(MAX_DEPTH)));
    // What was left out took its own end tag with it.
    expect(html.endsWith("</b>out</blockquote>end")).toBe(true);
    expect(look(html).deepest).toBe(MAX_DEPTH);
  });

  it("drops what is in an element that isn't shown, at any depth", () => {
    const bad = [];
    for (const name of [...DROPPED, "SCRIPT", "Style"]) {
      for (const around of ["", "<svg>", "<b><x-y>", "<iframe>"]) {
        for (const over of [-2, -1, 0, 1, 5]) {
          const { html } = sanitizeInboundHtml(
            `${"<div>".repeat(MAX_DEPTH + over)}${around}<${name}>alert(1)</${name}>after`,
          );
          const text = shown(html);
          if (text !== "after") bad.push([name, around, over, text]);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it("finds images that are too deep, and marks them", () => {
    const deep = "<b>".repeat(MAX_DEPTH * 2);
    for (const name of ["img", "image", "IMG"]) {
      const out = sanitizeInboundHtml(
        `${deep}<${name} src="https://x.example/p.gif" onerror=x()>`,
      );
      expect(out.hasRemoteImages).toBe(true);
      expect(out.html.match(/<img[^>]*>/g)).toEqual([
        '<img src="https://x.example/p.gif" data-remote-image />',
      ]);
    }
  });

  // Each of these took from half a minute to many, or all the memory there is.
  it.each([
    ["tags that nobody closes", "<div>", ""],
    ["tags closed by others", "<b><x-y></i>", ""],
    ["tables in tables", "<table><tr><td>", ""],
    ["an option with tags in it", "<option><b>", ""],
    ["foreign elements", "<svg><desc>", ""],
    ["scripts that aren't read as such", "<script>", "<svg>"],
    ["frames that aren't read as such", "<iframe>", "<svg>"],
  ])("takes little time and memory for %s", (_what, part, before) => {
    const size = 1024 * 1024;
    const html = before + part.repeat(size / part.length);
    const out = sanitizeInboundHtml(html).html;
    expect(look(out).deepest).toBeLessThanOrEqual(MAX_DEPTH);
  });
});
