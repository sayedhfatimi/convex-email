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
    parser: limitNesting(max).parser,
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

  it("holds after frames with HTML that is broken, and with tags of all kinds", () => {
    const next = numbers(5);
    const deeper: string[] = [];
    for (const html of documents(1500, 17)) {
      const max = 1 + next(4);
      const frames = `<iframe>${["<b ", "</b", "<b><i", "x"][next(4)]}</iframe>`;
      const all = frames.repeat(next(5)) + html + "<b><x-y></i>".repeat(9);
      // An image, or a paragraph that only ends, takes one more.
      if (look(limited(all, max)).deepest > max + 1) deeper.push(all);
    }
    expect(deeper).toEqual([]);
  });

  it("says when a tag was left out, and only then", () => {
    const deep = "<div>".repeat(MAX_DEPTH);
    const cut = (html: string) => sanitizeInboundHtml(html).cut;
    expect(cut(deep)).toBe(false);
    expect(cut(`${deep}a<br><img src="cid:x"></i></div><b>b</b>`)).toBe(false);
    // One takes the place of the one before.
    expect(cut(`${deep}</div>${"<li>x".repeat(3)}`)).toBe(false);
    expect(cut(`${deep}<a href="https://x.example">x</a>`)).toBe(true);
    expect(cut(`${deep}<x-y>`)).toBe(true);
    expect(cut(`${deep}</div><iframe><p><b>x</b></iframe>`)).toBe(true);
  });

  it("shows what follows an element that isn't shown and has no end tag", () => {
    const bad = [];
    for (const html of [
      "<select><option>a<option>b</select>after",
      "<select><optgroup><option>a<optgroup><option>b</select>after",
      "<b><select><option>a<i>c</i></select></b>after",
      "<div><select><option>a<b>c</div>after",
      "<option>a<select>after",
      "<option>a<option><b>b</b><option>c</option>after",
    ]) {
      for (const over of [-3, -2, -1, 0, 1, 5]) {
        const out = sanitizeInboundHtml(
          "<div>".repeat(MAX_DEPTH + over) + html,
        );
        if (shown(out.html) !== "after")
          bad.push([html, over, shown(out.html)]);
      }
    }
    expect(bad).toEqual([]);
  });

  it("gives an end tag to the element it belongs to, left out or not", () => {
    const bad = [];
    const divs = (n: number) => ["<div>".repeat(n), "</div>".repeat(n)];
    for (const [over, html, cleaned] of [
      // The first `</b>` belongs to a tag in the option, the next around it.
      [
        -2,
        "<b><p><option><b>secret</b>more</option>after</b>",
        "<b><p>after</p></b>",
      ],
      // What was left out ends with what it stood in, and takes no end tag
      // from what comes later.
      [-2, "<p><i><b>x</i></p><b>q</b>r", "<p><i>x</i></p><b>q</b>r"],
      [
        -2,
        "<p><i><option><b>x</option></i></p><b>q</b>r",
        "<p><i></i></p><b>q</b>r",
      ],
      [-1, "<p><b>x<hr><b>q</b>r", "<p>x</p><hr /><b>q</b>r"],
    ] as const) {
      const [before, after] = divs(MAX_DEPTH + over);
      const out = sanitizeInboundHtml(before + html).html;
      if (out !== before + cleaned + after) {
        bad.push([html, out.replace(/(<\/?div>)+/g, "|")]);
      }
    }
    expect(bad).toEqual([]);
  });

  it("closes nothing for a new tag while one that was left out stands in it", () => {
    const [before, after] = [
      `<b>${"<div>".repeat(MAX_DEPTH - 2)}`,
      `${"</div>".repeat(MAX_DEPTH - 2)}</b>`,
    ];
    // The `</b>` belongs to the one in the list, not to the outermost.
    const list = sanitizeInboundHtml(`${before}<li><b>x<li>y</b>z`).html;
    expect(list).toBe(`${before}<li>xyz</li>${after}`);
    const option = sanitizeInboundHtml(
      `${before}<p><option><b>x<option>y</b>z</p>after`,
    ).html;
    expect(option).toBe(`${before}<p></p>after${after}`);
  });

  it("forgets what was left out of an option that ends with what is around it", () => {
    const [before, after] = [
      `<i>${"<div>".repeat(MAX_DEPTH - 2)}`,
      `${"</div>".repeat(MAX_DEPTH - 2)}</i>`,
    ];
    // The `</b>` ends the option and the tag in it, so `</i>` is the outermost's.
    const { html } = sanitizeInboundHtml(
      `${before}<p><b><option><i>x</b>y</i>z`,
    );
    expect(html).toBe(`${before}<p>y</p>${after}z`);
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
    ["options in selects", "<select><option>", ""],
    ["tags after broken frames", "<b><x-y></i>", "<iframe><b </iframe>"],
    ["scripts that aren't read as such", "<script>", "<svg>"],
    ["frames that aren't read as such", "<iframe>", "<svg>"],
  ])("takes little time and memory for %s", (_what, part, before) => {
    const size = 1024 * 1024;
    const html =
      before.repeat(before.length > 9 ? MAX_DEPTH * 9 : 1) +
      part.repeat(size / part.length);
    const out = sanitizeInboundHtml(html).html;
    expect(look(out).deepest).toBeLessThanOrEqual(MAX_DEPTH);
  });
});
