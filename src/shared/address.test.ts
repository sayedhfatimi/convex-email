import { describe, expect, it } from "vitest";
import { domainOf, normalizeAddress, parseAddressList } from "./address.js";

describe("normalizeAddress", () => {
  it("strips display name, brackets and case", () => {
    expect(normalizeAddress('" Foo Bar" <Foo@Example.COM> ')).toBe(
      "foo@example.com",
    );
  });
  it("keeps plus tags", () => {
    expect(normalizeAddress("a+tag@x.io")).toBe("a+tag@x.io");
  });
  it("handles bare angle brackets and surrounding space", () => {
    expect(normalizeAddress("  <A@X.io> ")).toBe("a@x.io");
  });
});

describe("parseAddressList", () => {
  it("parses a comma list with names", () => {
    expect(parseAddressList("Jo <Jo@x.io>, a@y.io")).toEqual([
      { address: "jo@x.io", name: "Jo" },
      { address: "a@y.io" },
    ]);
  });
  it("keeps quoted commas inside the display name", () => {
    expect(parseAddressList('"Smith, Jo" <jo@x.io>, a@y.io')).toEqual([
      { address: "jo@x.io", name: "Smith, Jo" },
      { address: "a@y.io" },
    ]);
  });
  it("accepts an array and skips empties", () => {
    expect(parseAddressList(["a@x.io", " ", "B <b@x.io>"])).toEqual([
      { address: "a@x.io" },
      { address: "b@x.io", name: "B" },
    ]);
  });
});

describe("domainOf", () => {
  it("returns empty string when there is no @", () => {
    expect(domainOf("nobody")).toBe("");
  });
  it("returns the lower-cased domain", () => {
    expect(domainOf("Jo <jo@Example.COM>")).toBe("example.com");
  });
});
