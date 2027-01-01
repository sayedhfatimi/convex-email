import { getConvexSize } from "convex/values";
import { normalizeAddress } from "../shared/address.js";
import type { Doc } from "./_generated/dataModel.js";
import type { QueryCtx } from "./_generated/server.js";

/**
 * The most messages read for one Message-ID. Anyone can send mail with an id
 * that they know, as often as they like.
 */
const MAX_SAME_ID = 500;

/**
 * How many bytes lookups may still read: a transaction that reads more than 16
 * MiB fails, each time it is tried. Convex reads and counts whole documents,
 * and a received message can have some 230 KB.
 */
export class Room {
  private left: number;
  private readonly whole?: Room;

  constructor(bytes: number, whole?: Room) {
    this.left = bytes;
    this.whole = whole;
  }

  /** A share for one lookup, so that it leaves something to the next. */
  part(bytes: number): Room {
    return new Room(Math.min(bytes, this.left), this);
  }

  /** An equal share for the first of so many lookups; what it leaves is theirs. */
  share(lookups: number): Room {
    return this.part(this.left / lookups);
  }

  get isUsedUp(): boolean {
    return this.left <= 0;
  }

  /** Counts a document that was read. */
  use(document: Doc<"messages"> | Doc<"inbound">): void {
    this.spend(getConvexSize(document));
  }

  private spend(bytes: number): void {
    this.left -= bytes;
    this.whole?.spend(bytes);
  }
}

/** The messages of a query as long as there is room, and no more than 500. */
export async function* within(
  room: Room,
  messages: AsyncIterable<Doc<"messages">>,
): AsyncGenerator<Doc<"messages">> {
  if (room.isUsedUp) return;
  let count = 0;
  for await (const m of messages) {
    count += 1;
    room.use(m);
    yield m;
    if (count >= MAX_SAME_ID || room.isUsedUp) return;
  }
}

/** Stored messages that carry `id` in this tenant, oldest first. */
export const sameId = (
  ctx: Pick<QueryCtx, "db">,
  tenant: string | undefined,
  id: string,
  after = 0,
) =>
  ctx.db
    .query("messages")
    .withIndex("by_tenant_rfcMessageId", (q) =>
      q.eq("tenant", tenant).eq("rfcMessageId", id).gt("_creationTime", after),
    );

/**
 * Whether the sender of a received message is proved. Only DMARC vouches for
 * the `From`: SPF and DKIM also pass for a domain that the sender of a forged
 * mail owns. With malformed headers it may have vouched for another `From`.
 */
export const isProved = (
  m: Pick<Doc<"messages">, "verdicts" | "malformedHeaders">,
): boolean => m.verdicts?.dmarc === "pass" && !m.malformedHeaders;

const older = (a: Doc<"messages">, b: Doc<"messages"> | undefined) =>
  b && b._creationTime < a._creationTime ? b : a;

/**
 * The stored message that a mail citing an id belongs with. `forms` are the ways
 * to write that one id, and a message under any of them counts alike. Several can
 * have the id, because anyone can send a mail with one that they know, before the
 * real sender does or after. In this order:
 *
 * 1. Our own.
 * 2. One proved to be from `people`: whoever wrote the mail that cites it or,
 *    for a mail of ours, whoever it goes to.
 * 3. One proved to be from the sender that the oldest one names.
 * 4. The oldest.
 *
 * Of several, the oldest. A pass says nothing against a message from somebody
 * else, or anyone with a domain could take over a mail whose sender has no
 * DMARC. So after the first message only a sender's own mail changes the
 * answer, and with no verdicts it is always the oldest.
 */
export async function findCited(
  ctx: Pick<QueryCtx, "db">,
  tenant: string | undefined,
  forms: string[],
  people: string[],
  room: Room,
): Promise<Doc<"messages"> | null> {
  let oldest: Doc<"messages"> | undefined;
  for (const id of forms) {
    if (room.isUsedUp) break;
    const first = await sameId(ctx, tenant, id).first();
    if (!first) continue;
    room.use(first);
    // Ours is stored before anyone can know its id.
    if (first.direction === "outbound") return first;
    oldest = older(first, oldest);
  }
  if (!oldest) return null;
  const wanted = new Set(people.map(normalizeAddress));
  const named = normalizeAddress(oldest.from);
  let ofNamed = isProved(oldest) ? oldest : undefined;
  if (ofNamed && wanted.has(named)) return oldest;
  let ofWanted: Doc<"messages"> | undefined;
  for (const [i, id] of forms.entries()) {
    // From the latest, and with room for each form, so that nobody can use it up
    // before a mail comes.
    const later = sameId(ctx, tenant, id, oldest._creationTime).order("desc");
    for await (const m of within(room.share(forms.length - i), later)) {
      if (m.direction === "outbound") return m;
      if (!isProved(m)) continue;
      const from = normalizeAddress(m.from);
      if (wanted.has(from)) ofWanted = older(m, ofWanted);
      if (from === named) ofNamed = older(m, ofNamed);
    }
  }
  return ofWanted ?? ofNamed ?? oldest;
}
