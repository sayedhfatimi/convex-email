import { describe, expect, it } from "vitest";
import {
  byCreation,
  type CreationCursor,
  type CreationRow,
  isAfter,
  mergePages,
  readPage,
} from "./creationOrder.js";

const row = (t: number, id: string): CreationRow => ({
  _creationTime: t,
  _id: id,
});

/**
 * The rows as an index range yields them: by time, but tied rows in an order
 * that is not the id string order (the backend's internal id order), here
 * reversed. `read` counts how many rows were pulled.
 */
function index(rows: CreationRow[], from = Number.NEGATIVE_INFINITY) {
  const ordered = rows
    .filter((r) => r._creationTime >= from)
    .sort(
      (a, b) =>
        a._creationTime - b._creationTime ||
        (a._id < b._id ? 1 : a._id > b._id ? -1 : 0),
    );
  const state = { read: 0 };
  async function* iterate() {
    for (const r of ordered) {
      state.read++;
      yield r;
    }
  }
  return { rows: iterate(), state };
}

const ids = (rows: CreationRow[]) => rows.map((r) => r._id);

describe("byCreation", () => {
  it("orders by time, then by the id string", () => {
    const rows = [row(2, "a"), row(1, "z"), row(2, "c"), row(2, "b")];
    expect(ids(rows.sort(byCreation))).toEqual(["z", "a", "b", "c"]);
  });
});

describe("isAfter", () => {
  const cursor: CreationCursor = { receivedAt: 5, id: "m" };
  it("a later time is after, an earlier one is not", () => {
    expect(isAfter(row(6, "a"), cursor)).toBe(true);
    expect(isAfter(row(4, "z"), cursor)).toBe(false);
  });
  it("at the same time, only a greater id string is after", () => {
    expect(isAfter(row(5, "n"), cursor)).toBe(true);
    expect(isAfter(row(5, "m"), cursor)).toBe(false);
    expect(isAfter(row(5, "l"), cursor)).toBe(false);
  });
});

describe("readPage", () => {
  it("without a cursor keeps the first rows, then finishes their tie group", async () => {
    const all = [
      row(1, "a"),
      row(2, "b"),
      row(2, "c"),
      row(2, "d"),
      row(3, "e"),
    ];
    const { rows, state } = index(all);
    const page = await readPage(rows, 2);
    // The index yields 2:d before 2:b and 2:c; the whole group is read.
    expect(ids(page).sort()).toEqual(["a", "b", "c", "d"]);
    // It stopped at the first row past the group, not at the end.
    expect(state.read).toBe(5);
  });

  it("stops at limit when the next row does not tie", async () => {
    const all = [row(1, "a"), row(2, "b"), row(3, "c"), row(4, "d")];
    const { rows, state } = index(all);
    expect(ids(await readPage(rows, 2))).toEqual(["a", "b"]);
    expect(state.read).toBe(3);
  });

  it("a cursor inside a tie group skips the rows at or before it, in any index order", async () => {
    const all = [
      row(1, "a"),
      row(2, "b"),
      row(2, "c"),
      row(2, "d"),
      row(3, "e"),
    ];
    const { rows } = index(all, 2);
    const page = await readPage(rows, 10, { receivedAt: 2, id: "c" });
    expect(ids(page)).toEqual(["d", "e"]);
  });

  it("a cursor inside a tie group that crosses the limit still reads the group whole", async () => {
    const all = [
      row(2, "b"),
      row(2, "c"),
      row(2, "d"),
      row(2, "e"),
      row(3, "f"),
    ];
    const { rows } = index(all, 2);
    // The index yields e, d, c, b: e fills the limit, d and c tie with it, and
    // b is skipped by the cursor.
    const page = await readPage(rows, 1, { receivedAt: 2, id: "b" });
    expect(ids(page).sort()).toEqual(["c", "d", "e"]);
  });

  it("a cursor at the newest row gives nothing", async () => {
    const all = [row(1, "a"), row(2, "b")];
    const { rows } = index(all, 2);
    expect(await readPage(rows, 5, { receivedAt: 2, id: "b" })).toEqual([]);
  });
});

describe("mergePages", () => {
  it("merges in creation order and slices to limit", () => {
    const merged = mergePages(
      [
        [row(1, "a"), row(3, "c")],
        [row(2, "b"), row(3, "a")],
      ],
      3,
    );
    expect(ids(merged)).toEqual(["a", "b", "a"]);
    expect(merged.map((r) => r._creationTime)).toEqual([1, 2, 3]);
  });
});

describe("a walk over two states", () => {
  /** listUnhandled's read, over synthetic rows: per state, then merged. */
  async function page(
    states: CreationRow[][],
    limit: number,
    after?: CreationCursor,
  ): Promise<CreationRow[]> {
    const lists: CreationRow[][] = [];
    for (const rows of states) {
      lists.push(
        await readPage(index(rows, after?.receivedAt).rows, limit, after),
      );
    }
    return mergePages(lists, limit);
  }

  // Concurrent mutations can share a time; ties sit in both states and cross
  // every page boundary for small limits.
  const unhandled = [
    row(1, "k"),
    row(2, "b"),
    row(2, "x"),
    row(2, "m"),
    row(4, "q"),
    row(5, "c"),
    row(5, "a"),
  ];
  const failed = [
    row(1, "d"),
    row(2, "n"),
    row(2, "a"),
    row(3, "z"),
    row(5, "b"),
    row(6, "e"),
  ];
  const expected = [...unhandled, ...failed].sort(byCreation);

  for (const limit of [1, 2, 3, 4, 100]) {
    it(`with limit ${limit} visits every row once, in order`, async () => {
      const seen: CreationRow[] = [];
      let after: CreationCursor | undefined;
      for (let guard = 0; guard < 100; guard++) {
        const got = await page([unhandled, failed], limit, after);
        expect(got.length).toBeLessThanOrEqual(limit);
        seen.push(...got);
        if (got.length < limit) break;
        const last = got[got.length - 1] as CreationRow;
        after = { receivedAt: last._creationTime, id: last._id };
      }
      expect(seen).toEqual(expected);
    });
  }
});
