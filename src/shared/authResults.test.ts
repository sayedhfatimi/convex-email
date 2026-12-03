import { describe, expect, it } from "vitest";
import { parseAuthenticationResults } from "./authResults.js";

describe("parseAuthenticationResults", () => {
  it("extracts spf, dkim, dmarc", () => {
    expect(
      parseAuthenticationResults(
        "mx.example; spf=pass smtp.mailfrom=a.io; dkim=fail header.d=a.io; dmarc=pass",
      ),
    ).toEqual({ spf: "pass", dkim: "fail", dmarc: "pass" });
  });
  it("returns {} for undefined", () => {
    expect(parseAuthenticationResults(undefined)).toEqual({});
  });
  it("ignores unknown verdicts and is case-insensitive", () => {
    expect(
      parseAuthenticationResults("x; SPF=SoftFail; dkim=bogus; dmarc=none"),
    ).toEqual({ spf: "softfail", dmarc: "none" });
  });
  it("ignores parenthesised comments", () => {
    expect(
      parseAuthenticationResults("mx; dkim=fail (note dmarc=pass)"),
    ).toEqual({ dkim: "fail" });
  });
  it("takes the first verdict per method", () => {
    expect(
      parseAuthenticationResults(
        "x; dkim=pass header.d=a.io; dkim=fail header.d=b.io",
      ),
    ).toEqual({ dkim: "pass" });
  });
});
