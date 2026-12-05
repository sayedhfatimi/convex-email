/// <reference types="vite/client" />
import { describe, expect, test } from "vitest";
import {
  EMAIL_MEMBERS,
  OPTIONS,
  SUPPRESSIONS_MEMBERS,
  UNSUBSCRIBES_MEMBERS,
} from "./referenceNames";

const raw = (glob: Record<string, unknown>) => glob as Record<string, string>;
const load = (glob: Record<string, unknown>) => Object.values(raw(glob));

const sources = raw(
  import.meta.glob(
    [
      "../../src/client/index.ts",
      "../../src/test.ts",
      "../../src/component/_generated/component.ts",
      "../../src/component/convex.config.ts",
    ],
    { query: "?raw", import: "default", eager: true },
  ),
);
const sourceOf = (repoPath: string) => {
  const text = sources[`../../${repoPath}`];
  if (text === undefined) throw new Error(`${repoPath} was not loaded`);
  return text;
};
const packageJson = JSON.parse(
  load(
    import.meta.glob("../../package.json", {
      query: "?raw",
      import: "default",
      eager: true,
    }),
  )[0] as string,
) as { exports: Record<string, unknown> };
const referencePages = raw(
  import.meta.glob("../../docs/reference/*.md", {
    query: "?raw",
    import: "default",
    eager: true,
  }),
);

/** package.json `exports` subpath -> the source file that defines its exports. */
const ENTRY_SOURCES: Record<string, string> = {
  ".": "src/client/index.ts",
  "./test": "src/test.ts",
  "./_generated/component.js": "src/component/_generated/component.ts",
  "./convex.config": "src/component/convex.config.ts",
  "./convex.config.js": "src/component/convex.config.ts",
};

/** What a default export is called in the reference. */
const DEFAULT_HEADINGS: Record<string, string> = {
  "./convex.config": "convex.config",
  "./convex.config.js": "convex.config",
  "./test": "default",
};

/** Names in one `{ a, type B, c as d }` list, taking the exported name. */
function listNames(list: string): string[] {
  return list
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "")
    .map((item) => {
      const exported = item.split(/\s+as\s+/).pop() as string;
      return exported.replace(/^type\s+/, "").trim();
    });
}

