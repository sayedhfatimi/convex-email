import {
  NonRetryableError,
  vOnCompleteArgs,
  vWorkId,
  type WorkId,
  Workpool,
} from "@convex-dev/workpool";
import type { FunctionReference } from "convex/server";
import { ConvexError, getConvexSize, type Infer, v } from "convex/values";
import { getAdapter } from "../adapters/index.js";
import { normalizeAddress } from "../shared/address.js";
import { parseAuthenticationResults } from "../shared/authResults.js";
import { mergePages, readPage } from "../shared/creationOrder.js";
import { htmlToText, showsText } from "../shared/htmlToText.js";
import {
  type Keep,
  MAX_BODIES,
  MAX_WHOLE_MAIL,
  parseMail,
} from "../shared/largeMime.js";
import { readDate } from "../shared/mailDate.js";
import {
  idsForApp,
  MAX_HEADER_VALUE,
  MAX_ID,
  mayBeCut,
  nearestFirst,
  plainId,
  readIds,
  withoutSpace,
} from "../shared/mailIds.js";
import { sanitizeInboundHtml } from "../shared/sanitize.js";
import {
  bracketed,
  decodedHeader,
  idsInHeader,
  messageIds,
  ownMessageId,
} from "../shared/threading.js";
import type {
  Addr,
  InboundFailedForApp,
  InboundForApp,
  ParsedInbound,
  ProviderName,
  Verdicts,
} from "../shared/types.js";
import {
  vAddr,
  vDisposition,
  vInboundForApp,
  vInboundNotification,
  vRuntimeConfig,
  vVerdicts,
} from "../shared/validators.js";
import { components, internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import {
  type ActionCtx,
  action,
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
  query,
} from "./_generated/server.js";
import { findCited, isProved, Room, sameId, within } from "./byMessageId.js";
import { getConfig } from "./config.js";
import { cleanError, fetchCredentials, secretStrings } from "./credentials.js";
import { dropHeld, NotStored, RunFiles } from "./held.js";
import { fetchRate, reserve } from "./rateLimit.js";
import { errorText, isForNow, runOrSchedule } from "./runOrSchedule.js";
import { vInboundProvider, vInboundState, vRerun } from "./schema.js";

/** Its own lane: a slow or failing app handler never delays a send. */
const callbacks = new Workpool(components.callbacks, { maxParallelism: 5 });

/** Text and HTML together over this go by reference, not inline. */
const BODY_INLINE_LIMIT = 256 * 1024;
/** Text derived from HTML is cut to this many UTF-8 bytes (and `truncated` set). */
const MAX_DERIVED_TEXT = 1024 * 1024;
/** Never parse more HTML than this for derived text (UTF-16 units, then bytes). */
const MAX_DERIVED_HTML = 2 * 1024 * 1024;
/** And to this many when the HTML took more memory or time than there is. */
const MAX_DERIVED_HTML_LATER = 256 * 1024;
/** Nor may pathological headers push the message row past 1 MiB. */
const MAX_HEADERS = 200;
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_SUBJECT = 2000;
const MAX_ADDRS = 500;
const MAX_ADDRESS = 320;
const MAX_NAME = 256;
/** Addresses are stored twice (bare columns and `addrs`), so half of 128 KiB. */
const MAX_ADDR_BYTES = 64 * 1024;
const MAX_ATTACHMENTS = 100;
const MAX_FILENAME = 255;
/**
 * What the lookups by Message-ID read for one mail, all together and each. What
 * they haven't found by then counts as not there, and the mail is taken all the
 * same. The look for a parent comes last and gets what is left, 1 MiB at least.
 * `findOwn` isn't counted: it reads one message at most.
 */
const LOOKUP_BYTES = 13 * 1024 * 1024;
const MAX_TENANT_BYTES = 2 * 1024 * 1024;
const MAX_THREAD_BYTES = 2 * 1024 * 1024;
/**
 * For earlier copies of a mail: one is stored for each address a server
 * delivers to by itself. The latest are read, so that nobody can use the limit
 * up before a mail comes. Past it a duplicate is stored once more, never lost.
 */
const MAX_COPIES_BYTES = 8 * 1024 * 1024;
/**
 * What `onInbound` is told of them. The bytes are few because they come out of
 * the app's own transaction. So does one level of nested calls, because only a
 * mutation around the hook (`callHandler`) can read them in its transaction:
 * Convex lets the hook nest six deep, and seven when the queue calls it itself.
 */
const MAX_NAMED_COPIES = 50;
const MAX_NAMED_COPIES_BYTES = 4 * 1024 * 1024;
/** Our own messages read for one Message-ID (more than one only by mistake). */
const MAX_OWN = 50;
/**
 * What `citedSent` may hold, in bytes: the queue keeps all that `onInbound` gets
 * in one document, which can have 1 MiB, and tags alone can have 16 KB.
 */
const MAX_CITED_SENT_BYTES = 64 * 1024;
/** What is kept of a mail that is too large to be read as a whole. */
const LIMITS = {
  maxWhole: MAX_WHOLE_MAIL,
  maxBodies: MAX_BODIES,
  maxFile: 42 * 1024 * 1024,
};
/** And after a run that took more memory or time than there is. */
const LATER_LIMITS = {
  maxWhole: 1024 * 1024,
  maxBodies: 1024 * 1024,
  maxFile: 10_000_000,
};
/** Waits before the scheduled fetch re-attempts: 30 s, 2 min, 10 min. */
const FETCH_RETRY_MS = [30_000, 120_000, 600_000];
/**
 * From this age on, each mail that still waits for a run, to be taken in
 * (`received`) or for the app's handler (`fetched`), is looked at every hour
 * (`lookForLost`). All but a few are long done by then.
 */
const LOOK_AFTER_MS = 60 * 60 * 1000;
/**
 * One whose run isn't known, because an earlier version queued it, may still be
 * waiting for it: it is taken for lost only when it is this old.
 */
const LOOK_AFTER_MS_UNKNOWN = 24 * LOOK_AFTER_MS;
/**
 * A run that is over while its mail still waits for it gets a second look this
 * much later: what records how it ended may itself be scheduled, and still due.
 */
const CONFIRM_AFTER_MS = 5 * 60 * 1000;
/** Rows, and their bytes, that one query of the look reads. */
const LOOK = { rows: 100, bytes: 4 * 1024 * 1024 };
const REUSED_NOTE = "Message-ID reused by a different message";
const MAX_NOTE = 500;
const MAX_FAILURE = 1000;
/** Of the ids a mail cites, the nearest that are looked up, and the first too. */
const MAX_THREAD_CANDIDATES = 21;

const encoder = new TextEncoder();

const bytes = (s: string | undefined) =>
  s === undefined ? 0 : encoder.encode(s).byteLength;

const truncate = (s: string, max: number) =>
  s.length > max ? `${s.slice(0, max - 1)}…` : s;

/** Runs of white space as one space: a server may fold a header anywhere in one. */
const unfolded = (s: string) => s.replace(/[ \t\r\n]+/g, " ").trim();

/**
 * What Convex says of a run that it ended because it took more memory or time
 * than a function has.
 */
const TOOK_TOO_MUCH =
  /out of memory|maximum memory|memory limit|timed out|maximum total syscall duration/i;
/** And of one where it doesn't say why: that may have been the same. */
const SAYS_NOTHING =
  /^$|\b(?:server|internal|transient) error\b|couldn't be completed|scheduled job not found/i;
/** Of a run that nobody said anything of. `SAYS_NOTHING` takes it for that. */
const LOST =
  "processing couldn't be completed: how the last run ended was never recorded";

/**
 * The note of a mail whose call of the app's handler was lost. `handlerDone`
 * knows such a mail by it.
 */
const HANDLER_LOST =
  "how the onInbound call ended was never recorded: it may have done its work";

type Rerun = Infer<typeof vRerun>;

/**
 * Cut to at most `max` UTF-8 bytes (Convex limits documents in bytes, and a
 * CJK character is three), never in the middle of a character or surrogate pair.
 */
function cutBytes(s: string, max: number): string {
  if (bytes(s) <= max) return s;
  let used = 0;
  let end = 0;
  for (const ch of s) {
    const n = bytes(ch);
    if (used + n > max) break;
    used += n;
    end += ch.length;
  }
  return s.slice(0, end);
}

const idsOf = (p: ParsedInbound) =>
  readIds({ ...p, people: [p.from, ...p.to, ...p.cc, ...p.replyTo] });

/** Sender-controlled input cut to what a message row can always hold. */
function bound(parsed: ParsedInbound) {
  let truncated = false;
  const cut = (s: string, max: number) => {
    const out = cutBytes(s, max);
    if (out.length !== s.length) truncated = true;
    return out;
  };
  // One budget for every address list together (from, to, cc, replyTo).
  let addrBudget = MAX_ADDR_BYTES;
  const list = (xs: Addr[]) => {
    if (xs.length > MAX_ADDRS) truncated = true;
    const out: Addr[] = [];
    for (const a of xs.slice(0, MAX_ADDRS)) {
      const address = cut(a.address, MAX_ADDRESS);
      const name = a.name === undefined ? undefined : cut(a.name, MAX_NAME);
      const size = bytes(address) + bytes(name);
      if (size > addrBudget) {
        truncated = true;
        break;
      }
      addrBudget -= size;
      out.push(name === undefined ? { address } : { address, name });
    }
    return out;
  };
  const headers: { name: string; value: string }[] = [];
  let headerBytes = 0;
  for (const h of parsed.headers) {
    const value = cut(h.value, MAX_HEADER_VALUE);
    const size = bytes(h.name) + bytes(value);
    if (
      headers.length >= MAX_HEADERS ||
      bytes(h.name) > MAX_ID ||
      headerBytes + size > MAX_HEADER_BYTES
    ) {
      truncated = true;
      break;
    }
    headers.push({ name: h.name, value });
    headerBytes += size;
  }
  if (parsed.attachments.length > MAX_ATTACHMENTS) truncated = true;
  if (parsed.truncated) truncated = true;
  const attachments = parsed.attachments.slice(0, MAX_ATTACHMENTS).map((a) => ({
    ...a,
    filename: cut(a.filename, MAX_FILENAME),
    contentType: cut(a.contentType, MAX_FILENAME),
    contentId:
      a.contentId === undefined ? undefined : cut(a.contentId, MAX_FILENAME),
  }));
  const from = list([parsed.from])[0] ?? { address: "" };
  // A `From` that the app doesn't get whole, but another program does. A cut
  // address can even end in another domain.
  const isFrom = (h: { name: string }) => h.name.toLowerCase() === "from";
  const hidesFrom =
    from.address !== parsed.from.address ||
    parsed.headers.some((h, i) => isFrom(h) && headers[i]?.value !== h.value);
  const to = list(parsed.to);
  const cc = list(parsed.cc);
  const replyTo = list(parsed.replyTo);
  const subject = cut(parsed.subject, MAX_SUBJECT);
  const { cut: idsCut, ...ids } = idsOf(parsed);
  if (idsCut) truncated = true;
  // `truncated` is read last: every cut above has been counted by now.
  return {
    attachments,
    truncated,
    malformedHeaders: parsed.malformedHeaders === true || hidesFrom,
    ...ids,
    from,
    to,
    cc,
    replyTo,
    subject,
    headers,
  };
}

/** True when a provider reported a spam or virus result and none of the others. */
const onlyScans = (v: Verdicts | undefined): boolean =>
  (v?.spam ?? v?.virus) !== undefined && !(v?.spf || v?.dkim || v?.dmarc);

/**
 * Only the topmost Authentication-Results header counts, and only when the
 * host that added it is trusted: a forged one deeper down is never read.
 */
function trustedAuthResults(
  headers: { name: string; value: string }[],
  trusted: string[] | undefined,
): string | undefined {
  const ids = new Set(
    (trusted ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean),
  );
  if (ids.size === 0) return undefined;
  const top = headers.find(
    (h) => h.name.toLowerCase() === "authentication-results",
  );
  if (!top) return undefined;
  const id = top.value.trim().split(/[\s;]/)[0]?.toLowerCase() ?? "";
  return ids.has(id) ? top.value : undefined;
}

const hex = (buf: ArrayBuffer) =>
  Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );

