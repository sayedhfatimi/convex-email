import PostalMime from "postal-mime";
import { parseAddressList } from "./address";
import type { Addr, ParsedInbound } from "./types";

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

/** Parse raw RFC 822 bytes. HTML is returned raw; callers sanitize separately. */
export async function parseMime(bytes: ArrayBuffer): Promise<ParsedInbound> {
  const email = await PostalMime.parse(bytes);

  const refsRaw = headerValue(email.headers, "references") ?? email.references;
  const references = (refsRaw ?? "").split(/\s+/).filter(Boolean);

  const replyTo = email.replyTo
    ? toAddrs(email.replyTo)
    : parseAddressList(headerValue(email.headers, "reply-to") ?? "");

  const date = email.date ? Date.parse(email.date) : Number.NaN;

  return {
    messageId: email.messageId,
    inReplyTo: email.inReplyTo,
    references,
    from: toAddr(email.from),
    to: toAddrs(email.to),
    cc: toAddrs(email.cc),
    replyTo,
    subject: email.subject ?? "",
    text: email.text,
    html: email.html,
    headers: email.headers.map((h) => ({ name: h.key, value: h.value })),
    date: Number.isNaN(date) ? undefined : date,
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
