import { describe, expect, test } from "vitest";
import { cleanError, redact } from "./credentials.js";

const utf8Base64 = (s: string) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(s)));

describe("redact", () => {
  test("redact also removes base64 and URL-encoded echoes of a secret", () => {
    const secret = 're_k3y~~~/"x\\';
    const b64 = utf8Base64(secret);
    const forms = [
      b64.replace(/=+$/, ""),
      b64.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_"),
      encodeURIComponent(secret),
      JSON.stringify(secret).slice(1, -1),
    ];
    // The test is only meaningful if the four forms differ from the secret.
    for (const f of forms) expect(f).not.toBe(secret);
    const out = redact(forms.join(" | "), [secret]);
    for (const f of forms) expect(out).not.toContain(f);
    expect(out.split(" | ")).toHaveLength(4);
    expect(out).toBe(
      ["[redacted]", "[redacted]", "[redacted]", "[redacted]"].join(" | "),
    );
  });

  test("a secret under 8 characters is redacted only verbatim", () => {
    const out = redact("abc YWJj", ["abc"]);
    expect(out).toBe("[redacted] YWJj");
  });
});

describe("cleanError", () => {
  test("cleanError keeps one line and hides signed urls", () => {
    expect(
      cleanError(
        "fetch https://cdn.example/a?X-Amz-Signature=s3cr3t failed\n    at handler (src/x.ts:1:1)",
        [],
      ),
    ).toBe("fetch [url] failed");
  });
});