const sha256 = async (x: unknown) =>
  hex(await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(x))));

/**
 * Up to three hashes (SHA-256) with a dot between them:
 *
 * 1. over the subject (unfolded, as servers fold it each in their own way), the
 *    bodies and each attachment's name, size and bytes;
 * 2. over the attachments' types and how they are shown, if there are any;
 * 3. over all else that tells the mail from another, for `mailKey`. It is taken
 *    before anything is cut to be stored, and left out when the provider's
 *    answer was itself not whole.
 *
 * They are apart because messages stored before 0.3.0 have only the first.
 *
 * `isWithoutText`: the text couldn't be stored. That counts in the first, so the
 * mail is another than the one that has it, which the app is still to get.
 */
async function contentHash(
  p: ParsedInbound,
  isWithoutText: boolean,
): Promise<string> {
  const parts = await Promise.all(
    p.attachments.map(
      async (a) =>
        [
          a.filename,
          a.size,
          a.stored?.sha256 ??
            hex(await crypto.subtle.digest("SHA-256", a.content)),
        ] as const,
    ),
  );
  const said = await sha256([
    unfolded(p.subject),
    p.text ?? null,
    p.html ?? null,
    parts,
    ...(isWithoutText ? ["without text"] : []),
  ]);
  const shown =
    p.attachments.length === 0
      ? ""
      : await sha256(
          p.attachments.map((a) => [
            a.contentType,
            a.contentId ?? null,
            a.disposition,
          ]),
        );
  const counted = p.truncated ? "" : await sha256(allThatCounts(p));
  return [said, shown, counted].join(".");
}

/**
 * How often a row was queued so far. Only kept from the second time on, and
 * until the mail is stored: 0.2.0, which an app may go back to, lacks the field.
 */
const triesOf = (row: Doc<"inbound">): number =>
  row.tries ?? (row.attempts ?? 0) + 1;

/**
 * Whether a run may still end its row, or have it run again. `tries` is what the
 * row had when the run began. Convex can say that a mutation failed when it went
 * through, or that a run is over when it goes on: by then the mail may be stored,
 * or be another run's to take in. What the first of them to end stores, counts.
 */
const isTurnOf = (
  row: Doc<"inbound"> | null,
  tries: number | undefined,
): row is Doc<"inbound"> => row?.state === "received" && row.tries === tries;

/**
 * Queue `process` for a row. A provider fetch first takes a slot from that
 * provider's budget, no earlier than `wait`, and is queued to start at it:
 * deferred, never dropped, and not counted as an attempt. `rerun`: see `process`.
 * `row` is as it is from now on: the run has its turn for as long as `tries` stays.
 * The row keeps which run it waits for, so that one that is lost can be told.
 */
async function enqueueProcess(
  ctx: MutationCtx,
  row: Pick<Doc<"inbound">, "_id" | "provider" | "tries">,
  { wait, rerun }: { wait?: number; rerun?: Rerun } = {},
): Promise<void> {
  let runAfter = wait;
  if (row.provider !== "raw") {
    const rate = fetchRate(await getConfig(ctx), row.provider);
    if (rate) {
      const now = Date.now();
      const start = await reserve(
        ctx,
        row.provider,
        rate,
        now + (wait ?? 0),
        now,
      );
      runAfter = start > now ? start - now : undefined;
    }
  }
  const workId: WorkId = await callbacks.enqueueAction(
    ctx,
    internal.inbound.process,
    { inboundId: row._id, tries: row.tries, rerun },
    {
      onComplete: internal.inbound.processed,
      context: { inboundId: row._id, tries: row.tries, rerun },
      ...(runAfter === undefined ? {} : { runAfter }),
    },
  );
  await ctx.db.patch(row._id, { run: { workId, rerun } });
}

/**
 * Record an inbound notification and queue its processing. A second
 * notification for the same `(tenant, provider, providerId)` is a no-op, and
 * so is one with no tenant for a row that took its tenant from the message it
 * answers: only a row that arrived with no tenant adopts one.
 */
export const accept = internalMutation({
  args: {
    provider: vInboundProvider,
    tenant: v.optional(v.string()),
    notification: vInboundNotification,
  },
  returns: v.object({ created: v.boolean() }),
  handler: async (ctx, { provider, tenant, notification }) => {
    const seen = await ctx.db
      .query("inbound")
      .withIndex("by_tenant_provider_providerId", (q) =>
        q
          .eq("tenant", tenant)
          .eq("provider", provider)
          .eq("providerId", notification.providerId),
      )
      .first();
    if (seen) return { created: false };
    if (tenant === undefined) {
      const adopted = await ctx.db
        .query("inbound")
        .withIndex("by_provider_providerId_tenantAdopted", (q) =>
          q
            .eq("provider", provider)
            .eq("providerId", notification.providerId)
            .eq("tenantAdopted", true),
        )
        .first();
      if (adopted) return { created: false };
    }
    const inboundId = await ctx.db.insert("inbound", {
      provider,
      providerId: notification.providerId,
      tenant,
      notification,
      state: "received",
    });
    await enqueueProcess(ctx, { _id: inboundId, provider });
    return { created: true };
  },
});

export const acceptRaw = internalMutation({
  args: {
    tenant: v.optional(v.string()),
    source: v.string(),
    rawStorageId: v.id("_storage"),
    verdicts: v.optional(vVerdicts),
  },
  returns: v.id("inbound"),
  handler: async (ctx, { tenant, source, rawStorageId, verdicts }) => {
    const inboundId = await ctx.db.insert("inbound", {
      provider: "raw",
      tenant,
      source,
      rawStorageId,
      verdicts,
      state: "received",
    });
    await enqueueProcess(ctx, { _id: inboundId, provider: "raw" });
    return inboundId;
  },
});

/**
 * Hand in a raw RFC 822 message the app already holds. Runs the same pipeline
 * as a provider notification; the bytes are stored first because processing
 * reads them back, and deleted afterwards unless `keepRawMime`.
 */
export const receiveRaw = action({
  args: {
    config: vRuntimeConfig,
    mime: v.bytes(),
    tenant: v.optional(v.string()),
    source: v.string(),
    verdicts: v.optional(vVerdicts),
  },
  returns: v.id("inbound"),
  handler: async (
    ctx,
    { config, mime, tenant, source, verdicts },
  ): Promise<Id<"inbound">> => {
    await ctx.runMutation(internal.config.upsert, { config });
    const rawStorageId = await ctx.storage.store(
      new Blob([mime], { type: "message/rfc822" }),
    );
    return await ctx.runMutation(internal.inbound.acceptRaw, {
      tenant: tenant ?? config.defaultTenant,
      source,
      rawStorageId,
      verdicts,
    });
  },
});

