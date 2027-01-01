import { describe, expect, it } from "vitest";
import { sanitizeInboundHtml } from "./sanitize";

describe("sanitizeInboundHtml", () => {
  it("drops scripts, handlers and javascript: URLs, keeps remote images", () => {
    const out = sanitizeInboundHtml(
      '<p onclick="x()">a</p><script>b</script><a href="javascript:c">d</a><img src="https://t.example/p.gif">',
    );
    expect(out.html).toContain("<p>a</p>");
    expect(out.html).not.toContain("script");
    expect(out.html).not.toContain("onclick");
    expect(out.html).not.toContain("javascript:");
    expect(out.html).toContain('src="https://t.example/p.gif"');
    expect(out.html).toContain("data-remote-image");
    expect(out.hasRemoteImages).toBe(true);
  });

  it("drops forms and iframes", () => {
    const out = sanitizeInboundHtml(
      '<form action="/x"><input name="a"></form><iframe src="https://e.example"></iframe><p>ok</p>',
    );
    expect(out.html).not.toMatch(/<(form|input|iframe)/);
    expect(out.html).toContain("<p>ok</p>");
    expect(out.hasRemoteImages).toBe(false);
  });

  it("reports no remote images for non-http image sources", () => {
    const out = sanitizeInboundHtml('<img src="javascript:alert(1)"><p>x</p>');
    expect(out.hasRemoteImages).toBe(false);
    expect(out.html).not.toContain("javascript:");
  });

  it("opens links safely", () => {
    const out = sanitizeInboundHtml('<a href="https://a.example">l</a>');
    expect(out.html).toContain('target="_blank"');
    expect(out.html).toContain('rel="noopener noreferrer"');
  });

  it("keeps cid images unmarked", () => {
    const cid = sanitizeInboundHtml('<img src="cid:x@y">');
    expect(cid.html).toContain('src="cid:x@y"');
    expect(cid.html).not.toContain("data-remote-image");
    expect(cid.hasRemoteImages).toBe(false);
  });

  it("keeps raster data: images unmarked (Resend inlines cid images as data URIs)", () => {
    for (const type of ["png", "jpeg", "gif", "webp", "PNG"]) {
      const src = `data:image/${type};base64,iVBORw0KGgo=`;
      const out = sanitizeInboundHtml(`<p>Hi</p><img alt="logo" src="${src}">`);
      expect(out.html).toBe(`<p>Hi</p><img alt="logo" src="${src}" />`);
      expect(out.hasRemoteImages).toBe(false);
    }
  });

  it.each([
    ["svg", '<img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=">'],
    ["html", '<img src="data:text/html;base64,PGI+aTwvYj4=">'],
    ["not base64", '<img src="data:image/png,AAAA">'],
    ["extra parameter", '<img src="data:image/png;charset=utf-8;base64,AAAA">'],
    ["bad alphabet", '<img src="data:image/png;base64,AA<AA">'],
    ["empty payload", '<img src="data:image/png;base64,">'],
    ["whitespace", '<img src="data:image/png;base64,AA AA">'],
    ["entity tab", '<img src="data:image/png;ba&#9;se64,AAAA">'],
    ["control char", '<img src="\x01data:image/png;base64,AAAA">'],
    ["leading space", '<img src=" data:image/png;base64,AAAA">'],
    ["trailing newline", '<img src="data:image/png;base64,AAAA\n">'],
  ])("still drops a data: image source (%s)", (_n, html) => {
    const out = sanitizeInboundHtml(html);
    expect(out.html).not.toContain("src=");
    expect(out.html).not.toContain("data:");
    expect(out.hasRemoteImages).toBe(false);
  });

  it("does not allow data: anywhere else", () => {
    const d = "data:image/png;base64,AAAA";
    for (const html of [
      `<a href="${d}">x</a>`,
      `<a href="data:text/html;base64,AAAA">x</a>`,
      `<img srcset="${d} 1x" src="https://t.example/a.gif">`,
      `<p background="${d}" style="background:url(${d})">x</p>`,
      `<table background="${d}"><tr><td>x</td></tr></table>`,
    ]) {
      expect(sanitizeInboundHtml(html).html).not.toContain("data:");
    }
  });

  it.each([
    ["tab", '<img src="ht\ttps://t.example/p.gif">'],
    ["entity tab", '<img src="ht&#9;tps://t.example/p.gif">'],
    ["control char", '<img src="\x01https://t.example/p.gif">'],
  ])("marks obfuscated remote images (%s)", (_n, html) => {
    const out = sanitizeInboundHtml(html);
    expect(out.hasRemoteImages).toBe(true);
    expect(out.html).toContain("data-remote-image");
    expect(out.html).toContain('src="https://t.example/p.gif"');
  });

  it("never lets input set the remote marker", () => {
    const out = sanitizeInboundHtml('<img src="cid:x@y" data-remote-image>');
    expect(out.html).toContain('src="cid:x@y"');
    expect(out.html).not.toContain("data-remote-image");
    expect(out.hasRemoteImages).toBe(false);
  });

  it.each([
    ["in a link", '<a href="https://x.example/<!-- -->a">text</a>'],
    ["in one with no end", '<a href="<!--javascript:x">text</a>'],
    ["with a blank in it", '<a href="x<!\n-- -->">text</a>'],
    ["written as entities", '<a href="x&lt;!&#45;- -->">text</a>'],
  ])("leaves out an address with a comment %s, not the text", (_, html) => {
    expect(sanitizeInboundHtml(html).html).toBe(
      '<a target="_blank" rel="noopener noreferrer">text</a>',
    );
  });

  it("leaves out an image source with a comment in it, and marks nothing", () => {
    for (const src of [
      "https://x.example/<!-- -->p.gif",
      "ht<!-- -->tps://x.example/p.gif",
      "cid:a<!---->b",
      "/<! -- -->p.gif",
    ]) {
      const out = sanitizeInboundHtml(`<img alt="a" src="${src}" width="1">`);
      expect(out.html).toBe('<img alt="a" width="1" />');
      expect(out.hasRemoteImages).toBe(false);
    }
  });

  it("keeps the order of a link's attributes", () => {
    const { html } = sanitizeInboundHtml('<a name="n" href="/x<!-" rel="r">x');
    expect(html).toBe(
      '<a name="n" href="/x&lt;!-" rel="noopener noreferrer" target="_blank">x</a>',
    );
  });

  // Each of these took from half a minute to minutes.
  it.each([
    ["a link", '<a href="x', "<!---->", '">text</a>'],
    ["a link, with blanks", '<a href="x', "<! -- -- >", '">text</a>'],
    ["an image", '<img src="https://x.example/', "<!---->", '">text'],
  ])(
    "takes little time for comments in the address of %s",
    (_, before, part, after) => {
      const html =
        before + part.repeat((3 * 1024 * 1024) / part.length) + after;
      const out = sanitizeInboundHtml(html).html;
      expect(out.length).toBeLessThan(100);
      expect(out).toContain("text");
    },
  );

  it("drops malformed cid sources", () => {
    const out = sanitizeInboundHtml('<img src="cid:javascript:alert(1)">');
    expect(out.html).not.toContain("src=");
    expect(out.hasRemoteImages).toBe(false);
  });
});
