/// <reference types="vite/client" />
import { describe, expect, test } from "vitest";

const raw = (glob: Record<string, unknown>) => glob as Record<string, string>;

const docs = raw(
  import.meta.glob(["../../README.md", "../../docs/**/*.md"], {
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
/** Every file a reference page's ts blocks may be copied from (testing.test.ts arrives with the testing example). */
const referenceSources = Object.values(
  raw(
    import.meta.glob(
      [
        "./referenceSignatures.ts",
        "./readmeExamples.ts",
        "./guides/*.ts",
        "./testing.test.ts",
        "../../src/client/index.ts",
        "../../src/shared/types.ts",
        "../../src/test.ts",
        "../../src/component/convex.config.ts",
      ],
      { query: "?raw", import: "default", eager: true },
    ),
  ),
);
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
  newsletter: "newsletter",
  "audit-trail": "auditTrail",
};

const CONDENSED = "<!-- sample: condensed -->";
/** Condensed blocks across README.md and docs/**; update when one is added or removed. */
const CONDENSED_TOTAL = 4;

/** Repo-relative path of a glob key, e.g. docs/guides/support-desk.md. */
const repoPath = (path: string) => path.replace(/^(\.\.\/)+/, "");

/** The source text a docs page's ts blocks are copied from, if it has one. */
function sourceFor(path: string): string | string[] | undefined {
  const rel = repoPath(path);
  if (/^docs\/reference\/[^/]+\.md$/.test(rel)) return referenceSources;
  const guide = rel.match(/^docs\/guides\/([^/]+)\.md$/);
  if (guide) {
    const name = guideMap[guide[1] as string];
    return name === undefined ? undefined : guideSources[`./guides/${name}.ts`];
  }
  return readmeSource;
}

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
  test("every docs ts block is copied verbatim from its source", () => {
    let checked = 0;
    const mismatched: string[] = [];
    for (const [path, text] of Object.entries(docs)) {
      const source = sourceFor(path);
      if (source === undefined) continue; // reported by the "has a source" test
      for (const block of tsBlocks(text)) {
        if (block.prev === CONDENSED) continue;
        checked++;
        const sources = Array.isArray(source) ? source : [source];
        if (!sources.some((s) => s.includes(block.body))) {
          mismatched.push(`${repoPath(path)}:${block.line}`);
        }
      }
    }
    expect(checked).toBeGreaterThanOrEqual(142);
    expect(mismatched).toEqual([]);
  });

  test("every docs file with ts blocks has a source", () => {
    const unmapped = Object.entries(docs)
      .filter(
        ([path, text]) =>
          tsBlocks(text).length > 0 && sourceFor(path) === undefined,
      )
      .map(([path]) => repoPath(path));
    expect(unmapped).toEqual([]);
  });

  test("condensed markers", () => {
    let total = 0;
    const misplaced: string[] = [];
    for (const [path, text] of Object.entries(docs)) {
      const lines = text.split("\n");
      lines.forEach((l, i) => {
        if (l !== CONDENSED) return;
        total++;
        if (lines[i + 1] !== "```ts") {
          misplaced.push(`${repoPath(path)}:${i + 1}`);
        }
      });
    }
    expect(misplaced).toEqual([]);
    expect(total).toBe(CONDENSED_TOTAL);
  });
});