export const load = internalQuery({
  args: { inboundId: v.id("inbound") },
  handler: async (ctx, { inboundId }) => {
    const row = await ctx.db.get(inboundId);
    if (!row) return null;
    return { row, config: await getConfig(ctx) };
  },
});

async function obtain(
  ctx: ActionCtx,
  row: Doc<"inbound">,
  config: Doc<"config">,
  secrets: string[],
  keep: Keep,
): Promise<ParsedInbound> {
  if (row.provider === "raw") {
    if (!row.rawStorageId) throw new Error("raw message is missing");
    const blob = await ctx.storage.get(row.rawStorageId);
    if (!blob) throw new Error("raw message is missing from storage");
    return await parseMail(blob.stream(), keep);
  }
  const provider: ProviderName = row.provider;
  if (!row.notification) throw new Error("inbound notification is missing");
  const creds = await fetchCredentials(ctx, config, {
    provider,
    tenant: row.tenant,
    purpose: "fetchInbound",
  });
  if ((creds as { provider?: unknown } | null)?.provider !== provider) {
    throw new Error(`credentials provider mismatch: expected ${provider}`);
  }
  secrets.push(...secretStrings(creds));
  return await getAdapter(provider).fetchInbound(creds, row.notification, keep);
}

type Stored = {
  storageId: Id<"_storage">;
  filename: string;
  contentType: string;
  size: number;
  contentId?: string;
  disposition: "attachment" | "inline";
};

/**
 * The bodies to store: the HTML cleaned, and the text, made from the HTML when
 * the mail has none that shows. `cut`: not all that the mail said is there.
 */
function readBodies(parsed: ParsedInbound, withoutHtml: boolean) {
  const raw = parsed.html;
  let html: string | undefined;
  let hasRemoteImages = false;
  let cut = false;
  if (raw !== undefined) {
    try {
      if (withoutHtml) cut = true;
      else ({ html, hasRemoteImages, cut } = sanitizeInboundHtml(raw));
    } catch {
      // Never as it came, and no reason to keep the mail from the app.
      cut = true;
    }
  }
  // HTML-only mail (no text part, or one that shows nothing) gets its text from the
  // RAW html: the sanitiser keeps the text of tags it drops (title) and
  // strips the styles that hide a preheader. Plain text is never rendered.
  let text = parsed.text;
  let textFromHtml = false;
  if (raw !== undefined && (text === undefined || !showsText(text))) {
    const max = withoutHtml ? MAX_DERIVED_HTML_LATER : MAX_DERIVED_HTML;
    const source = raw.length > max ? cutBytes(raw.slice(0, max), max) : raw;
    const derived = htmlToText(source);
    if (showsText(derived)) {
      text = cutBytes(derived, MAX_DERIVED_TEXT);
      if (source.length !== raw.length || text.length !== derived.length) {
        cut = true;
      }
      textFromHtml = true;
    }
  }
  return { html, hasRemoteImages, text, textFromHtml, cut };
}

/**
 * Fetch (or read) and parse the message, clean and store its parts, then hand
 * it to `commit`. Any failure is recorded on the row, never thrown away.
 *
 * A run that takes more memory or time than a function has can record nothing:
 * it just ends. What takes the most is cleaning HTML, so there is one more run
 * then, `withoutHtml`, that leaves the HTML out and marks the mail `truncated`.
 * One that ended for another reason is followed by one like it, `whole`.
 */
export const process = internalAction({
  args: {
    inboundId: v.id("inbound"),
    /** Whose turn it was when this run was queued: `isTurnOf`. */
    tries: v.optional(v.number()),
    rerun: v.optional(vRerun),
  },
  handler: async (ctx, { inboundId, tries, rerun }): Promise<null> => {
    const loaded = await ctx.runQuery(internal.inbound.load, { inboundId });
    if (loaded?.row.state !== "received") return null;
    const { row, config } = loaded;
    const secrets: string[] = [];
    const isLastTry = (row.attempts ?? 0) >= FETCH_RETRY_MS.length;
    const files = new RunFiles(ctx, inboundId, isLastTry);
    const keep: Keep = {
      ...(rerun === "withoutHtml" ? LATER_LIMITS : LIMITS),
      store: (file) => files.store(file),
    };
    let fetching = false;
    let mailId: string | undefined;
    try {
      if (!config) throw new Error("inbound config missing");
      if (row.provider !== "raw" && !row.notification) {
        throw new Error("inbound notification is missing");
      }
      fetching = row.provider !== "raw";
      const parsed = await obtain(ctx, row, config, secrets, keep);
      fetching = false;

      // Notification (or caller) verdicts win, then verdicts the provider
      // returned with the fetch; else a trusted host's header.
      let verdicts: Verdicts = {};
      let verdictsSource: string | undefined;
      // Explicit verdicts, even `{}`, are authoritative: no header is read.
      // A notification with only spam or virus results is not: it says
      // nothing about SPF, DKIM or DMARC, so those are still looked for.
      const notified = row.notification?.verdicts;
      const scans = onlyScans(notified) ? notified : undefined;
      const given =
        row.provider === "raw" ? row.verdicts : scans ? undefined : notified;
      if (given !== undefined) {
        verdicts = given;
        verdictsSource = row.provider === "raw" ? row.source : "provider";
      } else if (parsed.verdicts !== undefined) {
        verdicts = parsed.verdicts;
        verdictsSource = "provider";
      } else {
        const header = trustedAuthResults(
          parsed.headers,
          config.trustedAuthServIds,
        );
        const fromHeader = parseAuthenticationResults(header);
        if (fromHeader.spf || fromHeader.dkim || fromHeader.dmarc) {
          verdicts = fromHeader;
          verdictsSource = "authentication-results";
        }
      }
      if (scans) {
        verdicts = { ...verdicts, ...scans };
        verdictsSource ??= "provider";
      }
      const b = bound(parsed);
      ({ mailId } = idsForApp(b));

      const { html, hasRemoteImages, text, textFromHtml, cut } = readBodies(
        parsed,
        rerun === "withoutHtml",
      );

      const [textStorageId, htmlStorageId, ...fileIds] = await files.storeAll([
        text === undefined ? undefined : { data: text, type: "text/plain" },
        html === undefined ? undefined : { data: html, type: "text/html" },
        // With the type as it was written: a cut one may be another.
        ...parsed.attachments
          .slice(0, b.attachments.length)
          .map((a) =>
            a.stored ? undefined : { data: a.content, type: a.contentType },
          ),
      ]);
      const isLeftOut =
        textStorageId === null ||
        htmlStorageId === null ||
        fileIds.includes(null);
      const attachments: Stored[] = [];
      for (const [i, a] of b.attachments.entries()) {
        const id = a.stored?.storageId ?? fileIds[i];
        if (!id) continue;
        attachments.push({
          storageId: id as Id<"_storage">,
          filename: a.filename,
          contentType: a.contentType,
          size: a.size,
          contentId: a.contentId,
          disposition: a.disposition,
        });
      }
      const hash = await contentHash(
        {
          ...parsed,
          attachments: parsed.attachments.filter((_, i) => fileIds[i] !== null),
          truncated: parsed.truncated || isLeftOut,
        },
        textStorageId === null,
      );

      const bodyByReference = bytes(text) + bytes(html) > BODY_INLINE_LIMIT;
      const took: boolean = await ctx.runMutation(internal.inbound.commit, {
        inboundId,
        rfcMessageId: b.rfcMessageId,
        inReplyTo: b.inReplyTo,
        references: b.references,
        ...(b.citedIdsCut ? { citedIdsCut: true as const } : {}),
        from: b.from,
        to: b.to,
        cc: b.cc,
        replyTo: b.replyTo,
        subject: b.subject,
        headers: b.headers,
        contentHash: hash,
        truncated: b.truncated || cut || isLeftOut,
        ...(b.malformedHeaders ? { malformedHeaders: true as const } : {}),
        ...(textFromHtml ? { textFromHtml: true as const } : {}),
        textStorageId: textStorageId ?? undefined,
        htmlStorageId: htmlStorageId ?? undefined,
        hasRemoteImages,
        verdicts,
        verdictsSource,
        attachments,
        held: files.held,
        inline: bodyByReference ? undefined : { text, html },
      });
      // Another run took the row, or it was purged mid-fetch.
      if (!took) await files.discard();
    } catch (e) {
      await files.discard();
      const failure = truncate(cleanError(errorText(e), secrets), MAX_FAILURE);
      const ended = { inboundId, tries, failure, mailId };
      // A provider fetch may fail for a moment only, and so may storing the
      // mail or a file of it: try again on a schedule.
      if (fetching || e instanceof NotStored || isForNow(e)) {
        await runOrSchedule(ctx, internal.inbound.fetchFailed, {
          ...ended,
          rerun,
        });
      } else {
        await runOrSchedule(ctx, internal.inbound.fail, ended);
      }
    }
    return null;
  },
});

