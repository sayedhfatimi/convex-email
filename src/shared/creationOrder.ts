/**
 * Creation order for paging rows with a `{ receivedAt, id }` cursor.
 *
 * Rows written by concurrent mutations can share a `_creationTime`, and an
 * index yields tied rows in the backend's internal id order, which need not be
 * the id string order. So ties are ordered and compared here, by the id
 * string, and a read never cuts a tie group by the index's own order.
 */

/** The fields of a document that fix its creation order. */
export type CreationRow = { _creationTime: number; _id: string };

/** The `receivedAt` and `id` of the last row of the previous page. */
export type CreationCursor = { receivedAt: number; id: string };

/** Sorts by `_creationTime`, then by the `_id` string. */
export function byCreation(a: CreationRow, b: CreationRow): number {
  if (a._creationTime !== b._creationTime) {
    return a._creationTime - b._creationTime;
  }
  return a._id < b._id ? -1 : a._id > b._id ? 1 : 0;
}

/** Whether `row` comes strictly after the cursor in creation order. */
export function isAfter(row: CreationRow, after: CreationCursor): boolean {
  return (
    row._creationTime > after.receivedAt ||
    (row._creationTime === after.receivedAt && row._id > after.id)
  );
}

/**
 * Reads `rows` (an index range in `_creationTime` order) one at a time,
 * skipping those not after the cursor, until `limit` are kept; then keeps
 * reading while rows tie with the last kept row's time, so the caller can sort
 * the whole tie group by id before slicing. Never take-then-filter: a short
 * page would read as the end.
 */
export async function readPage<T extends CreationRow>(
  rows: AsyncIterable<T>,
  limit: number,
  after?: CreationCursor,
): Promise<T[]> {
  const kept: T[] = [];
  for await (const row of rows) {
    if (after && !isAfter(row, after)) continue;
    const last = kept[kept.length - 1];
    if (
      kept.length >= limit &&
      last &&
      row._creationTime !== last._creationTime
    ) {
      break;
    }
    kept.push(row);
  }
  return kept;
}

/** Merges per-state reads in creation order, at most `limit` rows. */
export function mergePages<T extends CreationRow>(
  lists: T[][],
  limit: number,
): T[] {
  return lists.flat().sort(byCreation).slice(0, limit);
}
