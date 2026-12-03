import { AwsClient } from "aws4fetch";
import type { SesCredentials } from "../../shared/types.js";

const REGION = /^[a-z]{2}(-[a-z]+)+-\d+$/;
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

/**
 * The region and bucket end up inside request URLs, so both are checked
 * before any URL is built (a crafted value could otherwise redirect the
 * signed request to another host).
 */
export function assertRegion(region: string): string {
  if (!REGION.test(region)) throw new Error("invalid SES region");
  return region;
}

export function assertBucket(bucket: string): string {
  if (!BUCKET.test(bucket)) throw new Error("invalid S3 bucket name");
  return bucket;
}

/** `amazonaws.com`, or `amazonaws.com.cn` for the China partition. */
export function awsDomain(region: string): string {
  return region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com";
}

/**
 * `retries: 0`: aws4fetch retries 10 times on 5xx/429 by default, but the
 * Workpool owns retries (a hidden retry loop would also re-send mail).
 */
export function awsClient(
  creds: SesCredentials,
  service: "ses" | "s3",
): AwsClient {
  return new AwsClient({
    accessKeyId: creds.accessKeyId,
    secretAccessKey: creds.secretAccessKey,
    ...(creds.sessionToken ? { sessionToken: creds.sessionToken } : {}),
    service,
    region: assertRegion(creds.region),
    retries: 0,
  });
}

/** Removes every credential value from text that may reach an error. */
export function scrubCredentials(text: string, creds: SesCredentials): string {
  let out = text;
  for (const secret of [
    creds.secretAccessKey,
    creds.accessKeyId,
    creds.sessionToken,
  ]) {
    if (secret) out = out.split(secret).join("[redacted]");
  }
  return out;
}
