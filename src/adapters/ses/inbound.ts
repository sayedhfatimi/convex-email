import { parseMime } from "../../shared/mime.js";
import { discardBody, readCapped } from "../../shared/readCapped.js";
import type {
  InboundNotification,
  ParsedInbound,
  SesCredentials,
} from "../../shared/types.js";
import { SES_MAX_BYTES } from "./send.js";
import { assertBucket, assertRegion, awsClient, awsDomain } from "./sigv4.js";

const INBOUND_TIMEOUT_MS = 60_000;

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

  let res: Response;
  try {
    // No redirects: a redirect target would not have been validated.
    res = await awsClient(creds, "s3").fetch(url, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(INBOUND_TIMEOUT_MS),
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
  let bytes: ArrayBuffer | null;
  try {
    bytes = await readCapped(res, SES_MAX_BYTES);
  } catch {
    throw new Error("SES inbound fetch failed");
  }
  if (!bytes) throw new Error("SES inbound message exceeds the size limit");
  return parseMime(bytes);
}
