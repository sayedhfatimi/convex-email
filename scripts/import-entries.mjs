// Imports each built entry of the package by its public name, as an app's own
// tests do in plain Node. Runs at the end of `bun run build`, so CI and the
// release stop at an entry that Node can't load.
import { readFile } from "node:fs/promises";

const { name, exports } = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8"),
);

// The others are JSON, types only, or source for a test runner that reads
// TypeScript (`./test`).
const entries = Object.entries(exports)
  .filter(([, to]) => to.default?.startsWith("./dist/"))
  .map(([entry]) => name + entry.slice(1));
if (entries.length === 0) throw new Error("package.json exports no built file");

const dist = new URL("../dist/", import.meta.url).href;

/**
 * Only Convex's bundler reads `convex.config`, and it takes imports without an
 * ending. Node stops there at a dependency that has some: not ours to mend.
 */
const isOfDependency = (entry, error) =>
  entry.includes("/convex.config") &&
  error.code === "ERR_MODULE_NOT_FOUND" &&
  error.url?.startsWith("file:") &&
  !error.url.startsWith(dist);

for (const entry of entries) {
  let loaded;
  try {
    loaded = await import(entry);
  } catch (error) {
    if (!isOfDependency(entry, error)) throw error;
    console.log(`${entry}: Node stops at a dependency, which Convex bundles`);
    continue;
  }
  if (Object.keys(loaded).length === 0) {
    throw new Error(`${entry} exports nothing`);
  }
  console.log(`Node imports ${entry}`);
}