/** What an app is told of a row whose mail it doesn't get. */
function failedForApp(
  row: Doc<"inbound">,
  failure: string,
  mailId: string | undefined,
): InboundFailedForApp {
  const { notification } = row;
  const said = idsForApp(
    readIds({
      messageId: notification?.rfcMessageId,
      references: [],
      people: [],
    }),
  ).mailId;
  return {
    id: row._id,
    ...(row.tenant === undefined ? {} : { tenant: row.tenant }),
    provider: row.provider,
    ...(row.providerId === undefined ? {} : { providerId: row.providerId }),
    ...(row.source === undefined ? {} : { source: row.source }),
    ...((mailId ?? said) ? { mailId: mailId ?? said } : {}),
    ...(notification?.from === undefined ? {} : { from: notification.from }),
    ...deliveredToOf(recipientsOf(row)),
    receivedAt: row._creationTime,
    tries: triesOf(row),
    failure,
  };
}

/**
 * Ends a row `failed`, deletes what was stored for it, and tells the app in the
 * same transaction, so that it is told once. What the app's function did is
 * undone when it throws, and nothing else is.
 */
async function endFailed(
  ctx: MutationCtx,
  row: Doc<"inbound">,
  failure: string,
  mailId?: string,
): Promise<void> {
  await dropHeld(ctx, row);
  await ctx.db.patch(row._id, { state: "failed", failure, run: undefined });
  const handle = (await getConfig(ctx))?.onInboundFailedHandle;
  if (!handle) return;
  const handler = handle as unknown as FunctionReference<
    "mutation",
    "internal",
    InboundFailedForApp,
    unknown
  >;
  try {
    await ctx.runMutation(handler, failedForApp(row, failure, mailId));
  } catch (e) {
    console.error(
      `[convex-email] onInboundFailed failed for inbound mail ${row._id}: ${errorText(e)}`,
    );
  }
}

export const fetchFailed = internalMutation({
  args: {
    inboundId: v.id("inbound"),
    tries: v.optional(v.number()),
    failure: v.string(),
    mailId: v.optional(v.string()),
    rerun: v.optional(vRerun),
  },
  handler: async (
    ctx,
    { inboundId, failure, mailId, rerun, ...run },
  ): Promise<null> => {
    const row = await ctx.db.get(inboundId);
    if (!isTurnOf(row, run.tries)) return null;
    const attempts = row.attempts ?? 0;
    const wait = FETCH_RETRY_MS[attempts];
    if (wait === undefined) {
      await endFailed(ctx, row, failure, mailId);
      return null;
    }
    const tries = triesOf(row) + 1;
    await ctx.db.patch(inboundId, { attempts: attempts + 1, tries });
    // Through the pool, so its onComplete covers a run that dies outside try.
    await enqueueProcess(ctx, { ...row, tries }, { wait, rerun });
    return null;
  },
});

export const fail = internalMutation({
  args: {
    inboundId: v.id("inbound"),
    tries: v.optional(v.number()),
    failure: v.string(),
    mailId: v.optional(v.string()),
  },
  handler: async (
    ctx,
    { inboundId, tries, failure, mailId },
  ): Promise<null> => {
    const row = await ctx.db.get(inboundId);
    if (isTurnOf(row, tries)) await endFailed(ctx, row, failure, mailId);
    return null;
  },
});

/**
 * After a run that ended with nothing recorded, one more follows, see `process`:
 * without the HTML only when that is what it takes, so at last when no reason is
 * given. After the last of them the row is ended.
 */
async function followUp(
  ctx: MutationCtx,
  row: Doc<"inbound">,
  rerun: Rerun | undefined,
  error: string,
): Promise<void> {
  const again = rerun === "whole";
  const tooMuch =
    TOOK_TOO_MUCH.test(error) || (again && SAYS_NOTHING.test(error));
  if (rerun === "withoutHtml" || (again && !tooMuch)) {
    await endFailed(ctx, row, truncate(cleanError(error, []), MAX_FAILURE));
    return;
  }
  await dropHeld(ctx, row);
  const tries = triesOf(row) + 1;
  await ctx.db.patch(row._id, { tries });
  await enqueueProcess(
    ctx,
    { ...row, tries },
    { rerun: tooMuch ? "withoutHtml" : "whole" },
  );
}

/**
 * Terminal outcome of `process`: catches runs that ended by throwing, or that
 * were ended for taking too much. Nothing follows a run whose turn is over: what
 * was to follow it is queued already.
 */
export const processed = internalMutation({
  args: vOnCompleteArgs(
    v.object({
      inboundId: v.id("inbound"),
      tries: v.optional(v.number()),
      rerun: v.optional(vRerun),
    }),
  ),
  handler: async (ctx, { context, result }): Promise<null> => {
    if (result.kind === "success") return null;
    const row = await ctx.db.get(context.inboundId);
    if (!isTurnOf(row, context.tries)) return null;
    if (result.kind === "failed") {
      await followUp(ctx, row, context.rerun, result.error);
    } else await endFailed(ctx, row, "processing was canceled");
    return null;
  },
});

/** `workId` is unknown when an earlier version queued the run. */
type LostRun = { inboundId: Id<"inbound">; workId?: WorkId };

/** Whether an argument was refused: in Convex's words, and in convex-test's. */
const isRefusal = (error: unknown) =>
  /ArgumentValidationError|Validator error/.test(String(error));

/**
 * Which of these runs are over. Workpool refuses all when one id is none of its
 * own, as after an import into another deployment: each is then asked about by
 * itself, and one that it refuses is a run that will never be heard of. Any other failure says
 * nothing about a run, and ends this look: the next one asks again.
 */
async function areOver(ctx: QueryCtx, ids: WorkId[]): Promise<boolean[]> {
  try {
    const runs = await callbacks.statusBatch(ctx, ids);
    return runs.map((run) => run.state === "finished");
  } catch (error) {
    if (!isRefusal(error)) throw error;
    const over: boolean[] = [];
    for (const id of ids) {
      over.push(
        await callbacks.status(ctx, id).then(
          (run) => run.state === "finished",
          (error) => {
            if (!isRefusal(error)) throw error;
            return true;
          },
        ),
      );
    }
    return over;
  }
}

/**
 * The runs that are over though their mail still waits for them, of a part of
 * the mails in one state: those that came after `after`, oldest first. It asks
 * Workpool, and never the clock, so a mail that waits behind a long backlog or
 * between two tries isn't among them, however old it is.
 */
export const lostRuns = internalQuery({
  args: {
    state: v.union(v.literal("received"), v.literal("fetched")),
    now: v.number(),
    after: v.number(),
  },
  handler: async (
    ctx,
    { state, now, after },
  ): Promise<{
    lost: LostRun[];
    /** Where the next part starts, if there is one. */
    next?: number;
  }> => {
    const lost: LostRun[] = [];
    const asked: Required<LostRun>[] = [];
    let count = 0;
    let size = 0;
    let last = after;
    let next: number | undefined;
    for await (const row of ctx.db.query("inbound").withIndex("by_state", (q) =>
      q
        .eq("state", state)
        .gt("_creationTime", after)
        .lt("_creationTime", now - LOOK_AFTER_MS),
    )) {
      // Several can have come at one moment: they are never parted.
      const isFull = count >= LOOK.rows || size >= LOOK.bytes;
      if (isFull && row._creationTime !== last) {
        next = last;
        break;
      }
      count += 1;
      size += getConvexSize(row);
      last = row._creationTime;
      if (row.run) asked.push({ inboundId: row._id, workId: row.run.workId });
      else if (last < now - LOOK_AFTER_MS_UNKNOWN) {
        lost.push({ inboundId: row._id });
      }
    }
    const isOver = await areOver(
      ctx,
      asked.map((run) => run.workId),
    );
    lost.push(...asked.filter((_, i) => isOver[i]));
    return { lost, ...(next === undefined ? {} : { next }) };
  },
});

/**
 * The net under `process` and `processed`, and under `callHandler` and
 * `handlerDone`, every hour (`crons.ts`): a run can be lost with nothing said, as
 * when Workpool gives up on recording how it ended, and its mail would stay
 * `received` or `fetched` for ever. It costs each mail nothing but the
 * note of its run on the row, and reads only those that are still waiting.
 */
export const lookForLost = internalAction({
  args: {},
  handler: async (ctx): Promise<null> => {
    const now = Date.now();
    for (const state of ["received", "fetched"] as const) {
      let after: number | undefined = 0;
      while (after !== undefined) {
        const part: { lost: LostRun[]; next?: number } = await ctx.runQuery(
          internal.inbound.lostRuns,
          { state, now, after },
        );
        for (const run of part.lost) {
          await ctx.scheduler.runAfter(
            CONFIRM_AFTER_MS,
            internal.inbound.endLostRun,
            run,
          );
        }
        after = part.next;
      }
    }
    return null;
  },
});

/**
 * Follows up a run that `lostRuns` found, unless its mail has moved on since. The
 * app's handler isn't called again: it may have done its work, so that is for the
 * app to say (`retry`).
 */
export const endLostRun = internalMutation({
  args: { inboundId: v.id("inbound"), workId: v.optional(vWorkId) },
  handler: async (ctx, { inboundId, workId }): Promise<null> => {
    const row = await ctx.db.get(inboundId);
    if (row?.state !== "received" && row?.state !== "fetched") return null;
    if (row.run?.workId !== workId) return null;
    console.error(`[convex-email] inbound mail ${inboundId}: its run was lost`);
    if (row.state === "received") {
      await followUp(ctx, row, row.run?.rerun, LOST);
    } else {
      await ctx.db.patch(inboundId, {
        state: "unhandled",
        appNote: HANDLER_LOST,
        run: undefined,
      });
    }
    return null;
  },
});

