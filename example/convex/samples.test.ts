/// <reference types="vite/client" />
import { describe, expect, test } from "vitest";

const raw = (glob: Record<string, unknown>) => glob as Record<string, string>;

const readme = raw(
  import.meta.glob("../../README.md", {
    query: "?raw",
    import: "default",
    eager: true,
  }),
);
const guideDocs = raw(
  import.meta.glob("../../docs/guides/*.md", {
    query: "?raw",
    import: "default",
    eager: true,
  }),
);
const readmeSource = Object.values(
  raw(
    import.meta.glob("./readmeExamples.ts", {
      query: "?raw",
      import: "default",
      eager: true,
    }),
  ),
)[0] as string;
const guideSources = raw(
  import.meta.glob("./guides/*.ts", {
    query: "?raw",
    import: "default",
    eager: true,
  }),
);

/** Guide doc name -> source file name under example/convex/guides. */
const guideMap: Record<string, string> = {
  "support-desk": "supportDesk",
  "reply-by-email": "replyByEmail",
  "team-inbox": "teamInbox",
  "forward-to-a-person": "forwardToPerson",
};

const CONDENSED = "<!-- sample: condensed -->";

/** Every ```ts block: its body, its opening fence line (1-based), and the line above it. */
function tsBlocks(markdown: string) {
  const blocks: { body: string; line: number; prev: string }[] = [];
  for (const m of markdown.matchAll(/^```ts\n([\s\S]*?)^```$/gm)) {
    const before = markdown.slice(0, m.index);
    const lines = before.split("\n");
    blocks.push({
      body: m[1] as string,
      line: lines.length,
      prev: lines[lines.length - 2] ?? "",
    });
  }
  return blocks;
}

describe("documentation samples", () => {
  test("every README ts block is copied verbatim from readmeExamples.ts", () => {
    const text = Object.values(readme)[0] as string;
    let markers = 0;
    let checked = 0;
    const mismatched: string[] = [];
    for (const block of tsBlocks(text)) {
      if (block.prev === CONDENSED) {
        markers++;
        continue;
      }
      checked++;
      if (!readmeSource.includes(block.body)) {
        mismatched.push(`README.md:${block.line}`);
      }
    }
    expect(markers).toBe(3);
    expect(text.split("\n").filter((l) => l === CONDENSED).length).toBe(3);
    expect(checked).toBeGreaterThanOrEqual(24);
    expect(mismatched).toEqual([]);
  });

  test("every guide ts block is copied verbatim from its .ts", () => {
    let guides = 0;
    let checked = 0;
    const mismatched: string[] = [];
    for (const [path, text] of Object.entries(guideDocs)) {
      const file = path.split("/").pop() as string;
      const name = file.replace(/\.md$/, "");
      const blocks = tsBlocks(text);
      if (blocks.length === 0) continue;
      const source = guideMap[name];
      const code =
        source === undefined
          ? undefined
          : guideSources[`./guides/${source}.ts`];
      if (code === undefined) {
        mismatched.push(`docs/guides/${file}: no source mapped`);
        continue;
      }
      guides++;
      for (const block of blocks) {
        checked++;
        if (!code.includes(block.body)) {
          mismatched.push(`docs/guides/${file}:${block.line}`);
        }
      }
    }
    expect(guides).toBeGreaterThanOrEqual(4);
    expect(checked).toBeGreaterThanOrEqual(23);
    expect(mismatched).toEqual([]);
  });
});
