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

/**
 * Names that still lack a reference heading. Each reference task removes its
 * names; the last one deletes this set.
 */
const PENDING = new Set<string>([
  "AttachmentId",
  "ComponentApi",
  "CredentialPurpose",
  "Email",
  "EmailOptions",
  "EventForApp",
  "EventType",
  "FetchRate",
  "ForwardInput",
  "InboundForApp",
  "InboundId",
  "InboundView",
  "MessageId",
  "MessageStatus",
  "MessageView",
  "ProviderName",
  "ResendCredentials",
  "SendInput",
  "SesCredentials",
  "Stream",
  "UnsubscribeCredentials",
  "UnsubscribeForApp",
  "Verdicts",
  "attachmentUploadUrl",
  "attachmentUrl",
  "cleanup",
  "component",
  "convex.config",
  "credentials",
  "default",
  "forward",
  "get",
  "handleWebhook",
  "inboundBody",
  "inboundFetchRate",
  "keepRawMime",
  "listUnhandled",
  "messageIdDomain",
  "onEvent",
  "onInbound",
  "onUnsubscribe",
  "options",
  "providers",
  "purgeInbound",
  "receiveRaw",
  "register",
  "registerUpload",
  "resend",
  "retryInbound",
  "retrySend",
  "send",
  "sendVia",
  "status",
  "storeAttachment",
  "suppressions",
  "suppressions.add",
  "suppressions.list",
  "suppressions.remove",
  "tenant",
  "testAllowlist",
  "testMode",
  "trustedAuthServIds",
  "unsubscribe",
  "unsubscribeHandler",
  "unsubscribes",
  "unsubscribes.list",
  "unsubscribes.set",
  "vCredentialPurpose",
  "vEventForApp",
  "vInboundForApp",
  "vProviderName",
  "vUnsubscribeForApp",
  "webhookHandler",
]);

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
    const missing = publicNames().filter(
      (name) => !have.has(name) && !PENDING.has(name),
    );
    expect(missing).toEqual([]);
  });

  test("every reference heading names something public", () => {
    const known = new Set(publicNames());
    expect(headings().filter((name) => !known.has(name))).toEqual([]);
  });

  test("PENDING lists only undocumented names", () => {
    const have = new Set(headings());
    expect([...PENDING].filter((name) => have.has(name))).toEqual([]);
  });
});