/** The ways an id can be stored: as it is written, and without white space. */
const formsOf = (id: string) => [...new Set([id, withoutSpace(id)])];

/**
 * The ids that say where a mail belongs, nearest first: In-Reply-To, then
 * References, each from the last. Of very many, the first id of References comes
 * last, because the mail that the thread began with may be all that is stored.
 */
const candidateIds = (
  inReplyTo: string | undefined,
  references: string[],
): string[] => {
  const nearest = nearestFirst(inReplyTo, references);
  return [
    ...new Set([
      ...nearest.slice(0, MAX_THREAD_CANDIDATES),
      ...references.slice(0, 1),
    ]),
  ];
};

/**
 * Our own messages among those that carry one Message-ID, in any of its forms,
 * oldest first. Ours is stored before anyone can repeat its id, so this stops at
 * the first received one of a form: there can be many of those, one for each
 * address a mail was delivered to.
 */
async function ownAmong(
  room: Room,
  forms: string[],
  messages: (id: string) => AsyncIterable<Doc<"messages">>,
): Promise<Doc<"messages">[]> {
  const own: Doc<"messages">[] = [];
  for (const id of forms) {
    for await (const m of within(room, messages(id))) {
      if (m.direction !== "outbound" || own.length === MAX_OWN) break;
      own.push(m);
    }
  }
  return own;
}

/**
 * Mail that arrived with no tenant (an account-level route and no default)
 * answering one of our messages takes that message's tenant, but only when
 * its From is one of that message's recipients: anyone can quote one of our
 * Message-IDs. Only the nearest cited id that matches our outbound mail
 * counts, and only when exactly one outbound message carries it.
 */
async function adoptTenant(
  ctx: Pick<MutationCtx, "db">,
  from: string,
  inReplyTo: string | undefined,
  references: string[],
  room: Room,
): Promise<string | undefined> {
  for (const cited of candidateIds(inReplyTo, references)) {
    const outbound = await ownAmong(room, formsOf(cited), (id) =>
      ctx.db
        .query("messages")
        .withIndex("by_rfcMessageId", (q) => q.eq("rfcMessageId", id)),
    );
    if (outbound.length === 0) continue;
    const [parent] = outbound;
    if (outbound.length !== 1 || !parent) return undefined;
    const sender = normalizeAddress(from);
    const recipients = [...parent.to, ...parent.cc, ...parent.bcc];
    return recipients.some((r) => normalizeAddress(r) === sender)
      ? parent.tenant
      : undefined;
  }
  return undefined;
}

/**
 * The stored message of either direction that goes with the nearest id the mail
 * cites: its thread is the thread the mail is filed under.
 */
async function findThread(
  ctx: Pick<MutationCtx, "db">,
  tenant: string | undefined,
  from: string,
  inReplyTo: string | undefined,
  references: string[],
  room: Room,
): Promise<Doc<"messages"> | null> {
  for (const id of candidateIds(inReplyTo, references)) {
    const cited = await findCited(ctx, tenant, formsOf(id), [from], room);
    if (cited) return cited;
  }
  return null;
}

/**
 * Our messages among those the mail cites, nearest first, and the `parent`: the
 * nearest of them that sits in the thread the mail was filed under. A citation
 * of our message in another thread is never a parent, so `parent` and
 * `threadId` can't disagree. `cut`: the room was used up, so some may be
 * missing.
 */
async function findSent(
  ctx: Pick<MutationCtx, "db">,
  { tenant, threadId, inReplyTo, references }: Doc<"messages">,
  room: Room,
): Promise<{
  parent?: Doc<"messages">;
  sent: Doc<"messages">[];
  cut: boolean;
}> {
  const ids = nearestFirst(inReplyTo, references);
  const ownUnder = async (forms: string[]) =>
    await ownAmong(room, forms, (form) => sameId(ctx, tenant, form));
  const candidates = candidateIds(inReplyTo, references);
  const sent: Doc<"messages">[][] = [];
  let parent: Doc<"messages"> | undefined;
  for (const id of ids) {
    const own = await ownUnder(formsOf(id));
    if (candidates.includes(id)) {
      parent ??= own.find((m) => m.threadId === threadId);
    }
    sent.push(own);
  }
  // The app gets each id in its plain form, so it is told of a message with
  // that one too. After the others, so that it takes no room from the parent.
  for (const [i, id] of ids.entries()) {
    const plain = plainId(id);
    if (!formsOf(id).includes(plain)) {
      sent[i]?.push(...(await ownUnder([plain])));
    }
  }
  const each = new Map(sent.flat().map((m) => [m._id, m]));
  const cut = ids.length > 0 && room.isUsedUp;
  return { parent, sent: [...each.values()], cut };
}

/**
 * Our message that has a received one's own Message-ID: that one came back, or
 * somebody wrote its id. Ours are all stored with the plain form of it, and ours
 * is the oldest with the id, so one message is read.
 */
async function findOwn(
  ctx: Pick<MutationCtx, "db">,
  { tenant, rfcMessageId }: Doc<"messages">,
): Promise<Doc<"messages"> | undefined> {
  const first = await sameId(ctx, tenant, plainId(rfcMessageId)).first();
  return first?.direction === "outbound" ? first : undefined;
}

/**
 * The addresses a row's mail was delivered to, or undefined when nobody said (a
 * raw hand-in).
 */
const recipientsOf = (row: Doc<"inbound"> | null): string[] | undefined =>
  row?.notification &&
  [...new Set(row.notification.recipients.map(normalizeAddress))].filter(
    (a) => a !== "",
  );

/**
 * Those that `onInbound` gets, capped like `To` and `Cc`: an app may look each
 * one up. And the others: the ones that are `tooLong` for it, and the ones
 * `beyond` the cap, which it can still get with a later delivery.
 */
function toldOfRecipients(recipients: string[]) {
  const fits = (a: string) => a.length <= MAX_ADDRESS;
  const short = recipients.filter(fits);
  return {
    deliveredTo: short.slice(0, MAX_ADDRS),
    beyond: short.slice(MAX_ADDRS),
    tooLong: recipients.filter((a) => !fits(a)),
  };
}

/** The same as the fields that the app gets. */
function deliveredToOf(
  recipients: string[] | undefined,
): Pick<InboundForApp, "deliveredTo" | "deliveredToCut"> {
  if (!recipients) return {};
  const { deliveredTo, beyond, tooLong } = toldOfRecipients(recipients);
  return {
    deliveredTo,
    ...(beyond.length || tooLong.length
      ? { deliveredToCut: true as const }
      : {}),
  };
}

const addressesOf = (message: Doc<"messages">) => {
  const bare = (address: string): Addr => ({ address });
  return (
    message.addrs ?? {
      from: bare(message.from),
      to: message.to.map(bare),
      cc: message.cc.map(bare),
    }
  );
};

/** What tells one received mail from another, however often it is delivered. */
type Mail = Pick<
  Doc<"messages">,
  | "tenant"
  | "rfcMessageId"
  | "contentHash"
  | "replyTo"
  | "inReplyTo"
  | "references"
  | "headers"
  | "truncated"
  | "malformedHeaders"
  | "verdicts"
> & {
  from: Addr;
  to: Addr[];
  cc: Addr[];
  /** Whether its HTML is stored: a run can have left it out. */
  hasHtml: boolean;
};

/**
 * The headers that an app, or this component, goes by as they are written: who
 * sent the mail and to whom, when, where an answer goes, what it answers, and
 * whether a machine sent it. No others: each server on the way adds its own, so
 * those differ between two deliveries of one mail.
 */
const COMPARED_HEADERS = [
  "from",
  "reply-to",
  "to",
  "cc",
  "date",
  "in-reply-to",
  "references",
  "auto-submitted",
  "precedence",
  "x-autoreply",
  "x-autorespond",
];

/** What is read from these is compared too, so white space in them isn't. */
const ADDRESS_HEADERS = new Set(["reply-to", "to", "cc"]);
const ID_HEADERS = new Set(["in-reply-to", "references"]);

/**
 * What counts of a header: the text, but of ids only the ids, and of a date the
 * moment, as servers and Resend write one date in different ways. Null for a cut
 * one where what was read from it says more: where it ends depends on its
 * folding. In a mail that `isWhole` nothing is cut.
 */
function whatIsWritten(name: string, value: string, isWhole: boolean) {
  const isCut = !isWhole && mayBeCut(value);
  const hasIds = ID_HEADERS.has(name);
  if (hasIds || ADDRESS_HEADERS.has(name)) {
    if (isCut) return null;
    return hasIds ? idsInHeader(value).map(withoutSpace) : withoutSpace(value);
  }
  const moment = name === "date" ? readDate(value, { isCut }) : undefined;
  return moment ?? unfolded(value);
}

/**
 * All that an app goes by in a mail, its content and verdicts apart: the
 * compared headers, name by name, and what was read from them, because a long
 * header is cut in `headers`. Servers fold headers, and put them in order, each
 * in their own way, so neither counts; the order of two headers of one name
 * does. `isWhole`: no header is cut yet.
 */
