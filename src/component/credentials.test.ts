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

  test("redact removes a lower-case percent-encoded echo", () => {
    const secret = "re_k3y/abc+def";
    const lower = encodeURIComponent(secret).replace(/%[0-9A-F]{2}/g, (m) =>
      m.toLowerCase(),
    );
    expect(lower).toContain("%2f");
    expect(redact(`x ${lower} y`, [secret])).toBe("x [redacted] y");
  });

  test("redact removes the base64 of a secret inside a longer value, at every alignment", () => {
    const secret = "sk_live_0123456789";
    for (const prefix of ["u:", "us:", "use:"]) {
      for (const suffix of ["", "!", "xyz"]) {
        const std = btoa(prefix + secret + suffix);
        const url = std.replace(/\+/g, "-").replace(/\//g, "_");
        for (const blob of [std, url]) {
          const out = redact(`Basic ${blob}`, [secret]);
          expect(out).toContain("[redacted]");
          for (const piece of out.slice("Basic ".length).split("[redacted]")) {
            expect(piece.length).toBeLessThanOrEqual(8);
          }
        }
      }
    }
  });

  test("redact removes a doubly JSON-escaped secret", () => {
    const secret = 'ab"cd\\efgh';
    const once = JSON.stringify(secret).slice(1, -1);
    const twice = JSON.stringify(once).slice(1, -1);
    expect(twice).not.toBe(once);
    expect(redact(`{"m":"${twice}"}`, [secret])).toBe('{"m":"[redacted]"}');
  });

  test("encoded forms start at 8 characters", () => {
    expect(redact("YWJjZGVmZ2g", ["abcdefgh"])).toBe("[redacted]");
    expect(redact("YWJjZGVmZw", ["abcdefg"])).toBe("YWJjZGVmZw");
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

  test("cleanError hides signed urls whatever the scheme case, and JSON-escaped ones", () => {
    expect(
      cleanError("GET HTTPS://cdn.example/a?X-Amz-Signature=s3cr3t failed", []),
    ).toBe("GET [url] failed");
    const out = cleanError(
      '{"url":"https:\\/\\/cdn.example\\/a?sig=s3cr3t"}',
      [],
    );
    expect(out).not.toContain("s3cr3t");
    expect(out).toContain("[url]");
  });
});
