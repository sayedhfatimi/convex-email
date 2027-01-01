import PostalMime from "postal-mime";
import { BlobWriter } from "./blobWriter.js";
import { hasMalformedHeaders } from "./headerBlock.js";
import { parseMime } from "./mime.js";
import type { ParsedAttachment, ParsedInbound } from "./types.js";

/** The most bytes of a mail that are read as a whole. */
export const MAX_WHOLE_MAIL = 12 * 1024 * 1024;
/** Of a larger one, what is kept of all that isn't put away in a file. */
export const MAX_BODIES = 8 * 1024 * 1024;
/** And of the lines between its parts: somebody can make each as long as they like. */
const MAX_BOUNDARIES = 1024 * 1024;
/** No more attachments than that are ever stored. */
const MAX_FILES = 100;
/** A longer line ends no part, and the parser takes no longer header. */
const MAX_LINE = 2 * 1024 * 1024 + 1;
/** A file is decoded in pieces of this size. */
const PIECE = 256 * 1024;

const LF = 0x0a;
const CR = 0x0d;
const DASH = 0x2d;
const EQUALS = 0x3d;
const SPACE = 0x20;
const TAB = 0x09;

type Bytes = Uint8Array<ArrayBuffer>;

const NONE: Bytes = new Uint8Array(0);
const LINE_FEED: Bytes = new Uint8Array([LF]);
const CRLF: Bytes = new Uint8Array([CR, LF]);
const DASHES: Bytes = new Uint8Array([DASH, DASH]);
const PADDING: Bytes = new Uint8Array([EQUALS]);
const encoder = new TextEncoder();
const latin1 = new TextDecoder("latin1");

/** What `store` says of a file, as it is in file storage then. */
export type StoredFile = NonNullable<ParsedAttachment["stored"]>;

/** How a mail that is too large to be read as a whole is taken in. */
export type Keep = {
  /** null: the file can't be stored, and is left out. */
  store: (file: Blob) => Promise<StoredFile | null>;
  /** See `MAX_WHOLE_MAIL`. */
  maxWhole: number;
  /** A file with more bytes than about this is left out. */
  maxFile: number;
  /** See `MAX_BODIES`. */
  maxBodies: number;
};

/** What takes a part's lines: a decoder of the parser, or one of those below. */
type Sink = {
  /** `bytes` are whole lines, or a piece of one, but for the last line break. */
  update(bytes: Bytes, lineBreak: Bytes): void;
  /** `isBounded`: the last line break belongs to the line that ended the part. */
  finalize(isBounded?: boolean): Promise<ArrayBuffer>;
  /** The mail is read no further, in the middle of this part. */
  breakOff?(): void;
  /**
   * What follows is more CR than are kept until something is behind them. Only
   * that tells whether they are the part's own.
   */
  takeEndlessBreak?(): void;
};

/** What the parser keeps to itself, and its types leave out. */
type Node = {
  state: "header" | "body" | "finished";
  contentType: { parsed: { value: string }; multipart: string | false };
  contentTransferEncoding: { encoding: string };
  contentDecoder: Sink | null;
  /** Called at the end of the headers, once they have been read. */
  setupContentDecoder(encoding: string): void;
};
type Parser = {
  root: Node;
  currentNode: Node;
  boundaries: { match(line: Bytes): unknown; byValue: Map<string, unknown> };
  limits: { maxRfc822NestingDepth: number };
  rfc822NestingDepth: number;
  forceRfc822Attachments: boolean;
  isInlineTextNode(node: Node): boolean;
  isInlineMessageRfc822(node: Node): boolean;
  processLine(line: Bytes, lineBreak: Bytes, isFinal: boolean): Promise<void>;
  finalize(): Promise<void>;
};
type Decoder = Sink & {
  /** In all but the one for 8 bits. */
  output?: { chunks: Bytes[]; flush(): void };
  /** In the one for base64. */
  flushRemainder?(): void;
  /** In the one for quoted-printable. */
  writeLineBreak?(): void;
  /** In the one for 8 bits. */
  chunks?: Bytes[];
  flushRun?(): void;
  pendingLineBreak?: Bytes | null;
};