function whatCounts(
  mail: Omit<
    Mail,
    "tenant" | "rfcMessageId" | "contentHash" | "verdicts" | "hasHtml"
  >,
  isWhole = false,
): string {
  const written = new Map<string, ReturnType<typeof whatIsWritten>[]>();
  for (const { name, value } of mail.headers) {
    const key = name.toLowerCase();
    const values = written.get(key) ?? [];
    values.push(whatIsWritten(key, value, isWhole));
    written.set(key, values);
  }
  const people = (xs: Addr[]) =>
    xs.map((a) => [a.address, unfolded(a.name ?? "")]);
  // Only where the header doesn't say: earlier versions read ids differently.
  const ids = (header: string, read: string[]) =>
    written.get(header)?.every((x) => x !== null) ? [] : read.map(withoutSpace);
  return JSON.stringify([
    COMPARED_HEADERS.map((name) => written.get(name) ?? []),
    normalizeAddress(mail.from.address),
    people(mail.to),
    people(mail.cc),
    mail.replyTo,
    ids("in-reply-to", messageIds(mail.inReplyTo ?? "")),
    ids("references", mail.references),
    mail.truncated === true,
    mail.malformedHeaders === true,
  ]);
}

/**
 * The same for a mail as it came, before anything is cut, with what an app gets
 * of it besides: the ids that were taken from the headers, and names that are in
 * no header. What the limits cut doesn't count: it depends on what each server
 * on the way added to the headers.
 */
function allThatCounts(mail: ParsedInbound): unknown {
  const has = (name: string) =>
    mail.headers.some((h) => h.name.toLowerCase() === name);
  const names = (header: string, people: Addr[]) =>
    has(header) ? [] : people.map((a) => unfolded(a.name ?? ""));
  return [
    whatCounts(
      {
        ...mail,
        truncated: undefined,
        replyTo: mail.replyTo.map((a) => a.address),
      },
      true,
    ),
    idsForApp(idsOf(mail)).citedIds ?? [],
    names("from", [mail.from]),
    names("reply-to", mail.replyTo),
  ];
}

/** Whether two `contentHash`es agree, as far as both go. */
function isSameContent(a = "", b = ""): boolean {
  const [saidA, shownA] = a.split(".");
  const [saidB, shownB] = b.split(".");
  return saidA === saidB && (!shownA || !shownB || shownA === shownB);
}

/**
 * Whether mail with the verdicts `stored` is verified as well as mail with
 * `verdicts`: each result is a pass, or the same. Two others are never ranked,
 * an absent one among them: what an app makes of a `none` or a `permerror` is
 * its own affair, and a sender can bring about most of them.
 */
const isVerifiedAsWell = (
  stored: Verdicts = {},
  verdicts: Verdicts = {},
): boolean =>
  (["spf", "dkim", "dmarc", "spam", "virus"] as const).every(
    (k) => stored[k] === "pass" || stored[k] === verdicts[k],
  );

/**
 * Tells what a received message with `mail`'s Message-ID is to it. Anyone can
 * send a copy of a mail, with other headers or from a server of their own, so
 * all that an app goes by has to be the same.
 *
 * - `same`: verified as well too, so an app that has the message misses nothing
 *   without `mail`.
 * - `worse`: the same mail, and its sender is proved, but another check did
 *   worse. The app gets `mail` for the better result, and is told of the other.
 * - `other`: another mail, one that may be a forged copy, or this one without
 *   its HTML, which `mail` has.
 *
 * So it isn't the same both ways round.
 */
function comparison(mail: Mail) {
  const counts = whatCounts(mail);
  return (message: Doc<"messages">): "same" | "worse" | "other" => {
    if (
      !isSameContent(message.contentHash, mail.contentHash) ||
      whatCounts({ ...message, ...addressesOf(message) }) !== counts
    ) {
      return "other";
    }
    // `cleanup` takes the HTML of all, so then it says nothing.
    if (
      mail.hasHtml &&
      !message.htmlStorageId &&
      message.bodiesPurgedAt === undefined
    ) {
      return "other";
    }
    if (isVerifiedAsWell(message.verdicts, mail.verdicts)) return "same";
    return isProved(message) ? "worse" : "other";
  };
}

/**
 * One string for each mail, over all that `comparison` goes by but the verdicts:
 * for an app that keeps a record for each. Apps store it, so a change to what it
 * is made from makes the mail that they know new to them.
 *
 * A message whose `contentHash` lacks the last part isn't known to be the same
 * mail as another, so it has a key of its own.
 */
async function keyOf(
  message: Doc<"messages">,
  mailId: string | undefined,
): Promise<string> {
  const content = message.contentHash ?? "";
  return await sha256([
    message.tenant ?? null,
    mailId ?? null,
    content,
    content.split(".")[2] ? null : message._id,
  ]);
}

/**
 * The latest messages stored under `mail`'s Message-ID, then under its other
 * forms: versions before 0.3.0 left a comment behind the id in it, and encoded
 * words as they were.
 */
async function* withItsId(
  ctx: Pick<MutationCtx, "db">,
  mail: Mail,
  room: Room,
): AsyncGenerator<Doc<"messages">> {
  const ids = new Set([mail.rfcMessageId]);
  const written =
    mail.headers.find((h) => h.name.toLowerCase() === "message-id")?.value ??
    "";
  const forms = [
    bracketed(ownMessageId(decodedHeader(written))),
    bracketed(ownMessageId(written)),
    bracketed(written),
  ];
  if (forms.includes(mail.rfcMessageId)) {
    for (const form of forms) if (form) ids.add(form);
  }
  for (const id of ids) {
    yield* within(room, sameId(ctx, mail.tenant, id).order("desc"));
  }
}

/**
 * The addresses that had a row's mail, as far as the app could know: one too
 * long to be named counts, because the app was told that one is missing.
 */
function hadBy(row: Doc<"inbound"> | null): Set<string> | undefined {
  const all = recipientsOf(row);
  if (!all) return undefined;
  const { deliveredTo, tooLong } = toldOfRecipients(all);
  return new Set([...deliveredTo, ...tooLong]);
}

/** What `findCopies` learned about the mail stored under one Message-ID. */
type Copies = {
  /** The stored message this one repeats: it brings nobody the mail is new to. */
  duplicateOf?: Doc<"messages">;
  /** The latest stored message that is the same mail, if this isn't a repeat. */
  copyOf?: Doc<"messages">;
  /** The addresses none of them was for; undefined when nobody said. */
  fresh?: string[];
  /** Another mail has the Message-ID, or what may be a forged copy of this one. */
  reused: boolean;
};

/**
 * Compares a mail with those stored under its Message-ID. A server may deliver
 * one mail to each address by itself (Bcc, aliases, lists), so the same mail is
 * a duplicate only when every address had it already, or when it isn't known who
 * had it. Only INBOUND mail counts: our own outbound copy looping back is not a
 * duplicate.
 */
async function findCopies(
  ctx: Pick<MutationCtx, "db">,
  mail: Mail,
  recipients: string[] | undefined,
  room: Room,
): Promise<Copies> {
  const compare = comparison(mail);
  let fresh = recipients;
  let copyOf: Doc<"messages"> | undefined;
  let reused = false;
  for await (const m of withItsId(ctx, mail, room)) {
    // Ours: nothing to compare.
    if (m.direction !== "inbound") continue;
    const is = compare(m);
    if (is === "other") {
      reused = true;
      continue;
    }
    if (is === "same") {
      const row = m.inboundId ? await ctx.db.get(m.inboundId) : null;
      if (row) room.use(row);
      const had = hadBy(row);
      fresh = had && fresh?.filter((a) => !had.has(a));
      if (!fresh?.length) return { duplicateOf: m, reused };
    }
    copyOf ??= m;
  }
  return { copyOf, fresh, reused };
}

/**
 * The other stored messages that are `mail`, for `InboundForApp.copies`: of
 * those within the limits the oldest, as an app that acts once did so then.
 */
async function otherCopies(
  ctx: Pick<MutationCtx, "db">,
  mail: Mail,
  messageId: string,
): Promise<string[]> {
  const compare = comparison(mail);
  const ids: string[] = [];
  const room = new Room(MAX_NAMED_COPIES_BYTES);
  for await (const m of withItsId(ctx, mail, room)) {
    if (
      m.direction === "inbound" &&
      m._id !== messageId &&
      compare(m) !== "other"
    ) {
      ids.push(m._id);
    }
  }
  return ids.reverse().slice(0, MAX_NAMED_COPIES);
}

const vStored = v.object({
  storageId: v.id("_storage"),
  filename: v.string(),
  contentType: v.string(),
  size: v.number(),
  contentId: v.optional(v.string()),
  disposition: vDisposition,
});

