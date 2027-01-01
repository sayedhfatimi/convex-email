import PostalMime, { addressParser, type PostalMimeOptions } from "postal-mime";
import { parseAddressList } from "./address.js";
import { hasMalformedHeaders } from "./headerBlock.js";
import { citedIn, decodedHeader } from "./threading.js";
import type { Addr, ParsedInbound } from "./types.js";

type PmAddress = {
  address?: string;
  name?: string;
  group?: PmAddress[];
};

function toAddr(a: PmAddress | undefined): Addr {
  const address = (a?.address ?? "").trim().toLowerCase();
  return a?.name ? { address, name: a.name } : { address };
}

function toAddrs(list: PmAddress[] | undefined): Addr[] {
  const out: Addr[] = [];
  for (const a of list ?? []) {
    if (a.group) out.push(...toAddrs(a.group));
    else if (a.address) out.push(toAddr(a));
  }
  return out;
}

function headerValue(
  headers: { key: string; value: string }[],
  name: string,
): string | undefined {
  return headers.find((h) => h.key === name)?.value;
}

/**
 * The addresses of every header called `name` (case-insensitive), parsed as
 * the MIME path parses them: encoded names decoded, groups flattened.
 * Undefined when no such header names an address or a group, so the caller
 * can fall back; an empty group such as `undisclosed-recipients:;` is `[]`.
 */
export function addressesFromHeaders(
  headers: { name: string; value: string }[],
  name: string,
): Addr[] | undefined {
  const lower = name.toLowerCase();
  const parsed: PmAddress[] = [];
  for (const h of headers) {
    if (h.name.toLowerCase() === lower && h.value.trim()) {
      parsed.push(...(addressParser(h.value) as PmAddress[]));
    }
  }
  const usable = parsed.filter(
    (a) => a.group !== undefined || (a.address ?? "").includes("@"),
  );
  return usable.length > 0 ? toAddrs(usable) : undefined;
}

/** Parse raw RFC 822 bytes. HTML is returned raw; callers sanitize separately. */
export async function parseMime(
  bytes: ArrayBuffer,
  options: Pick<PostalMimeOptions, "maxRfc822NestingDepth"> = {},
): Promise<ParsedInbound> {
  const email = await PostalMime.parse(bytes, options);

  const all = (name: string) =>
    email.headers
      .filter((h) => h.key === name)
      .map((h) => decodedHeader(h.value));

  const replyTo = email.replyTo
    ? toAddrs(email.replyTo)
    : parseAddressList(headerValue(email.headers, "reply-to") ?? "");

  const date = email.date ? Date.parse(email.date) : Number.NaN;

  return {
    messageId: email.messageId,
    ...citedIn(all("in-reply-to"), all("references")),
    from: toAddr(email.from),
    to: toAddrs(email.to),
    cc: toAddrs(email.cc),
    replyTo,
    subject: email.subject ?? "",
    text: email.text,
    html: email.html,
    headers: email.headers.map((h) => ({ name: h.key, value: h.value })),
    date: Number.isNaN(date) ? undefined : date,
    ...(hasMalformedHeaders(new Uint8Array(bytes))
      ? { malformedHeaders: true as const }
      : {}),
    attachments: email.attachments.map((a) => {
      // postal-mime (attachmentEncoding "arraybuffer") already hands back a
      // standalone ArrayBuffer, so keep it; only copy the other shapes.
      let content: ArrayBuffer;
      if (a.content instanceof ArrayBuffer) {
        content = a.content;
      } else {
        const raw =
          typeof a.content === "string"
            ? new TextEncoder().encode(a.content)
            : new Uint8Array(a.content);
        content = new ArrayBuffer(raw.byteLength);
        new Uint8Array(content).set(raw);
      }
      return {
        filename: a.filename ?? "",
        contentType: a.mimeType,
        size: content.byteLength,
        ...(a.contentId
          ? { contentId: a.contentId.replace(/^<|>$/g, "") }
          : {}),
        disposition:
          a.disposition === "inline" || (a.disposition == null && a.contentId)
            ? "inline"
            : "attachment",
        content,
      };
    }),
  };
}
