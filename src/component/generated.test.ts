/// <reference types="vite/client" />
import { describe, expect, test } from "vitest";

const sources = import.meta.glob(
  ["./*.ts", "!./*.test.ts", "!./schema.ts", "!./convex.config.ts"],
  { query: "?raw", import: "default", eager: true },
) as Record<string, string>;
const generated = Object.values(
  import.meta.glob("./_generated/component.ts", {
    query: "?raw",
    import: "default",
    eager: true,
  }) as Record<string, string>,
)[0] as string;

const KINDS = ["query", "mutation", "action"] as const;

describe("generated component API", () => {
  test("every public function is in _generated/component.ts (run bun run build:codegen)", () => {
    const missing: string[] = [];
    let count = 0;
    for (const [path, source] of Object.entries(sources)) {
      const module = path.replace(/^\.\//, "").replace(/\.ts$/, "");
      for (const m of source.matchAll(
        /^export const (\w+) = (query|mutation|action)\(/gm,
      )) {
        count++;
        const [, name, kind] = m;
        const start = generated.indexOf(`\n    ${module}: {`);
        const end = start === -1 ? -1 : generated.indexOf("\n    };", start);
        const block = start === -1 ? "" : generated.slice(start, end);
        if (
          !new RegExp(`\\b${name}: FunctionReference<\\s*"${kind}"`).test(block)
        ) {
          missing.push(`${module}.${name} (${kind})`);
        }
      }
    }
    expect(count).toBeGreaterThan(10);
    expect(KINDS.length).toBe(3);
    expect(missing).toEqual([]);
  });
});
