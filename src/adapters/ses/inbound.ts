import { type Keep, parseMail } from "../../shared/largeMime.js";
import { discardBody } from "../../shared/readCapped.js";
import type {
  InboundNotification,
  ParsedInbound,
  SesCredentials,
} from "../../shared/types.js";
import { assertBucket, assertRegion, awsClient, awsDomain } from "./sigv4.js";

const INBOUND_TIMEOUT_MS = 60_000;
/** For one that is stored file by file while it comes in. */
const LARGE_INBOUND_TIMEOUT_MS = 300_000;
/** SES takes in up to 40 MB, and adds headers of its own. */
const MAX_INBOUND_BYTES = 42 * 1024 * 1024;

/**
 * Encodes per path segment. An empty key and `.`/`..` segments are refused:
 * the URL parser would normalise them out of the bucket path.
 */
function encodeKey(key: string): string {
  const segments = key.split("/");
  if (!key || segments.some((s) => s === "." || s === "..")) {
    throw new Error("invalid S3 object key");
  }
  return segments.map(encodeURIComponent).join("/");
}

export async function fetchSesInbound(
  creds: SesCredentials,
  n: InboundNotification,
  keep: Keep,
): Promise<ParsedInbound> {
  if (n.location.kind !== "s3") {
    throw new Error("not an SES inbound notification");
  }
  const region = assertRegion(creds.region);
  const bucket = assertBucket(n.location.bucket);
  if (!creds.inboundBuckets?.includes(bucket)) {
    throw new Error("S3 bucket is not an allowed inbound bucket");
  }
  const url = `https://s3.${region}.${awsDomain(region)}/${bucket}/${encodeKey(n.location.key)}`;

  const stop = new AbortController();
  const stopIn = (ms: number) => setTimeout(() => stop.abort(), ms);
  let timer = stopIn(INBOUND_TIMEOUT_MS);
  try {
    const res = await fetchObject(creds, url, stop.signal);
    return await parseMail(mailIn(res), keep, () => {
      clearTimeout(timer);
      timer = stopIn(LARGE_INBOUND_TIMEOUT_MS);
    });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchObject(
  creds: SesCredentials,
  url: string,
  signal: AbortSignal,
): Promise<Response> {
  let res: Response;
  try {
    // No redirects: a redirect target would not have been validated.
    res = await awsClient(creds, "s3").fetch(url, {
      method: "GET",
      redirect: "manual",
      signal,
    });
  } catch {
    throw new Error("SES inbound fetch failed");
  }
  if (
    res.type === "opaqueredirect" ||
    (res.status >= 300 && res.status < 400)
  ) {
    await discardBody(res);
    throw new Error("SES inbound fetch was redirected");
  }
  if (!res.ok) {
    await discardBody(res);
    throw new Error(`SES inbound fetch failed (${res.status})`);
  }
  if (Number(res.headers.get("content-length")) > MAX_INBOUND_BYTES) {
    await discardBody(res);
    throw new Error(TOO_LARGE);
  }
  return res;
}

const TOO_LARGE = "SES inbound message exceeds the size limit";

/** The body as it comes in. What goes wrong is told without the reason: that may name a signed URL. */
function mailIn(res: Response): ReadableStream<Uint8Array> {
  const reader = res.body?.getReader();
  let size = 0;
  return new ReadableStream({
    async pull(controller) {
      const next = await reader?.read().catch(() => {
        throw new Error("SES inbound fetch failed");
      });
      if (!next || next.done) {
        controller.close();
        return;
      }
      size += next.value.byteLength;
      if (size > MAX_INBOUND_BYTES) {
        await reader?.cancel().catch(() => undefined);
        throw new Error(TOO_LARGE);
      }
      controller.enqueue(next.value);
    },
    async cancel() {
      await reader?.cancel().catch(() => undefined);
    },
  });
}