/** The names a module exports; throws on a form it does not understand. */
function exportNames(source: string): string[] {
  const names: string[] = [];
  for (const m of source.matchAll(/^export\b.*$/gm)) {
    const line = m[0];
    const at = m.index as number;
    if (/^export (?:type )?\{/.test(line)) {
      const end = source.indexOf("}", at);
      const open = source.indexOf("{", at);
      names.push(...listNames(source.slice(open + 1, end)));
    } else if (/^export default\b/.test(line)) {
      names.push("default");
    } else {
      const decl = line.match(
        /^export (?:declare )?(?:abstract )?(?:async )?(?:type|interface|class|function\*?|const|let|var|enum)\s+([A-Za-z_$][\w$]*)/,
      );
      if (decl === null) throw new Error(`unsupported export form: ${line}`);
      names.push(decl[1] as string);
    }
  }
  return names;
}

/** Every name the reference must document. */
function publicNames(): string[] {
  const names = new Set<string>();
  for (const [entry, path] of Object.entries(ENTRY_SOURCES)) {
    for (const name of exportNames(sourceOf(path))) {
      const heading = name === "default" ? DEFAULT_HEADINGS[entry] : name;
      if (heading === undefined) {
        throw new Error(
          `${entry} has a default export with no DEFAULT_HEADINGS`,
        );
      }
      names.add(heading);
    }
  }
  for (const m of EMAIL_MEMBERS) names.add(m);
  for (const m of SUPPRESSIONS_MEMBERS) names.add(`suppressions.${m}`);
  for (const m of UNSUBSCRIBES_MEMBERS) names.add(`unsubscribes.${m}`);
  for (const o of OPTIONS) names.add(o);
  return [...names].sort();
}

/** Every backticked `##` or `###` heading across docs/reference/*.md. */
function headings(): string[] {
  const found = new Set<string>();
  for (const text of Object.values(referencePages)) {
    for (const m of text.matchAll(/^#{2,3} `([^`]+)`$/gm)) {
      found.add(m[1] as string);
    }
  }
  return [...found].sort();
}

describe("API reference coverage", () => {
  test("every package.json export subpath is mapped", () => {
    const subpaths = Object.keys(packageJson.exports).filter(
      (key) => key !== "./package.json",
    );
    expect(subpaths.filter((key) => !(key in ENTRY_SOURCES))).toEqual([]);
  });

  test("every public name has a reference heading", () => {
    const have = new Set(headings());
    const missing = publicNames().filter((name) => !have.has(name));
    expect(missing).toEqual([]);
  });

  test("every reference heading names something public", () => {
    const known = new Set(publicNames());
    expect(headings().filter((name) => !known.has(name))).toEqual([]);
  });

  test("every quoted error occurs verbatim in the code of src, outside comments", () => {
    const code = Object.values(
      raw(
        import.meta.glob(["../../src/**/*.ts", "!../../src/**/*.test.ts"], {
          query: "?raw",
          import: "default",
          eager: true,
        }),
      ),
    ).join("\n");
    // Comments are stripped first, so a comment that merely mentions a
    // message cannot satisfy its quote.
    const uncommented = code
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    const quotes: string[] = [];
    const unquoted: string[] = [];
    for (const [page, text] of Object.entries(referencePages)) {
      const lines = text.split("\n");
      lines.forEach((line, i) => {
        if (!line.startsWith("**Errors:**")) return;
        for (const next of lines.slice(i + 1)) {
          if (next.startsWith("- ")) {
            const quote = next.match(/^- `([^`]+)`/);
            if (quote === null) unquoted.push(`${page}: ${next.slice(0, 60)}`);
            else quotes.push(quote[1] as string);
          } else if (next.trim() !== "" && !next.startsWith("  ")) {
            break;
          }
        }
      });
    }
    expect(quotes.length).toBeGreaterThan(0);
    expect(unquoted).toEqual([]);
    expect(quotes.filter((quote) => !uncommented.includes(quote))).toEqual([]);
  });
});

const linkingDocs = raw(
  import.meta.glob(["../../README.md", "../../docs/**/*.md"], {
    query: "?raw",
    import: "default",
    eager: true,
  }),
);

/** GitHub's heading slug: lower-case, anything but letters, digits, `-` and `_` dropped, spaces to `-`. */
function slug(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^a-z0-9_\- ]/g, "")
    .replace(/ /g, "-");
}

/** Resolve `target` against the directory of `from` (both `../../`-rooted glob keys). */
function resolveLink(from: string, target: string): string {
  const parts = from.split("/").slice(0, -1);
  for (const part of target.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== ".") parts.push(part);
  }
  return parts.join("/");
}

/** Every heading's slug in a page, outside code fences; a repeated heading gets `-1`, `-2` ... as on GitHub. */
function headingSlugs(markdown: string): Set<string> {
  const slugs = new Set<string>();
  const seen = new Map<string, number>();
  const prose = markdown.replace(/^```[\s\S]*?^```$/gm, "");
  for (const m of prose.matchAll(/^#{1,6} +(.+?) *#*$/gm)) {
    const base = slug(m[1] as string);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    slugs.add(n === 0 ? base : `${base}-${n}`);
  }
  return slugs;
}

describe("links into the API reference", () => {
  const slugsByPage = new Map<string, Set<string>>();
  for (const [path, text] of Object.entries(linkingDocs)) {
    slugsByPage.set(path, headingSlugs(text));
  }

  test("every reference link names an existing page and heading", () => {
    let checked = 0;
    const broken: string[] = [];
    for (const [path, text] of Object.entries(linkingDocs)) {
      for (const m of text.matchAll(
        /\]\(((?:\.\.?\/)*(?:[\w-]+\/)*reference\/[\w-]+\.md)#([^)\s]*)\)/g,
      )) {
        checked++;
        const page = resolveLink(path, m[1] as string);
        const slugs = slugsByPage.get(page);
        if (slugs === undefined) {
          broken.push(`${path}: no page ${m[1]}`);
        } else if (!slugs.has(m[2] as string)) {
          broken.push(`${path}: no heading for #${m[2]} in ${m[1]}`);
        }
      }
    }
    expect(checked).toBeGreaterThan(0);
    expect(broken).toEqual([]);
  });

  test("every anchored link inside the reference names an existing heading", () => {
    let checked = 0;
    const broken: string[] = [];
    for (const [path, text] of Object.entries(referencePages)) {
      // Links in code fences and inline code are not links.
      const prose = text
        .replace(/^```[\s\S]*?^```$/gm, "")
        .replace(/`[^`\n]*`/g, "``");
      for (const m of prose.matchAll(/\]\(([^)#\s]*)#([^)\s]*)\)/g)) {
        const target = m[1] as string;
        if (/^[a-z]+:/.test(target)) continue;
        checked++;
        const page = target === "" ? path : resolveLink(path, target);
        const slugs = slugsByPage.get(page);
        if (slugs === undefined) {
          broken.push(`${path}: no page ${target}`);
        } else if (!slugs.has(m[2] as string)) {
          broken.push(`${path}: no heading for #${m[2]} in ${target || path}`);
        }
      }
    }
    expect(checked).toBeGreaterThan(300);
    expect(broken).toEqual([]);
  });
});
