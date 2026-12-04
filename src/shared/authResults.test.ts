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
  describe("quoted values and comments cannot forge verdicts", () => {
    it("ignores a method inside a quoted property value", () => {
      expect(
        parseAuthenticationResults(
          'mx.example.com; spf=fail smtp.mailfrom="x dmarc=pass"@evil.example; dkim=none; dmarc=fail header.from=evil.example',
        ),
      ).toEqual({ spf: "fail", dkim: "none", dmarc: "fail" });
    });
    it("does not split clauses on a ; inside quotes", () => {
      expect(
        parseAuthenticationResults(
          'mx; spf=fail smtp.mailfrom="a;dmarc=pass"@x; dmarc=fail',
        ),
      ).toEqual({ spf: "fail", dmarc: "fail" });
      expect(
        parseAuthenticationResults(
          'mx; spf=fail smtp.mailfrom="a;dmarc=pass"@x',
        ),
      ).toEqual({ spf: "fail" });
    });
    it("does not treat parentheses in quotes as comments", () => {
      expect(
        parseAuthenticationResults(
          'mx; spf=pass smtp.mailfrom="a(b"@x; dmarc=fail',
        ),
      ).toEqual({ spf: "pass", dmarc: "fail" });
      expect(
        parseAuthenticationResults(
          'mx; spf=pass smtp.mailfrom="a)b"@x; dmarc=fail',
        ),
      ).toEqual({ spf: "pass", dmarc: "fail" });
    });
    it("ignores fake results in comments, nested and escaped", () => {
      expect(
        parseAuthenticationResults("mx; dmarc=fail (dmarc=pass) header.from=x"),
      ).toEqual({ dmarc: "fail" });
      expect(
        parseAuthenticationResults("mx; dmarc=fail (a (b; dmarc=pass) c) h=x"),
      ).toEqual({ dmarc: "fail" });
      expect(
        parseAuthenticationResults("mx; dmarc=fail (a \\) ; dmarc=pass) h=x"),
      ).toEqual({ dmarc: "fail" });
    });
    it("counts a method only at the start of a clause", () => {
      expect(
        parseAuthenticationResults(
          'mx; spf=pass reason="dkim=pass"; dkim=fail',
        ),
      ).toEqual({ spf: "pass", dkim: "fail" });
      expect(
        parseAuthenticationResults("mx; spf=pass x.y=z dmarc=pass"),
      ).toEqual({ spf: "pass" });
    });
    it("accepts version suffix, spacing and upper case", () => {
      expect(parseAuthenticationResults("mx; dkim/1=pass")).toEqual({
        dkim: "pass",
      });
      expect(parseAuthenticationResults("mx; dmarc = pass")).toEqual({
        dmarc: "pass",
      });
      expect(parseAuthenticationResults("mx; DMARC=PASS")).toEqual({
        dmarc: "pass",
      });
    });
    it("a non-breaking space does not separate method and verdict", () => {
      expect(parseAuthenticationResults("mx; spf\u00a0=\u00a0pass")).toEqual(
        {},
      );
      expect(parseAuthenticationResults("mx; spf=pass\u00a0x")).toEqual({});
      expect(parseAuthenticationResults("mx;\u00a0spf=pass")).toEqual({});
    });
    it("a clause cut off by an unterminated quote or comment can fail but never pass", () => {
      const parse = parseAuthenticationResults;
      expect(parse('mx; spf=fail smtp.mailfrom="x; dmarc=pass')).toEqual({
        spf: "fail",
      });
      expect(parse("mx; spf=fail (x; dmarc=pass")).toEqual({ spf: "fail" });
      expect(parse('mx; "dmarc=pass')).toEqual({});
      expect(parse("mx; dkim=pass; spf=fail (x")).toEqual({
        dkim: "pass",
        spf: "fail",
      });
      expect(parse("mx; spf=pass (unterminated")).toEqual({});
      expect(parse('mx; dmarc=pass header.from="a')).toEqual({});
      expect(
        parse("mx; spf=fail smtp.mailfrom=a(b@x; dkim=pass; dmarc=pass"),
      ).toEqual({ spf: "fail" });
    });
    it("parses a CRLF-folded header", () => {
      expect(
        parseAuthenticationResults(
          "mx.example.com;\r\n\tspf=pass smtp.mailfrom=a.example;\r\n dkim=pass\r\n header.d=a.example; dmarc=\r\n pass",
        ),
      ).toEqual({ spf: "pass", dkim: "pass", dmarc: "pass" });
    });
    it("keeps an escaped quote inside a quoted value opaque", () => {
      expect(
        parseAuthenticationResults(
          'mx; spf=fail smtp.mailfrom="a\\"; dmarc=pass"; dkim=pass',
        ),
      ).toEqual({ spf: "fail", dkim: "pass" });
    });
    it("yields nothing for a none clause and ignores the authserv-id clause", () => {
      expect(parseAuthenticationResults("mx.example.com; none")).toEqual({});
      expect(parseAuthenticationResults("dmarc=pass; spf=fail")).toEqual({
        spf: "fail",
      });
    });
    it("parses the real Resend header", () => {
      expect(
        parseAuthenticationResults(
          "receive.forge.rmta.net; spf=pass smtp.mailfrom=sender@example.org; dkim=pass header.d=example.org header.i=@example.org; dmarc=pass header.from=example.org",
        ),
      ).toEqual({ spf: "pass", dkim: "pass", dmarc: "pass" });
    });
  });
});
