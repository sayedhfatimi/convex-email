import { describe, expect, test } from "vitest";
import { readDate } from "./mailDate.js";

const AT = Date.UTC(2027, 0, 1, 10);

describe("readDate", () => {
  test.each([
    "Fri, 1 Jan 2027 10:00:00 +0000",
    "Fri, 1 Jan 2027 10:00:00 +0000 (UTC)",
    "Fri, 1 Jan 2027 10:00:00 +0000 (Coordinated (\\) Universal) Time)",
    "(sent) Fri (day), 01 (c) Jan 2027 10:00:00(c)+0000",
    "  Fri,\r\n\t1  Jan 2027\u00a010:00:00 +0000 ",
    "1 Jan 2027 10:00 +0000",
    "01 January 2027 10:00:00 GMT",
    "Friday, 1 JAN 27 10:00:00 ut",
    "Fri, 1 Jan 2027 10 : 00 : 00 UTC",
    "Fri, 1 Jan 2027 10:00:00 Z",
    "Fri, 1 Jan 2027 10:00:00 -0000",
    "Fri, 1 Jan 2027 10:00:00",
    "Fri, 1 Jan 2027 12:30:00 +0230",
    "Fri, 1 Jan 2027 12:30:00 +02:30",
    "Thu, 31 Dec 2026 23:30:00 -1030",
    "Fri, 1 Jan 2027 05:00:00 EST",
    "Fri, 1 Jan 2027 03:00:00 PDT",
    "Fri, 1 Jan 2027 11:00:00 GMT+0100",
    "Fri Jan 01 2027 11:00:00 GMT+0100 (Central European Standard Time)",
    "Fri Jan  1 10:00:00 UTC 2027",
    "Fri Jan  1 10:00:00 2027",
    "January 1, 2027 10:00 +0000",
    '"2027-01-01T10:00:00.000Z"',
    "2027-01-01T10:00:00Z",
    "2027-01-01T11:00:00+01:00",
  ])("gives the moment that it names: %s", (date) => {
    expect(readDate(date)).toBe(AT);
  });

  test.each([
    "",
    "Monday",
    "x 1",
    "1",
    "1/2/2027",
    "31 Feb 2026 10:00 +0000",
    "0 Jan 2027 10:00 +0000",
    "1 Foo 2027 10:00 +0000",
    "1 J 2027 10:00 +0000",
    "1 Jan 0027 10:00 +0000",
    "1 Jan 127 10:00 +0000",
    "1 Jan 2027 24:00:00 +0000",
    "1 Jan 2027 10:60:00 +0000",
    "1 Jan 2027 10:00:60 +0000",
    "1 Jan 2027 10:00:00 +2400",
    "1 Jan 2027 10:00:00 +0060",
    // Names with more than one meaning, or none.
    "1 Jan 2027 10:00:00 CET",
    "1 Jan 2027 10:00:00 IST",
    "1 Jan 2027 10:00:00 constructor",
    "1 Jan 2027 10:00:00 A",
    "1 Jan 2027 10:00:00 +0000 and more",
    "pay me 1 Jan 2027 10:00:00 +0000",
    "1 Jan 2027 10:00:00 +0000 (open",
    "1 Jan 2027 10:00:00 +0000 (open \\)",
    "1 Jan 2027 10:00:00 +0000 )",
    "2027-02-30T10:00:00Z",
    "2027-01-01",
    "27-01-01T10:00:00Z",
  ])("says nothing of one that can't be read: %s", (date) => {
    expect(readDate(date)).toBeUndefined();
  });

  test("counts a fraction of a second", () => {
    expect(readDate("2027-01-01T10:00:00.57Z")).toBe(AT + 570);
    expect(readDate("2027-01-01T10:00:00.0019Z")).toBe(AT + 1);
  });

  test("a comment that the limits cut is still one", () => {
    const date = "1 Jan 2027 10:00:00 +0000 (and so";
    expect(readDate(date, { isCut: true })).toBe(AT);
  });

  test.each(["(", "()", "(\\", "\\", " ", "1 ", "Jan ", '"', "(a) "])(
    "takes linear time: %j",
    (part) => {
      const date = `1 Jan 2027 10:00 +0000 ${part.repeat(1_000_000)}`;
      const start = performance.now();
      readDate(date);
      readDate(date, { isCut: true });
      expect(performance.now() - start).toBeLessThan(2000);
    },
  );
});