/** A parser, for a mail or for one `within` another, whose limits it shares. */
const newParser = (within?: Parser): Parser =>
  new (PostalMime as unknown as new (o: object, within?: Parser) => Parser)(
    {},
    within,
  );

/** With one of these in it, a mail has no other mail in its text. */
const REPORTS = ["message/delivery-status", "message/feedback-report"];
/** The parser reads these as text, though they are attachments. */
const CALENDARS = ["text/calendar", "application/ics"];

/** The mail has more of something than is read. */
class Enough extends Error {}

const isEnough = (e: unknown) =>
  e instanceof Enough ||
  /^EMAX/.test(String((e as { code?: unknown } | null)?.code));

/** What is left of a mail without its files, for the parser to read. */
class Rest {
  /** Nobody can guess it. As its length is a multiple of 3, `coded` is in the base64 of each mark. */
  readonly name = `convex-email::${crypto.randomUUID()}:`;
  readonly coded = btoa(this.name);
  readonly files = new Map<string, StoredFile>();
  /** The files so far, those that were left out too. */
  fileCount = 0;
  truncated = false;
  malformedHeaders = false;
  /** Set when not even the mail's own headers were read to their end. */
  isHeadCut = false;
  /** Set when a mail in the text of another lost some of its own text. */
  isInnerCut = false;
  private full: Bytes[] = [];
  private block = new Uint8Array(PIECE);
  private used = 0;
  private bodies: number;
  private boundaries = MAX_BOUNDARIES;
  private marks = 0;
  /** Where the headers being read begin, and the boundary before them, if any. */
  private head?: { at: number; boundary?: Bytes };

  constructor(readonly keep: Keep) {
    this.bodies = keep.maxBodies;
  }

  add(...pieces: Bytes[]): void {
    for (let piece of pieces) {
      while (piece.length > 0) {
        if (this.used === this.block.length) {
          this.full.push(this.block);
          this.block = new Uint8Array(PIECE);
          this.used = 0;
        }
        const part = piece.subarray(0, this.block.length - this.used);
        this.block.set(part, this.used);
        this.used += part.length;
        piece = piece.subarray(part.length);
      }
    }
  }

  addBoundary(line: Bytes, lineBreak: Bytes, startsPart: boolean): void {
    if (startsPart) this.head = { at: this.size, boundary: line };
    this.add(line, lineBreak);
    this.boundaries -= line.length + lineBreak.length;
    if (this.boundaries < 0) throw new Enough();
  }

  addHeader(line: Bytes, lineBreak: Bytes): void {
    this.head ??= { at: this.size };
    this.add(line, lineBreak);
  }

  endHead(): void {
    this.head = undefined;
  }

  /** What has no whole headers is nothing: nobody knows what it would have been. */
  dropHead(): void {
    if (!this.head) return;
    const { at, boundary } = this.head;
    const all = this.copy().subarray(0, at);
    this.full = [];
    this.used = 0;
    this.add(all);
    if (boundary) this.addLastBoundary(boundary);
  }

  /** The part before it is whole, which one without a boundary behind it isn't. */
  addLastBoundary(line: Bytes): void {
    let end = line.length;
    while (line[end - 1] === SPACE || line[end - 1] === TAB) end--;
    this.add(line.subarray(0, end), DASHES, CRLF);
  }

  /** False: not all of it fitted. */
  addBody(bytes: Bytes, lineBreak: Bytes): boolean {
    const room = this.bodies;
    const size = bytes.length + lineBreak.length;
    if (size <= room) {
      this.bodies -= size;
      this.add(bytes, lineBreak);
      return true;
    }
    this.bodies = 0;
    const end = wholeUpTo(bytes, room);
    this.add(bytes.subarray(0, end));
    if (bytes[end - 1] !== LF) this.add(CRLF);
    return false;
  }

  /**
   * What stands for an attachment whose bytes aren't here. Without a `file` it was
   * left out, and the mail is `truncated` when the mark is found.
   */
  mark(encoding: string, file?: StoredFile | null): void {
    const mark = `${this.name}${this.marks++}`;
    if (file) this.files.set(mark, file);
    this.add(encoder.encode(encoding === "base64" ? btoa(mark) : mark), CRLF);
  }

