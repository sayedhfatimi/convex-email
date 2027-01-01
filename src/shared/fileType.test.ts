import { expect, test } from "vitest";
import { storableType } from "./fileType.js";

test.each([
  "image/png",
  "application/vnd.ms-excel.sheet.macroEnabled.12",
  "x/y+z",
  "text/plain; charset=utf-8",
  'text/plain;charset="utf-8"; format=flowed',
])("%s is a type to store a file with", (type) => {
  expect(storableType(type)).toBe(type);
});

// Convex itself refuses each of the first ones: `mime parse error`.
test.each([
  "pdf",
  "garbage",
  ".",
  "/b",
  "image/png x",
  " image/png",
  "image/png ",
  "a/b/c",
  "a/b(c)",
  "a/b,c/d",
  "a/b;c",
  "a/b ; c=d",
  "a/b; c= d",
  'a/b; c="d',
  'a/b; c="d\\"e"',
  "a/b;;c=d",
  "",
  "a/b\r\nX: y",
  "é/b",
  `image/${"y".repeat(250)}`,
])("%j is none", (type) => {
  expect(storableType(type)).toBe("");
});

test("a very long one is told at once", () => {
  const started = performance.now();
  expect(storableType("a/b; ".repeat(500_000))).toBe("");
  expect(storableType(`a/b;${" ".repeat(200)}`)).toBe("");
  expect(performance.now() - started).toBeLessThan(500);
});
