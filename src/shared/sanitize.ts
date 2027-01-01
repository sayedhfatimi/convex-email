import sanitizeHtml from "sanitize-html";
import { DROPPED, limitNesting } from "./nesting.js";

// biome-ignore lint/suspicious/noControlCharactersInRegex: mirrors the control-char stripping browsers and sanitize-html apply to URLs
const STRIP = /[\x00-\x20]/g;
const REMOTE_SRC = /^https?:\/\//;
// Raster images only, base64, no parameters. Tested on the raw value, so any
// whitespace or control character fails it.
const DATA_IMAGE_SRC =
  /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+=*$/i;
const CID_SRC = /^cid:[^\s:]+$/;

/**
 * Whether a comment begins in a URL, once the blanks are out. sanitize-html
 * takes each out by itself and copies the rest each time, which took minutes for
 * a few megabytes of them. No real mail has one, so such a URL is left out.
 */
const hasComment = (url = "") => url.replace(STRIP, "").includes("<!--");

/**
 * Clean attacker-controlled inbound HTML. Runs in Convex's default runtime
 * (proven in Task 1). Allow-list modelled on vemail's inbound sanitiser, but
 * images are limited to http(s) sources. Takes time in proportion to the HTML,
 * however its tags are nested, and broken (see `limitNesting`), and whatever is
 * in a URL (see `hasComment`). `cut`: it was so deep that tags were left out,
 * such as a link, or the text of a broken element.
 */
export function sanitizeInboundHtml(html: string): {
  html: string;
  hasRemoteImages: boolean;
  cut: boolean;
} {
  let hasRemoteImages = false;
  const nesting = limitNesting();
  const clean = sanitizeHtml(html, {
    parser: nesting.parser,
    nonTextTags: DROPPED,
    allowedTags: sanitizeHtml.defaults.allowedTags.concat(["img", "h1", "h2"]),
    allowedAttributes: {
      a: ["href", "name", "target", "rel"],
      img: ["src", "alt", "width", "height", "data-remote-image"],
    },
    allowedSchemes: ["http", "https", "mailto"],
    allowedSchemesByTag: { img: ["http", "https", "cid", "data"] },
    allowProtocolRelative: false,
    transformTags: {
      a: (tagName, attribs) => {
        const { href, ...rest } = attribs;
        return {
          tagName,
          attribs: {
            ...(hasComment(href) ? rest : attribs),
            target: "_blank",
            rel: "noopener noreferrer",
          },
        };
      },
      img: (tagName, attribs) => {
        // The marker comes only from the sanitiser, never from input.
        const { "data-remote-image": _drop, src: rawSrc, ...rest } = attribs;
        if (hasComment(rawSrc)) return { tagName, attribs: rest };
        // A data: source stays only when it is a plain raster image; it is
        // local, so it is not marked remote. Anything else loses its src.
        if (/^data:/i.test((rawSrc ?? "").replace(STRIP, ""))) {
          return {
            tagName,
            attribs: DATA_IMAGE_SRC.test(rawSrc ?? "")
              ? { ...rest, src: rawSrc as string }
              : rest,
          };
        }
        // Decide on the same normalised value the scheme filter keeps.
        const src = (rawSrc ?? "").replace(STRIP, "").toLowerCase();
        if (CID_SRC.test(src)) {
          return {
            tagName,
            attribs: { ...rest, src: (rawSrc ?? "").replace(STRIP, "") },
          };
        }
        if (REMOTE_SRC.test(src)) {
          hasRemoteImages = true;
          return {
            tagName,
            attribs: {
              ...rest,
              src: (rawSrc ?? "").replace(STRIP, ""),
              "data-remote-image": "",
            },
          };
        }
        return { tagName, attribs: rest };
      },
    },
  });
  return { html: clean, hasRemoteImages, cut: nesting.cut() };
}