  private get size(): number {
    return this.full.length * PIECE + this.used;
  }

  /** All that was added so far. */
  copy(): Bytes {
    const all = new Uint8Array(this.size);
    for (const [i, block] of this.full.entries()) all.set(block, i * PIECE);
    all.set(this.block.subarray(0, this.used), this.full.length * PIECE);
    return all;
  }
}

/**
 * Where to cut at `max`: behind a line or, in a long one, not in a character.
 * One with dashes goes: a piece of it may be a boundary, when all of it isn't.
 */
function wholeUpTo(bytes: Bytes, max: number): number {
  const line = bytes.subarray(0, max).lastIndexOf(LF) + 1;
  if (line > 0) return line;
  if (bytes[0] === DASH && bytes[1] === DASH) return 0;
  let end = max;
  while (end > max - 4 && end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return end;
}

/** What is in no part, such as the text before the first one. */
const NOTHING: Sink = {
  update: () => undefined,
  finalize: async () => new ArrayBuffer(0),
};

/** A part that stays where it is, as it was written, if there is room for it. */
class KeptPart implements Sink {
  private isCut = false;
  private endsLine = true;

  constructor(
    private readonly rest: Rest,
    /** Set for an attachment: no piece of one may pass for all of it. */
    private readonly encoding?: string,
    private readonly isInner = false,
  ) {}

  update(bytes: Bytes, lineBreak: Bytes): void {
    if (this.isCut) return;
    this.endsLine = lineBreak.length > 0;
    if (this.rest.addBody(bytes, lineBreak)) return;
    this.endsLine = true;
    this.breakOff();
  }

  breakOff(): void {
    if (this.isCut) return;
    this.isCut = true;
    this.rest.truncated = true;
    if (this.isInner) this.rest.isInnerCut = true;
    // What comes next has a line of its own, or no boundary would be seen there.
    if (!this.endsLine) this.rest.add(CRLF);
    if (this.encoding === undefined) return;
    // The `=` ends what was cut, or the mark would be read with it.
    if (this.encoding === "base64") this.rest.add(PADDING, CRLF);
    this.rest.mark(this.encoding);
  }

  takeEndlessBreak(): void {
    this.breakOff();
  }

  async finalize(): Promise<ArrayBuffer> {
    return new ArrayBuffer(0);
  }
}

/** An attachment that is decoded as it comes, and stored by itself. */
class FilePart implements Sink {
  /** About how many bytes the file has. */
  private size = 0;
  private file = new BlobWriter();
  /** What can't be read yet of a quoted-printable line whose end isn't there. */
  private tail = NONE;
  private atStart = true;
  private endsEmpty = false;

  constructor(
    private readonly rest: Rest,
    private decoder: Decoder | undefined,
    private readonly encoding: string,
    private readonly type: string,
  ) {}

  update(bytes: Bytes, lineBreak: Bytes): void {
    this.endsEmpty = bytes.length
      ? bytes[bytes.length - 1] === LF
      : this.atStart;
    this.atStart = lineBreak.length > 0;
    if (!this.decoder) return;
    this.size += bytes.length * (this.encoding === "base64" ? 0.75 : 1);
    if (this.size > this.rest.keep.maxFile) {
      this.leaveOut();
      return;
    }
    if (this.encoding === "quoted-printable") {
      this.updateLines(this.decoder, bytes, lineBreak);
      return;
    }
    let at = 0;
    for (; at + PIECE < bytes.length; at += PIECE) {
      this.decoder.update(bytes.subarray(at, at + PIECE), NONE);
      this.takeDecoded(this.decoder);
    }
    this.decoder.update(bytes.subarray(at), lineBreak);
    this.takeDecoded(this.decoder);
  }

  /**
   * The decoder takes what it gets for one line, and reads it as it would line by
   * line, but for what has a white space or an `=` at its end: that may go, and
   * the line break with it. So only after a line with such an end it gets a new
   * one, and of a line that isn't all there what is before such an end.
   */
  private updateLines(decoder: Decoder, bytes: Bytes, lineBreak: Bytes): void {
    const all = this.tail.length > 0 ? joined(this.tail, bytes) : bytes;
    this.tail = NONE;
    let from = 0;
    for (let at = all.indexOf(LF); at >= 0; at = all.indexOf(LF, at + 1)) {
      const end = breakBefore(all, from, at + 1);
      if (end > from && mayGo(all[end - 1])) {
        decoder.update(all.subarray(from, end), all.subarray(end, at + 1));
        from = at + 1;
      }
    }
    let to = all.length;
    if (lineBreak.length === 0) {
      // An escape is an `=` and two more: it stays in one piece.
      while (to > from && (mayGo(all[to - 1]) || all[to - 2] === EQUALS)) to--;
      this.tail = all.slice(to);
      if (this.tail.length > MAX_LINE) {
        this.leaveOut();
        return;
      }
    }
    if (to > from || lineBreak.length > 0) {
      decoder.update(all.subarray(from, to), lineBreak);
    }
    this.takeDecoded(decoder);
  }

  private takeDecoded({ output, chunks }: Decoder): void {
    this.file.add(...(output?.chunks ?? chunks ?? []).splice(0));
  }

  leaveOut(): void {
    this.decoder = undefined;
    this.file = new BlobWriter();
    this.tail = NONE;
  }

  takeEndlessBreak(): void {
    if (this.encoding !== "base64") this.leaveOut();
  }

  breakOff(): void {
    this.leaveOut();
    this.rest.mark(this.encoding);
  }

  /**
   * The mail that the file is in, in another one, ended with a part of that: the
   * last line break isn't its own, and the parser puts another there.
   */
  endWithin(): void {
    if (this.decoder?.pendingLineBreak) {
      this.decoder.pendingLineBreak = this.endsEmpty ? NONE : LINE_FEED;
    }
  }

  async finalize(isBounded?: boolean): Promise<ArrayBuffer> {
    const blob = this.decoder && this.blob(this.decoder, isBounded);
    // The parser keeps each part until the end.
    this.leaveOut();
    const stored = blob && (await this.rest.keep.store(blob));
    this.rest.mark(this.encoding, stored);
    return new ArrayBuffer(0);
  }

  /** Ends as the decoder itself would, but that makes two more copies of it all. */
  private blob(decoder: Decoder, isBounded = false): Blob {
    decoder.flushRemainder?.();
    if (!isBounded) decoder.writeLineBreak?.();
    decoder.output?.flush();
    decoder.flushRun?.();
    this.takeDecoded(decoder);
    if (!isBounded && decoder.chunks && decoder.pendingLineBreak) {
      this.file.add(decoder.pendingLineBreak);
    }
    return this.file.toBlob(this.type);
  }
}

const joined = (a: Bytes, b: Bytes): Bytes => {
  const both = new Uint8Array(a.length + b.length);
  both.set(a);
  both.set(b, a.length);
  return both;
};

/** At the end of a quoted-printable line it isn't a part of the file. */
const mayGo = (byte: number | undefined) =>
  byte === EQUALS || byte === SPACE || byte === TAB;

/** A mail in the text of another one. */
class InnerMail implements Sink {
  private lines: [Bytes, Bytes][] = [];

  constructor(readonly reader: Reader) {}

  update(line: Bytes, lineBreak: Bytes): void {
    this.lines.push([line, lineBreak]);
  }

  /** The parser doesn't wait for what it gave to `update`. */
  async settle(): Promise<void> {
    for (const [line, lineBreak] of this.lines.splice(0)) {
      await this.reader.take(line, lineBreak);
    }
  }

  async finalize(isBounded?: boolean): Promise<ArrayBuffer> {
    const { sink } = this.reader.innermost();
    if (isBounded && sink instanceof FilePart) sink.endWithin();
    await this.reader.end();
    return new ArrayBuffer(0);
  }
}

/**
 * Reads one mail with the parser itself, which so decides what a part is and
 * what a file, but puts what is in the parts elsewhere.
 */
class Reader {
  /** What is in no part. Of a mail in another it stays: that may be a file yet. */
  private readonly between: Sink;
  /** The line that is being read. */
  private line?: [Bytes, Bytes];

  constructor(
    private readonly rest: Rest,
    private readonly parser = newParser(),
    private readonly isOuter = true,
  ) {
    this.between = isOuter ? NOTHING : new KeptPart(rest, undefined, true);
    this.watch(parser.root);
  }

  /** What takes the lines now; undefined while headers are read. */
  get sink(): Sink | undefined {
    const { state, contentDecoder } = this.parser.currentNode;
    return state === "header" ? undefined : (contentDecoder ?? this.between);
  }

  /** The reader of the mail in the mail, if one is being read. */
  get inner(): Reader | undefined {
    return this.sink instanceof InnerMail ? this.sink.reader : undefined;
  }

  innermost(): Reader {
    return this.inner?.innermost() ?? this;
  }

  /**
   * Whether a line of two dashes and `text` ends a part of this mail or of one in
   * it. The parser would say so too, but makes a text of the line each time.
   */
  endsPart(text: string): boolean {
    const last = text.endsWith("--") ? text.slice(0, -2) : text;
    for (let reader: Reader | undefined = this; reader; reader = reader.inner) {
      const { byValue } = reader.parser.boundaries;
      if (byValue.has(text) || byValue.has(last)) return true;
    }
    return false;
  }

  /** Takes a whole line. */
  async take(line: Bytes, lineBreak: Bytes): Promise<void> {
    const node = this.parser.currentNode;
    const { state } = node;
    this.line = [line, lineBreak];
    try {
      await this.parser.processLine(line, lineBreak, false);
    } catch (e) {
      if (this.parser.boundaries.match(line)) this.rest.addLastBoundary(line);
      throw e;
    }
    this.line = undefined;
    const now = this.parser.currentNode;
    if (now.state === "header" && now !== node) this.watch(now);
    if (now !== node || (node.state === "finished" && state !== "finished")) {
      this.rest.addBoundary(line, lineBreak, now.state === "header");
    } else if (
      state === "header" &&
      (node.state === "header" || line.length === 0)
    ) {
      if (node.state === "body" || this.isRoot(node)) {
        this.rest.add(line, lineBreak);
      } else this.rest.addHeader(line, lineBreak);
    } else if (node.contentDecoder instanceof InnerMail) {
      await node.contentDecoder.settle();
    }
  }

  async end(): Promise<void> {
    await this.parser.finalize();
  }

  /** Whether the mail's own headers are still being read. */
  get isInHead(): boolean {
    return this.parser.root.state === "header";
  }

  /** Whether it is the whole mail, and no other's part. */
  private isRoot(node: Node): boolean {
    return this.isOuter && node === this.parser.root;
  }

  private watch(node: Node): void {
    const setup = node.setupContentDecoder.bind(node);
    node.setupContentDecoder = (encoding) => {
      if (this.isRoot(node)) this.checkHead();
      this.rest.endHead();
      setup(encoding);
      const sink = this.sinkFor(node, encoding);
      node.contentDecoder = sink;
      // Something else than an empty line ended the headers, and goes with the
      // text before the parts, or the file.
      if (
        this.line?.[0].length !== 0 &&
        (sink === NOTHING || sink instanceof FilePart)
      ) {
        this.rest.add(CRLF);
      }
    };
  }

  private checkHead(): void {
    const { rest, line } = this;
    // Behind an empty line the check only asks whether there is something.
    const next = line ? [...line[1], DASH] : [];
    rest.malformedHeaders =
      !!line?.[0].length ||
      hasMalformedHeaders(new Uint8Array([...rest.copy(), ...next]));
  }

  private sinkFor(node: Node, encoding: string): Sink {
    const { rest, parser } = this;
    if (node.contentType.multipart) return this.between;
    const type = node.contentType.parsed.value;
    if (REPORTS.includes(type)) parser.forceRfc822Attachments = true;
    if (parser.isInlineTextNode(node)) {
      return new KeptPart(rest, undefined, !this.isOuter);
    }
    if (
      parser.isInlineMessageRfc822(node) &&
      parser.rfc822NestingDepth < parser.limits.maxRfc822NestingDepth
    ) {
      return new InnerMail(new Reader(rest, newParser(parser), false));
    }
    if (CALENDARS.includes(type) || rest.fileCount >= MAX_FILES) {
      return new KeptPart(rest, encoding, !this.isOuter);
    }
    rest.fileCount += 1;
    return new FilePart(rest, node.contentDecoder as Decoder, encoding, type);
  }
}

/** What is behind the dashes of a line that may end a part. Boundaries are ASCII. */
function afterDashes(line: Bytes): string {
  let end = line.length;
  while (end > 2 && (line[end - 1] === SPACE || line[end - 1] === TAB)) end--;
  // A decoder is far slower for a few bytes, and a mail can have millions of those.
  return end <= 72
    ? String.fromCharCode(...line.subarray(2, end))
    : latin1.decode(line.subarray(2, end));
}

/** Line breaks at the end of `chunk` up to `end`, from `start` on at most. */
function breakBefore(chunk: Bytes, start: number, end: number): number {
  let at = chunk[end - 1] === LF ? end - 1 : end;
  while (at > start && chunk[at - 1] === CR) at--;
  return at;
}

/**
 * Gives a mail to its reader as it comes. Only headers and what ends a part go
 * there as lines: all others go to what takes the part, as many as there are.
 */
async function readAll(
  mail: ReadableStream<Uint8Array>,
  reader: Reader,
): Promise<void> {
  const stream = mail.getReader();
  let chunk = NONE;
  let isDone = false;
  let isStart = true;

  /** The index behind the line; 0: it doesn't end yet. */
  const endOf = (from: number): number =>
    chunk.indexOf(LF, from) + 1 || (isDone ? chunk.length : 0);
  const endsPart = (from: number, end: number): boolean =>
    chunk[from] === DASH &&
    chunk[from + 1] === DASH &&
    reader.endsPart(
      afterDashes(chunk.subarray(from, breakBefore(chunk, from, end))),
    );

  /** Takes what it can from `from` on, and returns where the rest begins. */
  const step = async (from: number): Promise<number> => {
    const { sink } = reader.innermost();
    if (!sink || (isStart && chunk[from] === DASH)) {
      const end = endOf(from);
      if (end > 0 && (!sink || endsPart(from, end))) {
        const at = breakBefore(chunk, from, end);
        const lineBreak =
          chunk[end - 1] === LF ? chunk.subarray(at, end) : LINE_FEED;
        await reader.take(chunk.subarray(from, at), lineBreak);
        return end;
      }
      if (end === 0 && chunk.length - from <= MAX_LINE) return from;
      // What is a header or a boundary as far as it goes isn't read on: it could
      // still be another line, and one of them is longer than is kept.
      if (!sink || (end === 0 && endsPart(from, from + MAX_LINE))) {
        throw new Enough();
      }
    }
    // All the lines up to one that ends the part, or that isn't whole yet.
    let end = chunk.indexOf(LF, from) + 1;
    while (end > 0 && end < chunk.length) {
      if (chunk[end] === DASH) {
        const next = endOf(end);
        if (next === 0 || endsPart(end, next)) break;
      }
      const next = chunk.indexOf(LF, end) + 1;
      if (next === 0) break;
      end = next;
    }
    if (end > 0) {
      const at = breakBefore(chunk, from, end);
      sink.update(chunk.subarray(from, at), chunk.subarray(at, end));
      isStart = true;
      return end;
    }
    // A piece of a line. What may be its line break waits for the rest of it.
    let to = breakBefore(chunk, from, chunk.length);
    if (isDone) {
      sink.update(chunk.subarray(from, to), LINE_FEED);
      isStart = true;
      return chunk.length;
    }
    if (chunk.length - to > MAX_LINE) {
      sink.takeEndlessBreak?.();
      to = chunk.length;
    }
    if (to > from) {
      sink.update(chunk.subarray(from, to), NONE);
      isStart = false;
    }
    return to;
  };

  try {
    while (!isDone) {
      const { done, value } = await stream.read();
      isDone = done;
      const next = (value ?? NONE) as Bytes;
      if (chunk.length === 0) chunk = next;
      else if (next.length > 0) chunk = joined(chunk, next);
      let from = 0;
      while (from < chunk.length) {
        const to = await step(from);
        if (to === from) break;
        from = to;
      }
      chunk = chunk.subarray(from);
    }
    if (!isStart) reader.innermost().sink?.update(NONE, LINE_FEED);
    await reader.end();
  } finally {
    await stream.cancel().catch(() => undefined);
  }
}

/**
 * Parses a mail that is too large to be held as a whole, as it comes in. Each
 * attachment is decoded and stored with `keep`, one after the other, and a mark
 * takes its place. What is left has all the headers and boundaries as they were
 * written, and `parseMime` reads it as it does any mail. The parser is what
 * tells a file from a text here too, so the mail is read in one way only, and
 * within the parser's limits.
 *
 * What doesn't fit is left out, and the mail is `truncated`: text from
 * `keep.maxBodies` on, a file over `keep.maxFile`, and all that is behind more
 * parts, headers or nesting than the parser takes. Nothing of a file ever passes
 * for the whole of it.
 */
export async function parseLargeMime(
  mail: ReadableStream<Uint8Array>,
  keep: Keep,
): Promise<ParsedInbound> {
  const rest = new Rest(keep);
  await readRest(mail, rest);
  const { name, coded, files } = rest;
  const bytes = rest.copy().buffer;
  let parsed: ParsedInbound;
  try {
    parsed = await parseMime(bytes);
  } catch {
    // The mails in its text name too many people: then they are attachments.
    rest.truncated = true;
    parsed = await parseMime(bytes, { maxRfc822NestingDepth: 0 });
  }
  const attachments: ParsedAttachment[] = [];
  for (const a of rest.isHeadCut ? [] : parsed.attachments) {
    const text = latin1.decode(a.content);
    const stored = files.get(text.trimEnd());
    if (stored) {
      const content = new ArrayBuffer(0);
      attachments.push({ ...a, stored, size: stored.size, content });
    } else if (
      text.includes(name) ||
      text.includes(coded) ||
      (rest.isInnerCut && a.contentType === "message/rfc822")
    ) {
      // Left out, or a mail that turned out to be a file, and has files.
      rest.truncated = true;
    } else attachments.push(a);
  }
  const { malformedHeaders: _, ...read } = parsed;
  return {
    ...read,
    attachments,
    ...(rest.malformedHeaders ? { malformedHeaders: true as const } : {}),
    ...(rest.truncated ? { truncated: true } : {}),
  };
}

/**
 * Parses a mail of any size. Up to `keep.maxWhole` bytes it is read as a whole,
 * and what is larger with `parseLargeMime`, after a call of `onLarge`.
 */
export async function parseMail(
  mail: ReadableStream<Uint8Array>,
  keep: Keep,
  onLarge?: () => void,
): Promise<ParsedInbound> {
  const reader = mail.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let isDone = false;
  while (!isDone && size <= keep.maxWhole) {
    const { done, value } = await reader.read();
    isDone = done;
    if (value) {
      chunks.push(value);
      size += value.byteLength;
    }
  }
  if (isDone) {
    const all = new Uint8Array(size);
    for (let at = 0; chunks.length > 0; ) {
      const chunk = chunks.shift() as Uint8Array;
      all.set(chunk, at);
      at += chunk.byteLength;
    }
    return await parseMime(all.buffer);
  }
  onLarge?.();
  const rest = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const value = chunks.shift() ?? (await reader.read()).value;
      if (value) controller.enqueue(value);
      else controller.close();
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return await parseLargeMime(rest, keep);
}

/** In a function of its own, so that the parser it makes is gone at its end. */
async function readRest(
  mail: ReadableStream<Uint8Array>,
  rest: Rest,
): Promise<void> {
  const reader = new Reader(rest);
  try {
    await readAll(mail, reader);
  } catch (e) {
    if (!isEnough(e)) throw e;
    rest.truncated = true;
    reader.innermost().sink?.breakOff?.();
    rest.dropHead();
    // Others read the headers that are left out here.
    if (reader.isInHead) rest.isHeadCut = rest.malformedHeaders = true;
  }
}