async function buildForApp(
  ctx: MutationCtx,
  row: Doc<"inbound">,
  message: Doc<"messages">,
  body: { text?: string; html?: string; byReference: boolean },
  room = new Room(LOOKUP_BYTES),
): Promise<InboundForApp> {
  const attachments = await ctx.db
    .query("attachments")
    .withIndex("by_message", (q) => q.eq("messageId", message._id))
    .collect();
  const addrs = addressesOf(message);
  const sender = normalizeAddress(addrs.from.address);
  const toldOf = (m: Doc<"messages">) => ({
    messageId: m._id,
    threadId: m.threadId,
    tags: m.tags,
    senderWasRecipient: [...m.to, ...m.cc, ...m.bcc].some(
      (a) => normalizeAddress(a) === sender,
    ),
  });
  const own = await findOwn(ctx, message);
  const { parent, sent, cut } = await findSent(ctx, message, room);
  const citedSent: ReturnType<typeof toldOf>[] = [];
  let sentBytes = 0;
  for (const m of sent) {
    const told = toldOf(m);
    sentBytes += getConvexSize(told);
    if (sentBytes > MAX_CITED_SENT_BYTES) break;
    citedSent.push(told);
  }
  const ids = idsForApp(message);
  return {
    messageId: message._id,
    ...(message.tenant === undefined ? {} : { tenant: message.tenant }),
    provider: row.provider,
    from: addrs.from,
    to: addrs.to,
    cc: addrs.cc,
    ...deliveredToOf(recipientsOf(row)),
    subject: message.subject,
    ...(body.byReference || body.text === undefined ? {} : { text: body.text }),
    ...(message.textFromHtml ? { textFromHtml: true as const } : {}),
    ...(body.byReference || body.html === undefined ? {} : { html: body.html }),
    bodyByReference: body.byReference,
    hasRemoteImages: message.hasRemoteImages ?? false,
    attachments: attachments.map((a) => ({
      id: a._id,
      filename: a.filename,
      contentType: a.contentType,
      size: a.size,
    })),
    verdicts: message.verdicts ?? {},
    threadId: message.threadId,
    ...(message.truncated ? { truncated: true } : {}),
    ...(message.malformedHeaders ? { malformedHeaders: true as const } : {}),
    ...(message.tenantAdopted ? { tenantAdopted: true as const } : {}),
    ...(parent ? { parent: toldOf(parent) } : {}),
    ...ids,
    mailKey: await keyOf(message, ids.mailId),
    ...(citedSent.length > 0 ? { citedSent } : {}),
    ...(cut || citedSent.length < sent.length
      ? { citedSentCut: true as const }
      : {}),
    ...(own ? { ownSent: toldOf(own) } : {}),
    headers: message.headers,
  };
}

/** Hand the message to the app's handler, or keep it `unhandled`. */
async function route(
  ctx: MutationCtx,
  inboundId: Id<"inbound">,
  forApp: InboundForApp,
  message: Doc<"messages">,
  config: Doc<"config"> | null,
  note?: string,
): Promise<void> {
  if (!config?.onInboundHandle) {
    await ctx.db.patch(inboundId, {
      state: "unhandled",
      appNote: note
        ? `${note}; no onInbound handler configured`
        : "no onInbound handler configured",
    });
    return;
  }
  const workId: WorkId = await callbacks.enqueueMutation(
    ctx,
    internal.inbound.callHandler,
    {
      handler: config.onInboundHandle,
      forApp,
      rfcMessageId: message.rfcMessageId,
      // Always set on received mail.
      contentHash: message.contentHash ?? "",
      replyTo: message.replyTo,
      inReplyTo: message.inReplyTo,
      references: message.references,
      hasHtml: message.htmlStorageId !== undefined,
    },
    {
      onComplete: internal.inbound.handlerDone,
      context: { inboundId },
    },
  );
  await ctx.db.patch(inboundId, {
    state: "fetched",
    appNote: note,
    run: { workId },
  });
}

/**
 * Calls the app's handler, in one transaction with the look for `copies`: of
 * two deliveries handled at the same moment, whichever commits last has seen
 * the other, and what the app did with it. What tells the mail from another
 * comes as arguments, because the message may have been purged since.
 *
 * Convex would put one more `Uncaught Error: ` before the message of most
 * errors that pass through here, its own refusals (a timeout, arguments the
 * handler doesn't take) among them. The message becomes the row's note, so it
 * goes to the queue as data, which Convex leaves as it is.
 */
export const callHandler = internalMutation({
  args: {
    handler: v.string(),
    forApp: vInboundForApp,
    rfcMessageId: v.string(),
    contentHash: v.string(),
    replyTo: v.array(v.string()),
    inReplyTo: v.optional(v.string()),
    references: v.array(v.string()),
    hasHtml: v.boolean(),
  },
  returns: v.any(),
  handler: async (ctx, { handler, forApp, ...rest }): Promise<unknown> => {
    const copies = await otherCopies(
      ctx,
      { ...forApp, ...rest },
      forApp.messageId,
    );
    try {
      return await ctx.runMutation(
        handler as unknown as FunctionReference<
          "mutation",
          "internal",
          InboundForApp,
          unknown
        >,
        copies.length > 0 ? { ...forApp, copies } : forApp,
      );
    } catch (e) {
      if (e instanceof ConvexError) throw e;
      throw new NonRetryableError(errorText(e));
    }
  },
});

/**
 * Store the message (or record a duplicate) and route it. Returns whether it
 * took the row: `false` when the row is no longer `received` (another run
 * took it, or it was purged), and the caller deletes the files it stored.
 */
export const commit = internalMutation({
  args: {
    inboundId: v.id("inbound"),
    rfcMessageId: v.optional(v.string()),
    inReplyTo: v.optional(v.string()),
    references: v.array(v.string()),
    citedIdsCut: v.optional(v.literal(true)),
    from: vAddr,
    to: v.array(vAddr),
    cc: v.array(vAddr),
    replyTo: v.array(vAddr),
    subject: v.string(),
    headers: v.array(v.object({ name: v.string(), value: v.string() })),
    contentHash: v.string(),
    truncated: v.boolean(),
    malformedHeaders: v.optional(v.literal(true)),
    textFromHtml: v.optional(v.literal(true)),
    textStorageId: v.optional(v.id("_storage")),
    htmlStorageId: v.optional(v.id("_storage")),
    hasRemoteImages: v.boolean(),
    verdicts: vVerdicts,
    verdictsSource: v.optional(v.string()),
    attachments: v.array(vStored),
    /** Files that the row holds already for this message. */
    held: v.optional(v.array(v.id("_storage"))),
    /** Present only when the bodies are small enough to pass inline. */
    inline: v.optional(
      v.object({ text: v.optional(v.string()), html: v.optional(v.string()) }),
    ),
  },
  handler: async (ctx, args): Promise<boolean> => {
    const row = await ctx.db.get(args.inboundId);
    if (row?.state !== "received") return false;
    // Another run of it ended, and what the two had stored went with it.
    if (args.held?.some((id) => !row.heldFiles?.includes(id))) return false;
    await dropHeld(ctx, row, [
      args.textStorageId,
      args.htmlStorageId,
      ...args.attachments.map((a) => a.storageId),
    ]);
    const config = await getConfig(ctx);
    const room = new Room(LOOKUP_BYTES);
    const adopted =
      row.tenant === undefined
        ? await adoptTenant(
            ctx,
            args.from.address,
            args.inReplyTo,
            args.references,
            room.part(MAX_TENANT_BYTES),
          )
        : undefined;
    const tenant = row.tenant ?? adopted;
    // A purge's tombstone needs it: a redelivery arrives with no tenant.
    const rowAdopted =
      adopted !== undefined ? { tenantAdopted: true as const } : {};
    // No Message-ID of its own: a stable placeholder keyed by the row.
    const rfcMessageId =
      args.rfcMessageId ?? `<inbound-${row._id}@convex-email.invalid>`;

    // The row's raw bytes are kept only when the app asked for them.
    const rawKept = row.rawStorageId && config?.keepRawMime;
    const dropRaw = async () => {
      if (row.rawStorageId && !rawKept) {
        await ctx.storage.delete(row.rawStorageId);
      }
    };
    const rawPatch = rawKept ? {} : { rawStorageId: undefined };
    // The message has its own Message-ID, and a failure to tell of is no more.
    const { rfcMessageId: _, ...others } = row.notification ?? {};
    const said = row.notification && (others as typeof row.notification);

    const all = recipientsOf(row);
    const replyTo = args.replyTo.map((a) => a.address);
    const { duplicateOf, copyOf, fresh, reused } = await findCopies(
      ctx,
      {
        ...args,
        tenant,
        rfcMessageId,
        replyTo,
        hasHtml: args.htmlStorageId !== undefined,
      },
      all,
      room.part(MAX_COPIES_BYTES),
    );
    if (duplicateOf) {
      // Stored by this same run; no attachment row references them yet, so
      // they cannot be shared.
      for (const id of [
        args.textStorageId,
        args.htmlStorageId,
        ...args.attachments.map((a) => a.storageId),
      ]) {
        if (id) await ctx.storage.delete(id);
      }
      await dropRaw();
      await ctx.db.patch(row._id, {
        tenant,
        ...rowAdopted,
        state: "handled",
        messageId: duplicateOf._id,
        notification: said,
        tries: undefined,
        run: undefined,
        failure: undefined,
        appNote: "duplicate of a stored message with the same Message-ID",
        ...rawPatch,
      });
      return true;
    }
    // Only the addresses the mail is new to, so that an app that files it for
    // each one never files it twice. Kept on the row: a retry must say the
    // same, whatever has become of the other messages by then.
    const notification =
      said && fresh && fresh.length !== all?.length
        ? { ...said, recipients: fresh }
        : said;
    const note = reused ? REUSED_NOTE : undefined;

    // One mail is in one thread, whatever arrived between its deliveries.
    const thread =
      copyOf ??
      (await findThread(
        ctx,
        tenant,
        args.from.address,
        args.inReplyTo,
        args.references,
        room.part(MAX_THREAD_BYTES),
      ));
    const threadId =
      thread?.threadId ??
      args.references[0] ??
      messageIds(args.inReplyTo ?? "").at(-1) ??
      rfcMessageId;

    const now = Date.now();
    const messageId = await ctx.db.insert("messages", {
      direction: "inbound",
      provider: row.provider,
      tenant,
      inboundId: row._id,
      // Streams are an outbound lane; this value is not meaningful here.
      stream: "transactional",
      from: args.from.address,
      to: args.to.map((a) => a.address),
      cc: args.cc.map((a) => a.address),
      bcc: [],
      replyTo,
      addrs: { from: args.from, to: args.to, cc: args.cc },
      contentHash: args.contentHash,
      ...(args.truncated ? { truncated: true } : {}),
      ...(args.malformedHeaders ? { malformedHeaders: true as const } : {}),
      ...(args.textFromHtml ? { textFromHtml: true as const } : {}),
      ...(reused ? { messageIdReused: true } : {}),
      ...(adopted !== undefined ? { tenantAdopted: true as const } : {}),
      subject: args.subject,
      htmlStorageId: args.htmlStorageId,
      textStorageId: args.textStorageId,
      headers: args.headers,
      rfcMessageId,
      inReplyTo: args.inReplyTo,
      references: args.references,
      ...(args.citedIdsCut ? { citedIdsCut: true as const } : {}),
      threadId,
      status: "received",
      tags: {},
      suppressedRecipients: [],
      verdicts: args.verdicts,
      verdictsSource: args.verdictsSource,
      hasRemoteImages: args.hasRemoteImages,
      createdAt: now,
      updatedAt: now,
    });
    for (const a of args.attachments) {
      await ctx.db.insert("attachments", { ...a, messageId, tenant });
    }
    await dropRaw();
    await ctx.db.patch(row._id, {
      tenant,
      ...rowAdopted,
      notification,
      messageId,
      tries: undefined,
      run: undefined,
      failure: undefined,
      ...rawPatch,
    });

    const message = await ctx.db.get(messageId);
    if (!message) throw new Error("inbound message vanished");
    const forApp = await buildForApp(
      ctx,
      { ...row, notification },
      message,
      {
        text: args.inline?.text,
        html: args.inline?.html,
        byReference: args.inline === undefined,
      },
      room,
    );
    await route(ctx, row._id, forApp, message, config, note);
    return true;
  },
});

