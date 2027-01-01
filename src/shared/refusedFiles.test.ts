import { describe, expect, it } from "vitest";
import { isRefusedFile } from "./refusedFiles.js";

describe("isRefusedFile", () => {
  it("goes by the last extension, as `forward` does", () => {
    for (const provider of ["resend", "ses"] as const) {
      for (const name of [
        "run.exe",
        "a.pdf.JS",
        "run.exe. ",
        "run.bat\u200b",
      ]) {
        expect(isRefusedFile(name, provider)).toBe(true);
      }
      for (const name of ["a.pdf", "run.exe.pdf", "exe", ""]) {
        expect(isRefusedFile(name, provider)).toBe(false);
      }
    }
  });

  it("knows what only one of them refuses", () => {
    expect(isRefusedFile("a.ade", "ses")).toBe(true);
    expect(isRefusedFile("a.ade", "resend")).toBe(false);
  });
});
