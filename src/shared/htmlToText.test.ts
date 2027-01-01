import { describe, expect, it } from "vitest";
import { htmlToText } from "./htmlToText";

/**
 * Upper bound for the linear-time guards. A regression they catch (quadratic
 * or catastrophic backtracking on 200k-2 MiB inputs) takes far longer than
 * this, while 1 s could flake on a loaded runner.
 */
const LINEAR_MS = 5_000;
const LINEAR_TIMEOUT = 20_000;

describe("htmlToText", () => {
  it("turns block elements and <br> into line breaks", () => {
    expect(htmlToText("<div>one</div><div>two<br>three</div>")).toBe(
      "one\ntwo\nthree",
    );
    expect(htmlToText("<p>a</p><p>b</p>")).toBe("a\n\nb");
    expect(
      htmlToText("<h1>T</h1><center>c</center><blockquote>q</blockquote>"),
    ).toBe("T\n\nc\n\nq");
  });

  it("prefixes list items with '- '", () => {
    expect(htmlToText("<ul><li>a</li><li>b</li></ul>")).toBe("- a\n- b");
  });

  it("separates table cells by a space and rows by a line", () => {
    expect(
      htmlToText(
        "<table><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table>",
      ),
    ).toBe("a b\nc d");
  });

  it("drops style, script, head, title and display:none content", () => {
    const html =
      "<html><head><title>T</title><style>p{color:red}</style></head>" +
      "<body><script>evil()</script><p>shown</p>" +
      '<div style="display: none">hidden</div>' +
      '<div style="DISPLAY:NONE !important">hidden too</div>' +
      "<div hidden>attr hidden</div><p>end</p></body></html>";
    expect(htmlToText(html)).toBe("shown\n\nend");
  });

  it("drops images entirely, alt text included", () => {
    expect(
      htmlToText(
        '<p>a<img src="https://t.example/p.gif" width="1" height="1" alt="px"></p><img alt="Logo" src="https://x.example/l.png">',
      ),
    ).toBe("a");
  });

  it("writes 'text [href]' when the text differs from the href", () => {
    expect(htmlToText('<a href="https://example.com/x">Open it</a>')).toBe(
      "Open it [https://example.com/x]",
    );
    expect(htmlToText('<a href="mailto:a@example.com">Mail us</a>')).toBe(
      "Mail us [mailto:a@example.com]",
    );
  });

  it("keeps a link's href on the line of its block text", () => {
    expect(
      htmlToText('<a href="https://x.example/p"><div>Block text</div></a>'),
    ).toBe("Block text [https://x.example/p]");
    expect(
      htmlToText(
        '<p>Hi <a href="https://x.example/p"><div>Block</div></a> after</p>',
      ),
    ).toBe("Hi\nBlock [https://x.example/p]\nafter");
  });

  it("writes just the text when it equals the href", () => {
    expect(
      htmlToText('<a href="https://example.com/x">https://example.com/x</a>'),
    ).toBe("https://example.com/x");
    expect(htmlToText('<a href="https://example.com/">example.com</a>')).toBe(
      "example.com",
    );
    expect(htmlToText('<a href="mailto:a@example.com">a@example.com</a>')).toBe(
      "a@example.com",
    );
  });

  it("skips hrefs that are not http(s) or mailto, and empty links", () => {
    expect(htmlToText('<a href="tel:+15550100">Call</a>')).toBe("Call");
    expect(htmlToText('<a href="#top">Top</a>')).toBe("Top");
    expect(htmlToText('<a href="javascript:x()">J</a>')).toBe("J");
    expect(
      htmlToText('<a href="https://example.com/"><img src="a.png"></a>'),
    ).toBe("");
  });

  it("decodes named and numeric entities", () => {
    expect(
      htmlToText(
        "<p>a &amp; b &lt;c&gt; &quot;d&quot; &#169; &#x1F600; &eacute;</p>",
      ),
    ).toBe('a & b <c> "d" © \u{1F600} é');
  });

  it("removes zero-width spacers and preheader padding", () => {
    const pad = "&nbsp;&zwnj;".repeat(40);
    expect(htmlToText(`<div>Hello​⁠﻿͏ world${pad}</div><div>${pad}</div>`)).toBe(
      "Hello world",
    );
  });

  it("keeps ordinary non-breaking spaces between words as spaces", () => {
    expect(htmlToText("<p>a&nbsp;b c</p>")).toBe("a b c");
  });

  it("collapses spaces, trims lines and limits blank lines", () => {
    expect(
      htmlToText(
        "<div>  a \t  b  </div><div></div><div></div><div> c <br><br><br><br> d</div>",
      ),
    ).toBe("a b\nc\n\nd");
    expect(htmlToText("<p>x</p>\n\n\n\n<p>y</p>")).toBe("x\n\ny");
  });

  it("keeps preformatted line breaks", () => {
    expect(htmlToText("<pre>a\nb</pre>")).toBe("a\nb");
  });

  it("copes with plain text, empty input and unbalanced markup", () => {
    expect(htmlToText("just words")).toBe("just words");
    expect(htmlToText("")).toBe("");
    expect(htmlToText("<div><p>open<b>bold")).toBe("openbold");
    expect(htmlToText("<style>a{}")).toBe("");
  });

  it("handles very deep nesting without recursion", () => {
    const depth = 20000;
    const html = `${"<div>".repeat(depth)}deep${"</div>".repeat(depth)}`;
    expect(htmlToText(html)).toBe("deep");
  });

  it(
    "is linear on many nested and many sequential links",
    () => {
      const n = 20_000;
      const nested = `${'<a href="https://x.example/">t'.repeat(n)}${"</a>".repeat(n)}`;
      const seq = '<a href="https://x.example/">t</a>'.repeat(n);
      const started = performance.now();
      const a = htmlToText(nested);
      const b = htmlToText(seq);
      expect(performance.now() - started).toBeLessThan(LINEAR_MS);
      expect(a.length).toBeGreaterThan(0);
      expect(b.length).toBeGreaterThan(0);
    },
    LINEAR_TIMEOUT,
  );

  const MAX = 2 * 1024 * 1024;
  const fill = (unit: string, size = MAX) =>
    unit.repeat(Math.floor(size / unit.length));
  const halves = (a: string, b: string) => fill(a, MAX / 2) + fill(b, MAX / 2);

  // 2 MiB is the most that is read of a mail.
  it.each([
    ["tags never closed", fill("<i> ")],
    ["blocks never closed", fill("<div>")],
    ["cells never closed", fill("<table><tr><td>")],
    ["tags closed in turn", halves("<i>", "</i>")],
    ["closing tags of no element", halves("<i>", "</b>")],
    ["closing tags of no paragraph", halves("<i>", "</p>")],
    ["hidden parts never closed", fill("<b hidden>")],
    ["closing tags in a hidden part", halves("<svg>", "</i>")],
    ["forms", halves("<i>", "<form>")],
    ["links never closed", fill('<a href="https://x.example/">')],
    ["attributes", `<a ${fill("a ")}>`],
    ["comments", fill("<!--")],
    ["entities", fill("&a")],
  ])(
    "reads 2 MiB of %s in linear time",
    (_name, html) => {
      const started = performance.now();
      expect(htmlToText(`<p>before</p>${html}`)).toMatch(/^before/);
      expect(performance.now() - started).toBeLessThan(LINEAR_MS);
    },
    LINEAR_TIMEOUT,
  );

  it("handles an anchor opened inside an anchor (the parser closes the first)", () => {
    expect(
      htmlToText(
        '<a href="https://a.example/">x<a href="https://b.example/">y</a></a>',
      ),
    ).toBe("x [https://a.example/]y [https://b.example/]");
  });

  it(
    "is linear on long runs of newlines, slashes and spaces",
    () => {
      const started = performance.now();
      htmlToText(`<pre>${"\n".repeat(200_000)}x</pre>`);
      htmlToText(`<a href="https://x.example/${"/".repeat(200_000)}a">q</a>`);
      htmlToText(`<a href="https://x.example/">${"/".repeat(200_000)}x</a>`);
      htmlToText(
        `<div style="${";".repeat(50_000)}${" ".repeat(100_000)}x">y</div>`,
      );
      expect(performance.now() - started).toBeLessThan(LINEAR_MS);
    },
    LINEAR_TIMEOUT,
  );

  it.each([
    ["title", "<title>SECRET</title>"],
    ["noscript", "<noscript>SECRET</noscript>"],
    ["template", "<template><p>SECRET</p></template>"],
    ["svg", "<svg><text>SECRET</text><g><title>SECRET</title></g></svg>"],
    ["math", "<math><mi>SECRET</mi></math>"],
    ["object", "<object>SECRET</object>"],
    ["iframe", "<iframe>SECRET</iframe>"],
    ["hidden attribute", "<div hidden>SECRET</div>"],
    [
      "display:none",
      '<div style="color:red; DISPLAY : None !important">SECRET</div>',
    ],
    ["visibility:hidden", '<span style="visibility:hidden">SECRET</span>'],
    ["style with a trailing semicolon", '<p style="display:none;">SECRET</p>'],
  ])("skips the whole subtree of %s", (_name, hidden) => {
    expect(htmlToText(`<p>before</p>${hidden}<p>after</p>`)).toBe(
      "before\n\nafter",
    );
  });

  it("skips hidden content nested deep inside visible content", () => {
    expect(
      htmlToText(
        '<div>a<span>b<div style="display:none"><p>x<b>SECRET</b></p><div>SECRET</div></div>c</span>d</div>',
      ),
    ).toBe("abcd");
  });

  it("keeps visible text after a hidden sibling and does not over-skip", () => {
    expect(
      htmlToText(
        '<div style="display:none">SECRET<br></div>visible<span style="display:block">shown</span><div style="margin:0;color:red">kept</div>',
      ),
    ).toBe("visibleshown\nkept");
  });

  it(
    "reads the style attribute without regex backtracking",
    () => {
      const started = performance.now();
      expect(
        htmlToText(
          `<div style="${";".repeat(100_000)}${" ".repeat(100_000)}display:none">SECRET</div>ok`,
        ),
      ).toBe("ok");
      htmlToText(`<div style="${"a:".repeat(100_000)}">x</div>`);
      expect(performance.now() - started).toBeLessThan(LINEAR_MS);
    },
    LINEAR_TIMEOUT,
  );

  it("adds no blank line for whitespace between blocks", () => {
    expect(htmlToText("<ul>\n  <li>a</li>\n  <li>b</li>\n</ul>")).toBe(
      "- a\n- b",
    );
    expect(
      htmlToText(
        "<table>\n<tr>\n<td>a</td>\n<td>b</td>\n</tr>\n<tr>\n<td>c</td>\n</tr>\n</table>",
      ),
    ).toBe("a b\nc");
    expect(htmlToText("<b>a</b> <i>b</i>")).toBe("a b");
  });

  it.each([
    ["semicolons", ";"],
    ["colons", ":"],
    ["alternating ;:", ";:"],
    ["alternating :;", ":;"],
    ["spaces and semicolons", " ;"],
  ])(
    "reads a 2 MiB style of %s in linear time",
    (_name, unit) => {
      const style = unit.repeat((2 * 1024 * 1024) / unit.length);
      const started = performance.now();
      expect(htmlToText(`<div style="${style}">kept</div>`)).toBe("kept");
      expect(
        htmlToText(`<div style="${style};display:none">SECRET</div>ok`),
      ).toBe("ok");
      expect(performance.now() - started).toBeLessThan(LINEAR_MS);
    },
    LINEAR_TIMEOUT,
  );
});