/**
 * The app handler's outcome: `{ handled: true }` or the message stays kept. One
 * that comes after the call was taken for lost still counts, as it says what
 * nobody knew, unless the app has had the handler called again by then.
 */
export const handlerDone = internalMutation({
  args: vOnCompleteArgs(v.object({ inboundId: v.id("inbound") })),
  handler: async (ctx, { workId, context, result }): Promise<null> => {
    const row = await ctx.db.get(context.inboundId);
    if (!row) return null;
    const isLate = row.state === "unhandled" && row.appNote === HANDLER_LOST;
    // An earlier version kept no note of the run.
    const isAwaited =
      row.state === "fetched" && (!row.run || row.run.workId === workId);
    if (!isLate && !isAwaited) return null;
    const noted = isLate ? undefined : row.appNote;
    if (result.kind === "success") {
      const answer =
        typeof result.returnValue === "object" && result.returnValue !== null
          ? (result.returnValue as { handled?: unknown; note?: unknown })
          : {};
      // The app's `note` is kept, after any note the component already made.
      const appNote =
        typeof answer.note === "string" && answer.note !== ""
          ? truncate(noted ? `${noted}; ${answer.note}` : answer.note, MAX_NOTE)
          : noted;
      await ctx.db.patch(row._id, {
        state: answer.handled === true ? "handled" : "unhandled",
        appNote,
        run: undefined,
      });
      return null;
    }
    await ctx.db.patch(row._id, {
      state: "unhandled",
      appNote: truncate(
        cleanError(
          result.kind === "failed" ? result.error : "handler was canceled",
          [],
        ),
        MAX_NOTE,
      ),
      run: undefined,
    });
    return null;
  },
});

const vInboundView = v.object({
  id: v.id("inbound"),
  provider: vInboundProvider,
  providerId: v.optional(v.string()),
  tenant: v.optional(v.string()),
  source: v.optional(v.string()),
  state: vInboundState,
  receivedAt: v.number(),
  messageId: v.optional(v.id("messages")),
  from: v.optional(v.string()),
  subject: v.optional(v.string()),
  failure: v.optional(v.string()),
  appNote: v.optional(v.string()),
});

/** Inbound mail the app did not handle, or that could not be processed. */
export const listUnhandled = query({
  args: {
    tenant: v.optional(v.string()),
    limit: v.number(),
    after: v.optional(
      v.object({ receivedAt: v.number(), id: v.id("inbound") }),
    ),
  },
  returns: v.array(vInboundView),
  handler: async (ctx, { tenant, limit, after }) => {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error("limit must be a positive integer");
    }
    if (after && !Number.isFinite(after.receivedAt)) {
      throw new Error("after.receivedAt must be a finite number");
    }
    const scope = tenant ?? (await getConfig(ctx))?.defaultTenant;
    const lists: Doc<"inbound">[][] = [];
    for (const state of ["unhandled", "failed"] as const) {
      const range = ctx.db
        .query("inbound")
        .withIndex("by_tenant_state", (q) => {
          const eq = q.eq("tenant", scope).eq("state", state);
          return after ? eq.gte("_creationTime", after.receivedAt) : eq;
        });
      lists.push(await readPage(range, limit, after));
    }
    return await Promise.all(
      mergePages(lists, limit).map(async (row) => {
        const message = row.messageId ? await ctx.db.get(row.messageId) : null;
        return {
          id: row._id,
          provider: row.provider,
          providerId: row.providerId,
          tenant: row.tenant,
          source: row.source,
          state: row.state,
          receivedAt: row._creationTime,
          messageId: row.messageId,
          from: message?.from,
          subject: message?.subject,
          failure: row.failure,
          appNote: row.appNote,
        };
      }),
    );
  },
});

export const retryState = internalQuery({
  args: { id: v.id("inbound") },
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (!row) return null;
    const message = row.messageId ? await ctx.db.get(row.messageId) : null;
    const size = async (sid: Id<"_storage"> | undefined) =>
      sid === undefined
        ? 0
        : ((await ctx.db.system.get("_storage", sid))?.size ?? 0);
    return {
      state: row.state,
      message,
      bodyBytes:
        (await size(message?.textStorageId)) +
        (await size(message?.htmlStorageId)),
    };
  },
});

export const requeue = internalMutation({
  args: { id: v.id("inbound") },
  handler: async (ctx, { id }): Promise<null> => {
    const row = await ctx.db.get(id);
    if (row?.state !== "failed" || row.messageId) return null;
    const tries = triesOf(row) + 1;
    await ctx.db.patch(id, {
      state: "received",
      failure: undefined,
      attempts: 0,
      tries,
    });
    await enqueueProcess(ctx, { ...row, tries });
    return null;
  },
});

export const redeliver = internalMutation({
  args: {
    id: v.id("inbound"),
    byReference: v.boolean(),
    text: v.optional(v.string()),
    html: v.optional(v.string()),
  },
  handler: async (ctx, { id, byReference, text, html }): Promise<null> => {
    const row = await ctx.db.get(id);
    if (row?.state !== "unhandled" || !row.messageId) return null;
    const message = await ctx.db.get(row.messageId);
    if (!message) return null;
    const forApp = await buildForApp(ctx, row, message, {
      text,
      html,
      byReference,
    });
    await route(
      ctx,
      row._id,
      forApp,
      message,
      await getConfig(ctx),
      message.messageIdReused ? REUSED_NOTE : undefined,
    );
    return null;
  },
});

/**
 * Try again. A `failed` row runs the whole pipeline again; an `unhandled` row
 * with a stored message calls the app's `onInbound` again and nothing else.
 * Any other state is left alone, and the result says so: `{ acted: false }`.
 */
export const retry = action({
  args: { id: v.id("inbound") },
  returns: v.object({ acted: v.boolean(), state: vInboundState }),
  handler: async (
    ctx,
    { id },
  ): Promise<{ acted: boolean; state: Doc<"inbound">["state"] }> => {
    const loaded = await ctx.runQuery(internal.inbound.retryState, { id });
    if (!loaded) throw new Error("no such inbound message");
    let acted = false;
    if (loaded.state === "failed") {
      await ctx.runMutation(internal.inbound.requeue, { id });
      acted = true;
    } else if (loaded.state === "unhandled" && loaded.message) {
      const { message } = loaded;
      const byReference = loaded.bodyBytes > BODY_INLINE_LIMIT;
      const read = async (sid: Id<"_storage"> | undefined) => {
        if (byReference || sid === undefined) return undefined;
        const blob = await ctx.storage.get(sid);
        return blob ? await blob.text() : undefined;
      };
      await ctx.runMutation(internal.inbound.redeliver, {
        id,
        byReference,
        text: await read(message.textStorageId),
        html: await read(message.htmlStorageId),
      });
      acted = true;
    }
    // `acted: false` means nothing was done; `state` is the row's state when
    // retry was called (a handled, received or fetched row is left alone).
    return { acted, state: loaded.state };
  },
});
