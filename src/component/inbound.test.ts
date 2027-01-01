/// <reference types="vite/client" />
import { readFileSync } from "node:fs";
import { isNonRetryableError, Workpool } from "@convex-dev/workpool";
import {
  createFunctionHandle,
  type FunctionReference,
  getFunctionName,
  makeFunctionReference,
} from "convex/server";
import { ConvexError } from "convex/values";
import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import appSchema from "../../test/app/schema.js";
import {
  receivedFailures,
  receivedInbound,
  resetScript,
  script,
} from "../../test/app/script.js";
import receivingEmail from "../../test/fixtures/resend/receiving-email.json";
import sesReceived from "../../test/fixtures/ses/received.json";
import { refuseFilesAsConvexDoes } from "../../test/storage.js";
import { createFakeAdapter, createFakeKeep } from "../adapters/fake.js";
import {
  resetAdaptersForTesting,
  setAdapterForTesting,
} from "../adapters/registry.js";
import { resendAdapter } from "../adapters/resend/index.js";
import { sesAdapter } from "../adapters/ses/index.js";
import { type Keep, MAX_WHOLE_MAIL, parseMail } from "../shared/largeMime.js";
import { readMessageIds } from "../shared/mailIds.js";
import { parseMime } from "../shared/mime.js";
import { sanitizeInboundHtml } from "../shared/sanitize.js";
import type {
  InboundFailedForApp,
  InboundForApp,
  InboundNotification,
  ParsedInbound,
  ResendCredentials,
  RuntimeConfig,
  SesCredentials,
  Verdicts,
} from "../shared/types.js";
import { register } from "../test.js";
import { api, internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import crons from "./crons.js";

// As it is, unless a test has it fail.
vi.mock("../shared/sanitize.js", { spy: true });
vi.mock("../shared/largeMime.js", { spy: true });

type RunMutation = (
  f: FunctionReference<"mutation", "public" | "internal">,
  args: object,
) => unknown;
/** How a call of the app's handler ended, as the queue says it. */
type HandlerEnd = {
  workId: string;
  context: { inboundId: string };
  result: object;
};
const mutations = vi.hoisted(() => ({
  /** Called for each mutation an action calls: `run` does what was asked for. */
  around: undefined as
    | ((name: string, run: () => unknown) => unknown)
    | undefined,
  /** Called in place of `handlerDone`, which `record` runs. */
  atHandlerEnd: undefined as
    | ((args: HandlerEnd, record: () => unknown) => unknown)
    | undefined,
}));
vi.mock("./_generated/server.js", async (importActual) => {
  const actual = await importActual<typeof import("./_generated/server.js")>();
  const wrapped = <T extends object>(ctx: T): T => {
    const { runMutation } = ctx as { runMutation: RunMutation };
    const runAround: RunMutation = (f, args) => {
      const run = () => runMutation(f, args);
      const { around } = mutations;
      return around ? around(getFunctionName(f), run) : run();
    };
    return { ...ctx, runMutation: runAround };
  };
  type Definition = {
    args?: { fields?: { context?: { fields?: object } } };
    handler: (ctx: object, args: object) => unknown;
  };
  return {
    ...actual,
    internalMutation: (f: Definition) => {
      const context = f.args?.fields?.context?.fields ?? {};
      // Its context is the row alone: `processed` is told the turn too.
      if (Object.keys(context).join() !== "inboundId") {
        return actual.internalMutation(f as never);
      }
      return actual.internalMutation({
        ...f,
        handler: (ctx: object, args: object) => {
          const record = () => f.handler(ctx, args);
          const { atHandlerEnd } = mutations;
          return atHandlerEnd
            ? atHandlerEnd(args as HandlerEnd, record)
            : record();
        },
      } as never);
    },
    internalAction: (f: Definition) =>
      actual.internalAction({
        ...f,
        handler: (ctx: object, args: object) => f.handler(wrapped(ctx), args),
      } as never),
  };
});

const appModules = import.meta.glob("../../test/app/**/*.*s");

const RESEND = {
  provider: "resend",
  apiKey: "re_secret_key",
  webhookSecret: "whsec_secret",
};

const fixture = (name: string): ArrayBuffer => {
  const buf = readFileSync(
    new URL(`../../test/fixtures/${name}`, import.meta.url),
  );
  return buf.buffer.slice(
    buf.byteOffset,
    buf.byteOffset + buf.byteLength,
  ) as ArrayBuffer;
};

const note = (
  providerId = "in1",
  over: Partial<InboundNotification> = {},
): InboundNotification => ({
  providerId,
  recipients: ["support@example.com"],
  location: { kind: "resend", emailId: `em-${providerId}` },
  ...over,
});

const mail = (over: Partial<ParsedInbound> = {}): ParsedInbound => ({
  messageId: "<m1@example.com>",
  references: [],
  from: { address: "bob@example.com", name: "Bob" },
  to: [{ address: "support@example.com" }],
  cc: [],
  replyTo: [],
  subject: "Hello",
  text: "hi",
  headers: [],
  attachments: [],
  ...over,
});

type Db = {
  query: (table: string) => { collect: () => Promise<unknown[]> };
  get: (id: string) => Promise<unknown>;
  system: {
    query: (table: "_storage") => { collect: () => Promise<unknown[]> };
  };
};

async function setup(
  opts: {
    onInbound?: boolean;
    onInboundFailed?: boolean;
    keepRawMime?: boolean;
    defaultTenant?: string;
    trustedAuthServIds?: string[];
    inboundFetchRate?: RuntimeConfig["inboundFetchRate"];
    transactionLimits?: boolean;
  } = {},
) {
  vi.useFakeTimers();
  resetScript();
  script.respond = () => RESEND;
  let parsed: InboundNotification[] = [];
  let inbound: ParsedInbound = mail();
  const fake = createFakeAdapter();
  fake.parseWebhook = () => ({ events: [], inbound: parsed, ignored: 0 });
  const fetches: InboundNotification[] = [];
  fake.fetchInbound = async (_creds, n) => {
    fetches.push(n);
    return inbound;
  };
  setAdapterForTesting("resend", fake);

  const t = convexTest({
    schema: appSchema,
    modules: appModules,
    transactionLimits: opts.transactionLimits ?? false,
  });
  const email = register(t);
  const handle = await t.run(
    async () =>
      await createFunctionHandle(
        makeFunctionReference<"action">("credentials:get"),
      ),
  );
  const onInboundHandle = opts.onInbound
    ? await t.run(
        async () =>
          await createFunctionHandle(
            makeFunctionReference<"mutation">("recorder:inbound"),
          ),
      )
    : undefined;
  const onInboundFailedHandle = opts.onInboundFailed
    ? await t.run(
        async () =>
          await createFunctionHandle(
            makeFunctionReference<"mutation">("recorder:inboundFailed"),
          ),
      )
    : undefined;
  const config: RuntimeConfig = {
    providers: ["resend"],
    sendVia: "resend",
    credentialsHandle: handle,
    onInboundHandle,
    onInboundFailedHandle,
    defaultTenant: opts.defaultTenant,
    trustedAuthServIds: opts.trustedAuthServIds,
    testMode: false,
    testAllowlist: [],
    adapterOptions: {},
    keepRawMime: opts.keepRawMime ?? false,
    inboundFetchRate: opts.inboundFetchRate,
  };
  const inComponent = async <R>(fn: (ctx: { db: Db; storage: unknown }) => R) =>
    await (
      t as unknown as {
        runInComponent: (path: string, f: typeof fn) => Promise<Awaited<R>>;
      }
    ).runInComponent("email", fn);
  const all = async <T>(table: string) =>
    (await inComponent((ctx) => ctx.db.query(table).collect())) as T[];
  const drain = () => t.finishAllScheduledFunctions(vi.runAllTimers);
  const notifyIn = async (
    tenant: string | undefined,
    ...notifications: InboundNotification[]
  ): Promise<void> => {
    parsed = notifications;
    await t.action(makeFunctionReference<"action">("webhook:hit"), {
      config,
      provider: "resend",
      request: { headers: {}, body: "{}", tenant },
    });
    await drain();
  };
  const notify = (...notifications: InboundNotification[]) =>
    notifyIn(undefined, ...notifications);
  /** Like `notify`, without draining: the caller decides how time moves. */
  const ingest = async (
    provider: "resend" | "ses",
    ...notifications: InboundNotification[]
  ): Promise<void> => {
    parsed = notifications;
    await t.action(makeFunctionReference<"action">("webhook:hit"), {
      config: { ...config, providers: ["resend", "ses"] },
      provider,
      request: { headers: {}, body: "{}" },
    });
  };
  const sendMessage = async (message: Record<string, unknown> = {}) => {
    const r = await t.run(async (ctx) =>
      ctx.runMutation(email.send.enqueue, {
        config,
        message: {
          from: "Example <support@example.com>",
          to: "bob@example.com",
          subject: "s",
          text: "t",
          ...message,
        },
      } as never),
    );
    await drain();
    return r.messageId as unknown as Id<"messages">;
  };
  const rows = async () => await all<Doc<"inbound">>("inbound");
  const messages = async () => await all<Doc<"messages">>("messages");
  const text = async (id: Id<"_storage"> | undefined) =>
    id === undefined
      ? undefined
      : await inComponent(async (ctx) => {
          const blob = await (
            ctx.storage as { get: (id: string) => Promise<Blob | null> }
          ).get(id);
          return blob?.text();
        });
  return {
    t,
    email,
    fake,
    config,
    fetches,
    notify,
    notifyIn,
    ingest,
    drain,
    sendMessage,
    rows,
    messages,
    text,
    inComponent,
    setMail: (m: ParsedInbound) => {
      inbound = m;
    },
    setFetch: (f: typeof fake.fetchInbound) => {
      fake.fetchInbound = f;
    },
  };
}

/** Undone after each test. */
let refusals: ReturnType<typeof refuseFilesAsConvexDoes> | undefined;
const refuseFiles = (...also: Parameters<typeof refuseFilesAsConvexDoes>) => {
  refusals?.mockRestore();
  refusals = refuseFilesAsConvexDoes(...also);
};

afterEach(() => {
  refusals?.mockRestore();
  mutations.around = undefined;
  mutations.atHandlerEnd = undefined;
  vi.useRealTimers();
  resetAdaptersForTesting();
  resetScript();
});

const last = () => receivedInbound[receivedInbound.length - 1] as InboundForApp;

describe("inbound pipeline", () => {
  test("inbound reaches onInbound with cleaned html and verdicts", async () => {
    const s = await setup({
      onInbound: true,
      trustedAuthServIds: ["mx.example"],
    });
    s.setMail(
      mail({
        html: '<p>hi</p><script>alert(1)</script><img src="https://x.io/y.png">',
        headers: [
          {
            name: "Authentication-Results",
            value: "mx.example; spf=pass; dkim=pass; dmarc=fail",
          },
          // A forged header deeper in the message must not win.
          { name: "Authentication-Results", value: "evil; spf=fail" },
          { name: "X-Other", value: "1" },
        ],
      }),
    );
    await s.notify(note());

    expect(receivedInbound).toHaveLength(1);
    const m = last();
    expect(m.provider).toBe("resend");
    expect(m.html).not.toContain("script");
    expect(m.html).toContain("<p>hi</p>");
    expect(m.hasRemoteImages).toBe(true);
    expect(m.bodyByReference).toBe(false);
    expect(m.text).toBe("hi");
    expect(m.verdicts).toEqual({ spf: "pass", dkim: "pass", dmarc: "fail" });
    expect(m.from).toEqual({ address: "bob@example.com", name: "Bob" });
    expect(m.to).toEqual([{ address: "support@example.com" }]);
    expect(m.headers.map((h) => h.name)).toContain("X-Other");

    const [row] = await s.rows();
    expect(row).toMatchObject({ state: "handled", provider: "resend" });
    const [msg] = await s.messages();
    expect(msg).toMatchObject({
      direction: "inbound",
      status: "received",
      rfcMessageId: "<m1@example.com>",
      verdictsSource: "authentication-results",
    });
    expect(row?.messageId).toBe(msg?._id);
    expect(m.messageId).toBe(msg?._id);
    // Credentials for the fetch came from the app, for the row's tenant.
    expect(script.calls).toContainEqual({
      provider: "resend",
      tenant: null,
      purpose: "fetchInbound",
    });
  });

  test("notification verdicts win over the headers", async () => {
    const s = await setup({ onInbound: true, trustedAuthServIds: ["mx"] });
    s.setMail(
      mail({
        headers: [{ name: "Authentication-Results", value: "mx; spf=fail" }],
      }),
    );
    await s.notify(note("in1", { verdicts: { spf: "pass", dkim: "none" } }));
    expect(last().verdicts).toEqual({ spf: "pass", dkim: "none" });
    expect((await s.messages())[0]?.verdictsSource).toBe("provider");
  });

  test("verdicts the fetch returns beat a trusted header", async () => {
    const s = await setup({ onInbound: true, trustedAuthServIds: ["mx"] });
    s.setMail(
      mail({
        verdicts: { spf: "pass", dmarc: "pass" },
        headers: [{ name: "Authentication-Results", value: "mx; spf=fail" }],
      }),
    );
    await s.notify(note());
    expect(last().verdicts).toEqual({ spf: "pass", dmarc: "pass" });
    expect((await s.messages())[0]?.verdictsSource).toBe("provider");
  });

  test("notification verdicts still beat verdicts from the fetch", async () => {
    const s = await setup({ onInbound: true });
    s.setMail(mail({ verdicts: { spf: "pass", dkim: "pass" } }));
    await s.notify(note("in1", { verdicts: { spf: "fail" } }));
    expect(last().verdicts).toEqual({ spf: "fail" });
  });

  test("only the topmost Authentication-Results header is considered", async () => {
    const s = await setup({
      onInbound: true,
      trustedAuthServIds: [" mx.good ", ""],
    });
    s.setMail(
      mail({
        headers: [
          { name: "Authentication-Results", value: "evil.example; spf=pass" },
          { name: "Authentication-Results", value: "mx.good; dkim=pass" },
        ],
      }),
    );
    await s.notify(note());
    // The forged topmost header is untrusted: nothing below it is used.
    expect(last().verdicts).toEqual({});
    expect((await s.messages())[0]?.verdictsSource).toBeUndefined();
  });

  test("a trusted topmost header (entries trimmed) gives verdicts", async () => {
    const s = await setup({
      onInbound: true,
      trustedAuthServIds: [" mx.good ", ""],
    });
    s.setMail(
      mail({
        headers: [
          { name: "Authentication-Results", value: "mx.good; dkim=pass" },
        ],
      }),
    );
    await s.notify(note());
    expect(last().verdicts).toEqual({ dkim: "pass" });
    expect((await s.messages())[0]?.verdictsSource).toBe(
      "authentication-results",
    );
  });

  test("no trusted authserv-id configured means no header verdicts", async () => {
    const s = await setup({ onInbound: true });
    s.setMail(
      mail({
        headers: [{ name: "Authentication-Results", value: "mx; spf=pass" }],
      }),
    );
    await s.notify(note());
    expect(last().verdicts).toEqual({});
    expect((await s.messages())[0]?.verdictsSource).toBeUndefined();
  });

  test("an explicit empty provider verdicts object is authoritative", async () => {
    const s = await setup({ onInbound: true, trustedAuthServIds: ["mx"] });
    s.setMail(
      mail({
        headers: [{ name: "Authentication-Results", value: "mx; spf=pass" }],
      }),
    );
    await s.notify(note("in1", { verdicts: {} }));
    expect(last().verdicts).toEqual({});
    expect((await s.messages())[0]?.verdictsSource).toBe("provider");
  });

  test("an empty or unparseable From is still stored and handed over", async () => {
    const s = await setup({ onInbound: true });
    s.setMail(mail({ from: { address: "" }, messageId: undefined }));
    await s.notify(note());
    expect(receivedInbound).toHaveLength(1);
    expect(last().from).toEqual({ address: "" });
    const [row] = await s.rows();
    const [msg] = await s.messages();
    // No Message-ID: a placeholder keyed by the inbound row.
    expect(msg?.rfcMessageId).toBe(
      `<inbound-${row?._id}@convex-email.invalid>`,
    );
  });

  test("duplicate inbound notification processes once", async () => {
    const s = await setup({ onInbound: true });
    await s.notify(note());
    await s.notify(note());
    expect(s.fetches).toHaveLength(1);
    expect(receivedInbound).toHaveLength(1);
    expect(await s.rows()).toHaveLength(1);
    expect(await s.messages()).toHaveLength(1);
  });

  test("same Message-ID from a second notification is not stored twice", async () => {
    const s = await setup({ onInbound: true });
    await s.notify(note("in1"));
    await s.notify(note("in2"));
    expect(receivedInbound).toHaveLength(1);
    const messages = await s.messages();
    expect(messages).toHaveLength(1);
    const rows = await s.rows();
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.state)).toEqual(["handled", "handled"]);
    expect(rows[1]?.messageId).toBe(messages[0]?._id);
    // The message records the row that created it, never the duplicate.
    expect(messages[0]?.inboundId).toBe(rows[0]?._id);
  });

  test("a copy of our own outbound mail looping back is not a duplicate", async () => {
    const s = await setup({ onInbound: true });
    const outId = await s.sendMessage();
    const [out] = await s.messages();
    expect(out?._id).toBe(outId);
    s.setMail(mail({ messageId: out?.rfcMessageId }));
    await s.notify(note());
    expect(receivedInbound).toHaveLength(1);
    const messages = await s.messages();
    expect(messages.map((m) => m.direction).sort()).toEqual([
      "inbound",
      "outbound",
    ]);
  });

  test("the same Message-ID in another tenant is its own message", async () => {
    const s = await setup({ onInbound: true });
    await s.notify(note("in1"));
    // A second tenant's route for the same mail.
    s.fake.parseWebhook = () => ({
      events: [],
      inbound: [note("in1")],
      ignored: 0,
    });
    await s.t.action(makeFunctionReference<"action">("webhook:hit"), {
      config: s.config,
      provider: "resend",
      request: { headers: {}, body: "{}", tenant: "t2" },
    });
    await s.drain();
    expect(receivedInbound).toHaveLength(2);
    const tenants = (await s.messages()).map((m) => m.tenant);
    expect(tenants).toHaveLength(2);
    expect(tenants).toContain("t2");
    expect(tenants).toContain(undefined);
  });

  test("reply to our message threads to it and carries its tags", async () => {
    const s = await setup({ onInbound: true });
    const outId = await s.sendMessage({ tags: { ticketId: "t9" } });
    const [out] = await s.messages();
    s.setMail(
      mail({
        messageId: "<r1@example.com>",
        inReplyTo: out?.rfcMessageId,
        references: [out?.rfcMessageId as string],
      }),
    );
    await s.notify(note());
    const m = last();
    expect(m.threadId).toBe(out?.threadId);
    expect(m.parent).toEqual({
      messageId: outId,
      threadId: out?.threadId,
      tags: { ticketId: "t9" },
      senderWasRecipient: true,
    });
  });

  test("a reply to an inbound message joins its thread without a parent", async () => {
    const s = await setup({ onInbound: true });
    s.setMail(mail({ messageId: "<a@x>" }));
    await s.notify(note("in1"));
    const first = last();
    s.setMail(
      mail({
        messageId: "<b@x>",
        inReplyTo: "<a@x>",
        references: ["<a@x>"],
      }),
    );
    await s.notify(note("in2"));
    expect(last().threadId).toBe(first.threadId);
    expect(last().parent).toBeUndefined();
  });

  test("a parent from another thread is never paired with this one", async () => {
    const s = await setup({ onInbound: true });
    await s.sendMessage({ to: "mallory@x.io" });
    const [p] = await s.messages();
    s.setMail(mail({ messageId: "<v@y>", from: { address: "alice@y.io" } }));
    await s.notify(note("in1"));
    const victim = last();
    expect(victim.threadId).not.toBe(p?.threadId);
    s.setMail(
      mail({
        messageId: "<m@x>",
        from: { address: "mallory@x.io" },
        inReplyTo: "<v@y>",
        references: [p?.rfcMessageId as string, "<v@y>"],
      }),
    );
    await s.notify(note("in2"));
    expect(last().threadId).toBe(victim.threadId);
    expect(last().parent).toBeUndefined();
  });

  test("the parent is the nearest outbound message in the filed thread", async () => {
    const s = await setup({ onInbound: true });
    const p1Id = await s.sendMessage({ to: "bob@example.com" });
    s.setMail(mail({ messageId: "<a@y>", from: { address: "alice@y.io" } }));
    await s.notify(note("in1"));
    const p2Id = await s.sendMessage({
      to: "bob@example.com",
      inReplyTo: last().messageId,
    });
    const all = await s.messages();
    const p1 = all.find((m) => m._id === p1Id);
    const p2 = all.find((m) => m._id === p2Id);
    expect(p2?.threadId).toBe(last().threadId);
    expect(p1?.threadId).not.toBe(p2?.threadId);
    s.setMail(
      mail({
        messageId: "<r@x>",
        inReplyTo: p2?.rfcMessageId,
        references: [p1?.rfcMessageId as string, p2?.rfcMessageId as string],
      }),
    );
    await s.notify(note("in2"));
    expect(last().threadId).toBe(p2?.threadId);
    expect(last().parent?.messageId).toBe(p2Id);
    expect(last().parent?.threadId).toBe(p2?.threadId);
  });

  test("a nearer cited outbound message in another thread is skipped", async () => {
    const s = await setup({ onInbound: true });
    const p1Id = await s.sendMessage({ to: "bob@example.com" });
    s.setMail(mail({ messageId: "<a@y>", from: { address: "alice@y.io" } }));
    await s.notify(note("in1"));
    const aId = last().messageId;
    const aThread = last().threadId;
    const p2Id = await s.sendMessage({
      to: "bob@example.com",
      inReplyTo: aId,
    });
    const all = await s.messages();
    const p1 = all.find((m) => m._id === p1Id);
    const p2 = all.find((m) => m._id === p2Id);
    expect(p2?.threadId).toBe(aThread);
    expect(p1?.threadId).not.toBe(aThread);
    // Candidate order is In-Reply-To, then References last-first: P1 is nearer
    // than P2 here, but sits in another thread and must be skipped.
    s.setMail(
      mail({
        messageId: "<r@x>",
        inReplyTo: "<a@y>",
        references: [
          "<a@y>",
          p2?.rfcMessageId as string,
          p1?.rfcMessageId as string,
        ],
      }),
    );
    await s.notify(note("in2"));
    expect(last().threadId).toBe(aThread);
    expect(last().parent?.messageId).toBe(p2Id);
  });

  test("a reply to its own follow-up still names our message as parent", async () => {
    const s = await setup({ onInbound: true });
    const pId = await s.sendMessage({ to: "bob@example.com" });
    const [p] = await s.messages();
    s.setMail(
      mail({
        messageId: "<f@x>",
        inReplyTo: p?.rfcMessageId,
        references: [p?.rfcMessageId as string],
      }),
    );
    await s.notify(note("in1"));
    s.setMail(
      mail({
        messageId: "<g@x>",
        inReplyTo: "<f@x>",
        references: [p?.rfcMessageId as string, "<f@x>"],
      }),
    );
    await s.notify(note("in2"));
    expect(last().parent?.messageId).toBe(pId);
    expect(last().parent?.threadId).toBe(last().threadId);
    expect(last().parent?.senderWasRecipient).toBe(true);
  });

  test("an unknown parent starts a thread from the References root", async () => {
    const s = await setup({ onInbound: true });
    s.setMail(
      mail({
        messageId: "<c@x>",
        inReplyTo: "<mid@x>",
        references: ["<root@x>", "<mid@x>"],
      }),
    );
    await s.notify(note());
    expect(last().threadId).toBe("<root@x>");
  });

  test("the app's note is kept on the row, after any note of ours", async () => {
    const s = await setup({ onInbound: true });
    script.onInbound = () => ({ handled: false, note: "looks like spam" });
    await s.notify(note());
    const [row] = await s.rows();
    expect(row).toMatchObject({
      state: "unhandled",
      appNote: "looks like spam",
    });
    const listed = await s.t.query(s.email.inbound.listUnhandled, {
      limit: 10,
    });
    expect(listed[0]?.appNote).toBe("looks like spam");

    // A handled message keeps its note too, joined to the component's own.
    script.onInbound = () => ({ handled: true, note: "x".repeat(2000) });
    s.setMail(mail({ subject: "different content" }));
    await s.notify(note("in2"));
    const second = (await s.rows())[1];
    expect(second?.state).toBe("handled");
    expect(second?.appNote?.startsWith("Message-ID reused")).toBe(true);
    expect(second?.appNote?.length).toBeLessThanOrEqual(500);
  });

  test("unhandled is kept: { handled: false }", async () => {
    const s = await setup({ onInbound: true });
    script.onInbound = () => ({ handled: false });
    await s.notify(note());
    const [row] = await s.rows();
    expect(row?.state).toBe("unhandled");
    const listed = await s.t.query(s.email.inbound.listUnhandled, {
      limit: 10,
    });
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      id: row?._id,
      state: "unhandled",
      subject: "Hello",
    });
  });

  test("onInbound gets the stored delivery recipients, lower-cased and de-duplicated", async () => {
    const s = await setup({ onInbound: true });
    s.setMail(mail({ to: [{ address: "someone@else.io" }] }));
    await s.notify(
      note("in1", {
        recipients: ["Team@Example.com", "team@example.com", "bcc@example.com"],
      }),
    );
    expect(last().deliveredTo).toEqual(["team@example.com", "bcc@example.com"]);
  });

  test("deliveredTo is capped like To and Cc, and drops overlong addresses", async () => {
    const s = await setup({ onInbound: true });
    const many = Array.from({ length: 600 }, (_, i) => `u${i}@example.com`);
    await s.notify(
      note("in1", {
        recipients: [`${"x".repeat(400)}@example.com`, ...many],
      }),
    );
    expect(last().deliveredTo).toHaveLength(500);
    expect(last().deliveredTo?.[0]).toBe("u0@example.com");
    expect(last().deliveredToCut).toBe(true);
  });

  const long = `${"x".repeat(400)}@example.com`;
  const people = (n: number) =>
    Array.from({ length: n }, (_, i) => `u${i}@example.com`);
  test.each<[string, string[], true | undefined]>([
    ["one is too long", ["a@example.com", long], true],
    ["there are more than 500", people(501), true],
    ["all fit", [...people(500), "U1@example.com", " "], undefined],
  ])("deliveredToCut says whether one is missing: %s", async (_, to, cut) => {
    const s = await setup({ onInbound: true });
    await s.notify(note("in1", { recipients: to }));
    expect(last().deliveredToCut).toBe(cut);
    // It isn't the mail that was cut.
    expect(last()).not.toHaveProperty("truncated");
  });

  test.each(["to", "cc"])("a cut %s is marked truncated", async (field) => {
    const s = await setup({ onInbound: true });
    for (const [i, list] of [people(501), [long], people(500)].entries()) {
      const addresses = list.map((address) => ({ address }));
      s.setMail(mail({ messageId: `<m${i}@x>`, [field]: addresses }));
      await s.notify(note(`in${i}`));
      expect(last().truncated).toBe(i < 2 ? true : undefined);
      expect(last()).not.toHaveProperty("deliveredToCut");
    }
  });

  test("a handler failure is kept as one line, with urls hidden", async () => {
    const s = await setup({ onInbound: true });
    script.onInbound = () => {
      throw new Error(
        "handler broke at https://app.io/hook?token=abc\nsecond line",
      );
    };
    await s.notify(note());
    const [row] = await s.rows();
    expect(row?.state).toBe("unhandled");
    expect(row?.appNote).toContain("handler broke at [url]");
    expect(row?.appNote).not.toContain("\n");
    expect(row?.appNote).not.toContain("token=abc");
  });

  test("a handler failure leaves its call with the message as data", async () => {
    // Convex puts `Uncaught Error: ` before the message of an error that
    // leaves a function, the test runtime does not. Its own refusals came
    // without it when the queue called the handler itself, so the call passes
    // the message on as data, which stays as it is.
    const s = await setup({ onInbound: true });
    await s.notify(note());
    // Internal, so not among the references an app has.
    const { callHandler } = s.email.inbound as unknown as {
      callHandler: FunctionReference<"mutation", "internal">;
    };
    const call = () =>
      s.t.mutation(callHandler, {
        handler: s.config.onInboundHandle,
        forApp: last(),
        rfcMessageId: "<m1@example.com>",
        contentHash: "hash",
        replyTo: [],
        references: [],
        hasHtml: false,
      });
    const refusal = "Function execution timed out (maximum duration: 1s)";
    script.onInbound = () => {
      throw new Error(refusal);
    };
    const refused = await call().catch((e: unknown) => e);
    expect(isNonRetryableError(refused)).toBe(true);
    expect(refused).toMatchObject({ data: { message: refusal } });
    // The app's own ConvexError passes as it is.
    script.onInbound = () => {
      throw new ConvexError({ code: "nope" });
    };
    const thrown = await call().catch((e: unknown) => e);
    expect(isNonRetryableError(thrown)).toBe(false);
    expect(thrown).toMatchObject({ data: { code: "nope" } });
  });

  test("unhandled is kept: a throwing handler, then retry calls it again", async () => {
    const s = await setup({ onInbound: true });
    script.onInbound = () => {
      throw new Error(`handler broke ${"x".repeat(800)}`);
    };
    await s.notify(note());
    const [row] = await s.rows();
    expect(row?.state).toBe("unhandled");
    expect(row?.appNote).toContain("handler broke");
    expect((row?.appNote ?? "").length).toBeLessThanOrEqual(500);
    expect(receivedInbound).toHaveLength(1);

    script.onInbound = () => ({ handled: true });
    await s.t.action(s.email.inbound.retry, { id: row?._id as string });
    await s.drain();
    expect(receivedInbound).toHaveLength(2);
    expect(last().deliveredTo).toEqual(["support@example.com"]);
    // The message was not fetched or stored again.
    expect(s.fetches).toHaveLength(1);
    expect(await s.messages()).toHaveLength(1);
    expect((await s.rows())[0]).toMatchObject({ state: "handled" });
    expect(
      await s.t.query(s.email.inbound.listUnhandled, { limit: 10 }),
    ).toHaveLength(0);
  });

  test("no handler configured keeps the message unhandled", async () => {
    const s = await setup();
    await s.notify(note());
    const [row] = await s.rows();
    expect(row?.state).toBe("unhandled");
    expect(row?.messageId).toBeDefined();
    expect(row?.appNote).toContain("no onInbound handler");
  });

  test("fetch failure is recorded, without credentials, and retried", async () => {
    const s = await setup({ onInbound: true });
    let fetchCalls = 0;
    s.setFetch(async () => {
      fetchCalls += 1;
      throw new Error("provider said no to re_secret_key");
    });
    await s.notify(note());
    const [row] = await s.rows();
    expect(row?.state).toBe("failed");
    expect(row?.failure).toContain("provider said no");
    expect(row?.failure).not.toContain("re_secret_key");
    expect(row?.messageId).toBeUndefined();
    // Initial attempt plus three scheduled ones.
    expect(row?.attempts).toBe(3);
    expect(fetchCalls).toBe(4);
    const listed = await s.t.query(s.email.inbound.listUnhandled, {
      limit: 10,
    });
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ state: "failed" });
    expect(receivedInbound).toHaveLength(0);

    s.setFetch(async () => mail());
    await s.t.action(s.email.inbound.retry, { id: row?._id as string });
    await s.drain();
    expect((await s.rows())[0]).toMatchObject({ state: "handled" });
    expect((await s.rows())[0]?.failure).toBeUndefined();
    expect(receivedInbound).toHaveLength(1);
  });

  test("a Resend message over the size cap ends failed after the scheduled retries", async () => {
    const s = await setup({ onInbound: true });
    const MiB = 1024 * 1024;
    const chunk = new Uint8Array(MiB).fill(0x61);
    let fetchCalls = 0;
    let pulled = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url !== "https://api.resend.com/emails/receiving/em-in1") {
          throw new Error(`unexpected fetch ${url}`);
        }
        fetchCalls += 1;
        // 16 MiB with no length declared: only a capped read stops early.
        let sent = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += 1;
            sent += 1;
            if (sent > 16) controller.close();
            else controller.enqueue(chunk);
          },
        });
        return new Response(body, { status: 200 });
      }),
    );
    s.setFetch((creds, n, keep) =>
      resendAdapter.fetchInbound(
        creds as unknown as ResendCredentials,
        n,
        keep,
      ),
    );
    await s.notify(note());
    const [row] = await s.rows();
    expect(row?.state).toBe("failed");
    expect(row?.failure).toBe("Resend inbound message exceeds the size limit");
    expect(row?.messageId).toBeUndefined();
    // The initial attempt plus the three scheduled ones, then it stops.
    expect(row?.attempts).toBe(3);
    expect(fetchCalls).toBe(4);
    // Each attempt stops reading at the cap (10 MiB, plus the chunk read
    // within the stream's high-water mark).
    expect(pulled).toBeLessThanOrEqual(4 * 12);
    expect(await s.messages()).toHaveLength(0);
    expect(receivedInbound).toHaveLength(0);
    const listed = await s.t.query(s.email.inbound.listUnhandled, {
      limit: 10,
    });
    expect(listed).toEqual([
      expect.objectContaining({
        state: "failed",
        failure: "Resend inbound message exceeds the size limit",
      }),
    ]);
  });

  test("a credentials failure leaves only our own text", async () => {
    const s = await setup({ onInbound: true });
    script.respond = (call) => {
      if (call.purpose === "fetchInbound") {
        throw new Error("vault said re_secret_key");
      }
      return RESEND;
    };
    await s.notify(note());
    const [row] = await s.rows();
    expect(row?.state).toBe("failed");
    expect(row?.failure).toBe("credentials callback failed");
  });

  test("large inbound body is passed by reference", async () => {
    const s = await setup({ onInbound: true });
    const html = `<p>${"a".repeat(2 * 1024 * 1024)}</p>`;
    s.setMail(mail({ html }));
    await s.notify(note());
    const m = last();
    expect(m.bodyByReference).toBe(true);
    expect(m.text).toBeUndefined();
    expect(m.html).toBeUndefined();
    const [msg] = await s.messages();
    expect(await s.text(msg?.htmlStorageId)).toBe(html);
    expect(await s.text(msg?.textStorageId)).toBe("hi");

    // A retry of a large message is by reference as well.
    script.onInbound = () => ({ handled: false });
    const [row] = await s.rows();
    await s.t.action(s.email.inbound.retry, { id: row?._id as string });
    await s.drain();
    expect(receivedInbound).toHaveLength(1);
  });

  test("a body of exactly 256 KiB stays inline, also on retry", async () => {
    const s = await setup({ onInbound: true });
    const text = "a".repeat(256 * 1024);
    script.onInbound = () => ({ handled: false });
    s.setMail(mail({ text }));
    await s.notify(note());
    expect(last().bodyByReference).toBe(false);
    expect(last().text).toBe(text);
    const [row] = await s.rows();
    await s.t.action(s.email.inbound.retry, { id: row?._id as string });
    await s.drain();
    expect(receivedInbound).toHaveLength(2);
    expect(last().bodyByReference).toBe(false);
    expect(last().text).toBe(text);
  });

  test("one byte over 256 KiB goes by reference", async () => {
    const s = await setup({ onInbound: true });
    s.setMail(mail({ text: "a".repeat(256 * 1024 + 1) }));
    await s.notify(note());
    expect(last().bodyByReference).toBe(true);
    expect(last().text).toBeUndefined();
  });

  test("small bodies stay inline on retry", async () => {
    const s = await setup({ onInbound: true });
    script.onInbound = () => ({ handled: false });
    await s.notify(note());
    const [row] = await s.rows();
    await s.t.action(s.email.inbound.retry, { id: row?._id as string });
    await s.drain();
    expect(receivedInbound).toHaveLength(2);
    expect(last().text).toBe("hi");
    expect(last().bodyByReference).toBe(false);
  });

  test("attachments go to storage with their metadata", async () => {
    const s = await setup({ onInbound: true });
    s.setMail(
      mail({
        attachments: [
          {
            filename: "a.txt",
            contentType: "text/plain",
            size: 5,
            contentId: "cid1",
            disposition: "inline",
            content: new TextEncoder().encode("hello").buffer as ArrayBuffer,
          },
        ],
      }),
    );
    await s.notify(note());
    const [att] = await s.inComponent((ctx) =>
      ctx.db.query("attachments").collect(),
    );
    const a = att as Doc<"attachments">;
    expect(a).toMatchObject({
      filename: "a.txt",
      contentType: "text/plain",
      size: 5,
      contentId: "cid1",
      disposition: "inline",
    });
    expect(await s.text(a.storageId)).toBe("hello");
    expect(last().attachments).toEqual([
      { id: a._id, filename: "a.txt", contentType: "text/plain", size: 5 },
    ]);
  });
});

describe("hardening", () => {
  const NO_MEMORY =
    "JavaScript execution ran out of memory (maximum memory usage: 64 MB)";
  const NO_TIME = "Function execution timed out (maximum duration: 600s)";
  const NO_WAIT = "Hit maximum total syscall duration (maximum duration: 600s)";
  const CONVEX_FAILED = "Your request couldn't be completed. Try again later.";
  const SIGNED = "GET https://cdn.example/a?sig=abc\n    at x";

  /** A row whose run was ended, or threw, with no word of its own. */
  const died = async (
    s: Awaited<ReturnType<typeof setup>>,
    error: string,
    rerun?: "whole" | "withoutHtml",
  ) => {
    await s.notify(); // The component has the app's config from a first call.
    const id = await s.inComponent(async (ctx) =>
      (
        ctx.db as unknown as {
          insert: (t: string, d: object) => Promise<string>;
        }
      ).insert("inbound", {
        provider: "resend",
        providerId: "crash",
        notification: note("crash"),
        state: "received",
      }),
    );
    await s.t.run(async (ctx) => {
      await ctx.runMutation(
        (s.email as unknown as { inbound: { processed: never } }).inbound
          .processed,
        {
          workId: "w",
          context: { inboundId: id, rerun },
          result: { kind: "failed", error },
        } as never,
      );
    });
    await s.drain();
    return (await s.rows()).find((r) => r._id === id);
  };

  test.each([
    ["an ordinary run", SIGNED, "whole"],
    ["one without HTML", SIGNED, "withoutHtml"],
    ["one without HTML, again for memory", NO_MEMORY, "withoutHtml"],
  ] as const)(
    "a run that fails after %s is the last",
    async (_, error, rerun) => {
      const s = await setup();
      const row = await died(s, error, rerun);
      expect(row).toMatchObject({ state: "failed" });
      expect(s.fetches).toHaveLength(0);
    },
  );

  test("a crashed inbound run stores one line with no signed url", async () => {
    const s = await setup();
    const row = await died(s, SIGNED, "whole");
    expect(row).toMatchObject({ state: "failed", failure: "GET [url]" });
  });

  test.each([
    ["for a reason of its own", SIGNED],
    ["with nothing said of why", "Server Error"],
    ["when the backend was restarted", "Transient error while running action"],
    ["with no message", ""],
    ["when Convex was at fault", CONVEX_FAILED],
    ["and was lost", "Scheduled job not found"],
  ])("a mail whose run failed %s arrives whole", async (_, error) => {
    const s = await setup({ onInbound: true });
    s.setMail(mail({ html: "<p>hi</p>" }));
    expect(await died(s, error)).toMatchObject({ state: "handled" });
    expect(last()).toMatchObject({ html: "<p>hi</p>" });
    expect(last()).not.toHaveProperty("truncated");
  });

  test.each([
    ["took too much memory", NO_MEMORY, undefined],
    ["took too much time", NO_TIME, undefined],
    ["waited too long for others", NO_WAIT, undefined],
    ["took too much the second time", NO_MEMORY, "whole"],
    ["ended twice with nothing said of why", "Server Error", "whole"],
    ["ended twice with no message", "", "whole"],
    ["ended twice when Convex was at fault", CONVEX_FAILED, "whole"],
    ["was lost twice", "Scheduled job not found", "whole"],
  ] as const)(
    "a mail whose run %s arrives without its HTML, and says so",
    async (_, error, rerun) => {
      const s = await setup({ onInbound: true });
      s.setMail(mail({ html: "<p>hi</p>" }));
      expect(await died(s, error, rerun)).toMatchObject({ state: "handled" });
      expect(receivedInbound).toHaveLength(1);
      expect(last()).toMatchObject({ text: "hi", truncated: true });
      expect(last()).not.toHaveProperty("html");
    },
  );

  test("one that comes again with its HTML is no copy of it, but has its key", async () => {
    const s = await setup({ onInbound: true });
    s.setMail(mail({ html: "<p>hi</p>" }));
    await died(s, NO_MEMORY);
    const { mailKey, html } = last();
    expect(html).toBeUndefined();
    await s.notify(note("again"));
    expect(receivedInbound).toHaveLength(2);
    expect(last()).toMatchObject({ html: "<p>hi</p>", mailKey });
    expect(last()).not.toHaveProperty("copies");
  });

  test("one that comes again with its HTML is no repeat of it, cut or not", async () => {
    const s = await setup({ onInbound: true });
    // Something else in it is cut too, so both are `truncated`.
    s.setMail(mail({ html: "<p>hi</p>", subject: "x".repeat(3000) }));
    await died(s, NO_MEMORY);
    const { mailKey } = last();
    expect(last()).not.toHaveProperty("html");
    await s.notify(note("again"));
    expect(receivedInbound).toHaveLength(2);
    expect(last()).toMatchObject({
      html: "<p>hi</p>",
      truncated: true,
      mailKey,
    });
    expect(last()).not.toHaveProperty("copies");
    // From here on it is known, also when it comes once more without.
    await s.notify(note("and-again"));
    expect((await s.rows()).at(-1)?.appNote).toMatch(/^duplicate/);
    expect(receivedInbound).toHaveLength(2);
  });

  test("nor is one whose HTML is too large to come inline", async () => {
    const s = await setup({ onInbound: true });
    s.setMail(
      mail({
        html: `<p>${"hi ".repeat(100_000)}</p>`,
        subject: "x".repeat(3000),
      }),
    );
    await died(s, NO_MEMORY);
    await s.notify(note("again"));
    expect(receivedInbound).toHaveLength(2);
    expect(last().bodyByReference).toBe(true);
    expect(last()).not.toHaveProperty("copies");
  });

  test("once cleaned up, one with its HTML still counts", async () => {
    const s = await setup({ onInbound: true });
    s.setMail(mail({ html: "<p>hi</p>" }));
    await s.notify(note());
    await s.inComponent(async (ctx) => {
      const [m] = (await ctx.db
        .query("messages")
        .collect()) as Doc<"messages">[];
      await (
        ctx.db as unknown as {
          patch: (id: string, doc: object) => Promise<void>;
        }
      ).patch(m?._id as string, {
        htmlStorageId: undefined,
        textStorageId: undefined,
        bodiesPurgedAt: 1,
      });
    });
    await s.notify(note("again"));
    expect(receivedInbound).toHaveLength(1);
  });

  test("one whose next fetch fails for now still arrives without its HTML", async () => {
    const s = await setup({ onInbound: true });
    let fails = 1;
    s.setFetch(async () => {
      if (fails-- > 0) throw new Error("the provider is away");
      return mail({ html: "<p>hi</p>" });
    });
    const row = await died(s, NO_MEMORY);
    expect(row).toMatchObject({ state: "handled" });
    expect(last()).toMatchObject({ text: "hi", truncated: true });
    expect(last()).not.toHaveProperty("html");
  });

  test("a mail with HTML that is too deep says that tags were left out", async () => {
    const s = await setup({ onInbound: true });
    const html = `${"<b>".repeat(1024)}<a href="https://x.example">x</a>`;
    s.setMail(mail({ html }));
    await s.notify(note());
    expect(last()).toMatchObject({ truncated: true });
    expect(last().html).toMatch(/^<b>.*x/);
  });

  test("so does one without a text part, with the text of the first of its HTML", async () => {
    const s = await setup({ onInbound: true });
    const html = `<p>hi</p>${" ".repeat(256 * 1024)}more`;
    s.setMail(mail({ text: undefined, html }));
    expect(await died(s, NO_MEMORY)).toMatchObject({ state: "handled" });
    expect(last()).toMatchObject({
      text: "hi",
      textFromHtml: true,
      truncated: true,
    });
  });

  test("a mail without HTML whose run was cut short arrives whole", async () => {
    const s = await setup({ onInbound: true });
    expect(await died(s, NO_MEMORY)).toMatchObject({ state: "handled" });
    expect(last()).toMatchObject({ text: "hi" });
    expect(last()).not.toHaveProperty("truncated");
  });

  test("a mail whose HTML can't be cleaned arrives without it, and says so", async () => {
    const s = await setup({ onInbound: true });
    vi.mocked(sanitizeInboundHtml).mockImplementationOnce(() => {
      throw new RangeError("Invalid string length");
    });
    s.setMail(mail({ text: undefined, html: "<p>hi</p><script>x</script>" }));
    await s.notify(note());
    expect(s.fetches).toHaveLength(1);
    expect(last()).toMatchObject({
      text: "hi",
      textFromHtml: true,
      truncated: true,
    });
    expect(last()).not.toHaveProperty("html");
    const [message] = await s.messages();
    expect(message?.htmlStorageId).toBeUndefined();
  });

  test("hostile sender-controlled fields are bounded, stored and delivered", async () => {
    const s = await setup({ onInbound: true });
    const many = <T>(n: number, f: (i: number) => T) =>
      Array.from({ length: n }, (_, i) => f(i));
    s.setMail(
      mail({
        messageId: `<${"m".repeat(2048)}@x>`,
        inReplyTo: `<${"r".repeat(600)}@x>`,
        references: many(10_000, (i) => `<ref${i}@x>`),
        subject: "s".repeat(5000),
        to: many(900, (i) => ({ address: `u${i}@x.io` })),
        headers: many(300, (i) => ({
          name: `X-H${i}`,
          value: "v".repeat(1000),
        })),
      }),
    );
    await s.notify(note());
    const [row] = await s.rows();
    expect(row?.state).toBe("handled");
    const m = last();
    expect(m.subject).toHaveLength(2000);
    expect(m.to).toHaveLength(500);
    expect(m.headers.length).toBeLessThanOrEqual(200);
    expect(
      m.headers.reduce((n, h) => n + h.name.length + h.value.length, 0),
    ).toBeLessThanOrEqual(64 * 1024);
    const [msg] = await s.messages();
    expect(msg?.references).toHaveLength(50);
    expect(msg?.references[49]).toBe("<ref9999@x>");
    expect(msg?.inReplyTo).toBeUndefined();
    expect(msg?.rfcMessageId).toBe(
      `<inbound-${row?._id}@convex-email.invalid>`,
    );
    expect(msg?.truncated).toBe(true);
    expect(last().truncated).toBe(true);
  });

  test("hostile address lists are bounded in total size", async () => {
    const s = await setup({ onInbound: true });
    const many = (tag: string) =>
      Array.from({ length: 500 }, (_, i) => ({
        address: `${tag}${i}${"a".repeat(500)}@x.io`,
        name: "n".repeat(400),
      }));
    s.setMail(mail({ to: many("t"), cc: many("c"), replyTo: many("r") }));
    await s.notify(note());
    expect((await s.rows())[0]?.state).toBe("handled");
    const m = last();
    const total = [m.from, ...m.to, ...m.cc].reduce(
      (n, a) => n + a.address.length + (a.name?.length ?? 0),
      0,
    );
    expect(total).toBeLessThanOrEqual(128 * 1024);
    expect(m.to[0]?.address).toHaveLength(320);
    expect(m.to[0]?.name).toHaveLength(256);
    expect((await s.messages())[0]?.truncated).toBe(true);
  });

  test("hostile attachments are capped in number and filename length", async () => {
    const s = await setup({ onInbound: true });
    const att = (i: number) => ({
      filename: i === 0 ? "f".repeat(100_000) : `a${i}.txt`,
      contentType: "text/plain",
      size: 1,
      disposition: "attachment" as const,
      content: new Uint8Array([i % 255]).buffer as ArrayBuffer,
    });
    s.setMail(
      mail({ attachments: Array.from({ length: 300 }, (_, i) => att(i)) }),
    );
    await s.notify(note());
    expect((await s.rows())[0]?.state).toBe("handled");
    expect(last().attachments).toHaveLength(100);
    expect(last().attachments[0]?.filename).toHaveLength(255);
    const stored = await s.inComponent((ctx) =>
      ctx.db.query("attachments").collect(),
    );
    expect(stored).toHaveLength(100);
    expect((await s.messages())[0]?.truncated).toBe(true);
  });

  test("an adapter-reported truncation is stored on the message", async () => {
    const s = await setup({ onInbound: true });
    s.setMail(mail({ truncated: true }));
    await s.notify(note());
    expect((await s.rows())[0]?.state).toBe("handled");
    expect((await s.messages())[0]?.truncated).toBe(true);
  });

  test("attachment bytes are part of the duplicate check", async () => {
    const s = await setup({ onInbound: true });
    const withBytes = (b: number) =>
      mail({
        attachments: [
          {
            filename: "a.bin",
            contentType: "application/octet-stream",
            size: 1,
            disposition: "attachment",
            content: new Uint8Array([b]).buffer as ArrayBuffer,
          },
        ],
      });
    s.setMail(withBytes(1));
    await s.notify(note("in1"));
    s.setMail(withBytes(2));
    await s.notify(note("in2"));
    expect(receivedInbound).toHaveLength(2);
  });

  test("the reused Message-ID marker survives a handler error and retry", async () => {
    const s = await setup({ onInbound: true });
    await s.notify(note("in1"));
    s.setMail(mail({ text: "different" }));
    script.onInbound = () => {
      throw new Error("handler broke");
    };
    await s.notify(note("in2"));
    const rows = await s.rows();
    expect(rows[1]?.appNote).toBe("handler broke");
    script.onInbound = () => ({ handled: false });
    await s.t.action(s.email.inbound.retry, { id: rows[1]?._id as string });
    await s.drain();
    const reloaded = (await s.messages()).filter((m) => m.messageIdReused);
    expect(reloaded).toHaveLength(1);
    expect((await s.rows())[1]?.appNote).toBe(
      "Message-ID reused by a different message",
    );
  });

  test("a missing notification fails at once, without retries", async () => {
    const s = await setup({ onInbound: true });
    await s.notify(note());
    // A fresh row with no notification.
    const id = await s.inComponent(async (ctx) =>
      (
        ctx.db as unknown as {
          insert: (t: string, d: object) => Promise<string>;
        }
      ).insert("inbound", {
        provider: "resend",
        providerId: "x",
        state: "failed",
      }),
    );
    await s.t.action(s.email.inbound.retry, { id });
    await s.drain();
    expect(s.fetches).toHaveLength(1);
    const row = (await s.rows()).find((r) => r._id === id);
    expect(row).toMatchObject({
      state: "failed",
      failure: "inbound notification is missing",
      attempts: 0,
    });
  });

  test("every cap holds in UTF-8 bytes with 3-byte characters at once", async () => {
    const s = await setup({ onInbound: true });
    const cjk = (n: number) => "漢".repeat(n);
    const many = <T>(n: number, f: (i: number) => T) =>
      Array.from({ length: n }, (_, i) => f(i));
    const addrs = (tag: string) =>
      many(500, (i) => ({
        address: `"${cjk(150)}${tag}${i}"@x.io`,
        name: cjk(300),
      }));
    s.setMail(
      mail({
        messageId: `<${cjk(100)}@x>`,
        references: many(10_000, (i) => `<${cjk(100)}${i}@x>`),
        subject: cjk(5000),
        from: { address: `"${cjk(200)}"@x.io`, name: cjk(400) },
        to: addrs("t"),
        cc: addrs("c"),
        replyTo: addrs("r"),
        headers: many(300, (i) => ({ name: `X-H${i}`, value: cjk(4000) })),
        text: "a".repeat(100 * 1024),
        html: `<p>${"b".repeat(100 * 1024)}</p>`,
        attachments: many(150, (i) => ({
          filename: `${cjk(300)}${i}`,
          contentType: `text/${cjk(300)}`,
          size: 1,
          contentId: cjk(300),
          disposition: "attachment" as const,
          content: new Uint8Array([i % 255]).buffer as ArrayBuffer,
        })),
      }),
    );
    await s.notify(note());
    expect((await s.rows())[0]?.state).toBe("handled");
    const size = (x: unknown) =>
      new TextEncoder().encode(JSON.stringify(x)).byteLength;
    const [msg] = await s.messages();
    expect(size(msg)).toBeLessThan(900 * 1024);
    expect(size(last())).toBeLessThan(900 * 1024);
    expect(msg?.truncated).toBe(true);
    expect(last().bodyByReference).toBe(false);
    expect(last().attachments).toHaveLength(100);
    const enc = new TextEncoder();
    const addrBytes = [last().from, ...last().to, ...last().cc].reduce(
      (n, a) =>
        n +
        enc.encode(a.address).byteLength +
        enc.encode(a.name ?? "").byteLength,
      0,
    );
    expect(addrBytes).toBeLessThanOrEqual(64 * 1024);
  });

  test("a cut never splits a surrogate pair", async () => {
    const s = await setup({ onInbound: true });
    // 4-byte characters: a 2000-byte cap cannot end mid-pair.
    s.setMail(mail({ subject: "😀".repeat(1000) }));
    await s.notify(note());
    const subject = last().subject;
    expect(subject).toBe("😀".repeat(500));
    expect(() => encodeURIComponent(subject)).not.toThrow();
  });

  test("values within bounds are not marked truncated", async () => {
    const s = await setup({ onInbound: true });
    await s.notify(note());
    expect((await s.messages())[0]?.truncated).toBeUndefined();
    expect(last().truncated).toBeUndefined();
  });

  test("parent says whether the sender was a recipient of our message", async () => {
    const s = await setup({ onInbound: true });
    await s.sendMessage({ to: "bob@example.com" });
    const [out] = await s.messages();
    const reply = (from: string, id: string) =>
      mail({
        messageId: id,
        from: { address: from },
        inReplyTo: out?.rfcMessageId,
        references: [out?.rfcMessageId as string],
      });
    s.setMail(reply("BOB@example.com", "<r1@x>"));
    await s.notify(note("in1"));
    expect(last().parent?.senderWasRecipient).toBe(true);
    s.setMail(reply("mallory@evil.io", "<r2@x>"));
    await s.notify(note("in2"));
    expect(last().parent?.senderWasRecipient).toBe(false);
  });

  test("another tenant's reply to our Message-ID gets neither thread nor tags", async () => {
    const s = await setup({ onInbound: true });
    await s.sendMessage({ tenant: "A", tags: { ticketId: "secret" } });
    const [out] = await s.messages();
    s.setMail(
      mail({
        messageId: "<b1@x>",
        inReplyTo: out?.rfcMessageId,
        references: [out?.rfcMessageId as string],
      }),
    );
    await s.notifyIn("B", note());
    expect(last().parent).toBeUndefined();
    // The thread id is only a string the sender cited; A's thread gains nothing.
    const inA = (await s.messages()).filter(
      (m) => m.tenant === "A" && m.threadId === out?.threadId,
    );
    expect(inA).toHaveLength(1);
  });

  test("the app sees the parsed address and name, never a re-parsed string", async () => {
    const s = await setup({ onInbound: true });
    const name = 'Eve "the" <evil@x.io>, Mallory';
    s.setMail(
      mail({
        from: { address: "bob@example.com", name },
        to: [{ address: "a@x.io", name: "A, B <c@x.io>" }],
        cc: [{ address: "d@x.io", name: '"q"' }],
      }),
    );
    await s.notify(note());
    expect(last().from).toEqual({ address: "bob@example.com", name });
    expect(last().to).toEqual([{ address: "a@x.io", name: "A, B <c@x.io>" }]);
    expect(last().cc).toEqual([{ address: "d@x.io", name: '"q"' }]);
  });

  test("a reused Message-ID from a different sender is its own message", async () => {
    const s = await setup({ onInbound: true });
    await s.notify(note("in1"));
    s.setMail(mail({ from: { address: "mallory@evil.io" } }));
    await s.notify(note("in2"));
    expect(receivedInbound).toHaveLength(2);
    expect(await s.messages()).toHaveLength(2);
    const rows = await s.rows();
    expect(rows[1]?.appNote).toBe("Message-ID reused by a different message");
  });

  test("a reused Message-ID with different content is its own message", async () => {
    const s = await setup({ onInbound: true });
    await s.notify(note("in1"));
    s.setMail(mail({ text: "something else" }));
    await s.notify(note("in2"));
    expect(receivedInbound).toHaveLength(2);
    expect((await s.rows())[1]?.appNote).toBe(
      "Message-ID reused by a different message",
    );
    // The same sender and content is still a duplicate.
    await s.notify(note("in3"));
    expect(receivedInbound).toHaveLength(2);
  });

  test("a failing fetch is retried on a schedule before it counts as failed", async () => {
    const s = await setup({ onInbound: true });
    let calls = 0;
    s.setFetch(async () => {
      calls += 1;
      if (calls <= 2) throw new Error("temporary");
      return mail();
    });
    await s.notify(note());
    expect(calls).toBe(3);
    expect((await s.rows())[0]).toMatchObject({
      state: "handled",
      attempts: 2,
    });
    expect(receivedInbound).toHaveLength(1);
  });

  // What Convex says when it has retried the mutation in vain.
  test.each([
    'Documents read from or written to the "messages" table changed while this mutation was being run and on every subsequent retry.',
    "Too many writes per second. Your deployment is limited to 40 document and index rows written per second.",
  ])(
    "a mail that can't be stored at the moment is tried again: %s",
    async (refusal) => {
      const s = await setup({ onInbound: true });
      let calls = 0;
      s.setFetch(async () => {
        calls += 1;
        if (calls > 2) return mail();
        return {
          ...mail(),
          get subject(): string {
            throw new Error(refusal);
          },
        };
      });
      await s.notify(note());
      expect(calls).toBe(3);
      expect((await s.rows())[0]?.state).toBe("handled");
      expect(receivedInbound).toHaveLength(1);
    },
  );

  test("retry on a row it cannot act on says so", async () => {
    const s = await setup({ onInbound: true });
    await s.notify(note());
    const [row] = await s.rows();
    const r = await s.t.action(s.email.inbound.retry, {
      id: row?._id as string,
    });
    expect(r).toEqual({ acted: false, state: "handled" });
  });

  test("retry says of a failed mail whether it is there by now", async () => {
    const s = await setup({ onInbound: true });
    const ask = async (id: string | undefined) =>
      await s.t.action(s.email.inbound.retry, { id: id as string });
    await s.notify(note("in1"));
    s.setFetch(async () => {
      throw new Error("the provider is away");
    });
    await s.notify(note("in2"));
    await s.notify(note("in3"));
    const [, repeat, purged] = (await s.rows()).map((r) => r._id);
    await s.t.mutation(s.email.purge.inbound, { id: purged as string });
    s.setFetch(async () => mail());
    expect(await ask(repeat)).toEqual({ acted: true, state: "failed" });
    // Now no list has it, though it isn't there yet.
    expect(
      await s.t.query(s.email.inbound.listUnhandled, { limit: 9 }),
    ).toEqual([]);
    expect(await ask(repeat)).toEqual({ acted: false, state: "received" });
    await s.drain();
    // `onInbound` isn't called for a repeat.
    expect(receivedInbound).toHaveLength(1);
    expect(await ask(repeat)).toEqual({ acted: false, state: "handled" });
    expect(await ask(purged)).toEqual({ acted: false, state: "handled" });
  });
});

describe("fetch rate", () => {
  type S = Awaited<ReturnType<typeof setup>>;
  /** A fixed start time, so slots read as offsets from it. */
  const T0 = 1_800_000_000_000;
  /** The pool polls for due work every 200 ms, so a start can lag its slot. */
  const LAG = 250;
  /** Records when each fetch starts, on the fake clock. */
  const timed = (s: S) => {
    const times: number[] = [];
    s.setFetch(async (_creds, n) => {
      times.push(Date.now());
      return mail({ messageId: `<${n.providerId}@example.com>` });
    });
    return times;
  };
  /**
   * Moves the clock one timer at a time, each run finishing before the next
   * timer, so a fetch sees the time it was started at.
   */
  const runUntil = async (s: S, ms: number) => {
    while (vi.getTimerCount() > 0 && Date.now() < T0 + ms) {
      vi.advanceTimersToNextTimer();
      await s.t.finishInProgressScheduledFunctions();
    }
  };
  /** Each fetch started at its slot (ms after T0), not before, within LAG. */
  const expectSlots = (times: number[], slots: number[]) => {
    expect(times).toHaveLength(slots.length);
    times.forEach((t, i) => {
      const slot = T0 + (slots[i] as number);
      expect(t).toBeGreaterThanOrEqual(slot);
      expect(t).toBeLessThan(slot + LAG);
    });
  };
  const limits = (s: S) =>
    s.inComponent((ctx) => ctx.db.query("rateLimits").collect());

  test("Resend fetches are spaced a second apart by default", async () => {
    const s = await setup({ onInbound: true });
    vi.setSystemTime(T0);
    const times = timed(s);
    await s.ingest("resend", note("a"), note("b"), note("c"));
    await runUntil(s, 5000);
    expectSlots(times, [0, 1000, 2000]);
    expect(await limits(s)).toMatchObject([{ key: "resend", tat: T0 + 3000 }]);
    await s.drain();
    expect(times).toHaveLength(3);
    expect(receivedInbound).toHaveLength(3);
    // Waiting for a slot is not a fetch attempt.
    expect((await s.rows()).map((r) => r.attempts ?? 0)).toEqual([0, 0, 0]);
  });

  test("resend: false fetches all at once", async () => {
    const s = await setup({
      onInbound: true,
      inboundFetchRate: { resend: false },
    });
    vi.setSystemTime(T0);
    const times = timed(s);
    await s.ingest("resend", note("a"), note("b"), note("c"));
    await runUntil(s, 5000);
    expectSlots(times, [0, 0, 0]);
    expect(await limits(s)).toEqual([]);
  });

  test("SES is not limited by default", async () => {
    const s = await setup({ onInbound: true });
    vi.setSystemTime(T0);
    const times = timed(s);
    setAdapterForTesting("ses", s.fake);
    script.respond = (call) =>
      call.provider === "ses" ? { provider: "ses" } : RESEND;
    await s.ingest(
      "ses",
      ...["a", "b", "c"].map((id) =>
        note(id, { location: { kind: "s3", bucket: "b", key: id } }),
      ),
    );
    await runUntil(s, 5000);
    expectSlots(times, [0, 0, 0]);
    expect(await limits(s)).toEqual([]);
    await s.drain();
    expect(receivedInbound).toHaveLength(3);
  });

  test("receiveRaw never takes from a budget", async () => {
    const s = await setup({ onInbound: true });
    for (const id of ["a", "b", "c"]) {
      await s.t.action(s.email.inbound.receiveRaw, {
        config: s.config,
        mime: new TextEncoder().encode(
          `From: a@example.com\r\nTo: b@example.com\r\nMessage-ID: <${id}@example.com>\r\nSubject: s\r\n\r\nhi\r\n`,
        ).buffer as ArrayBuffer,
        source: "router",
      });
    }
    await s.drain();
    expect(receivedInbound).toHaveLength(3);
    expect(await limits(s)).toEqual([]);
  });

  test("a retry waiting on its delay does not hold back fresh mail", async () => {
    const s = await setup({ onInbound: true });
    vi.setSystemTime(T0);
    const fetched: { id: string; at: number }[] = [];
    s.setFetch(async (_creds, n) => {
      fetched.push({ id: n.providerId, at: Date.now() });
      if (n.providerId === "a" && fetched.length === 1) {
        throw new Error("temporary");
      }
      return mail({ messageId: `<${n.providerId}@example.com>` });
    });
    await s.ingest("resend", note("a"));
    // The first fetch has failed and its retry is 30 s out.
    await runUntil(s, 2000);
    expect(fetched.map((f) => f.id)).toEqual(["a"]);
    const t1 = Date.now();
    await s.ingest("resend", note("b"));
    await runUntil(s, 35_000);
    expect(fetched.map((f) => f.id)).toEqual(["a", "b", "a"]);
    const [, b, retry] = fetched;
    expect(b?.at).toBeGreaterThanOrEqual(t1);
    expect(b?.at).toBeLessThan(t1 + LAG);
    expect(retry?.at).toBeGreaterThanOrEqual(T0 + 30_000);
    expect(retry?.at).toBeLessThan(T0 + 30_000 + LAG);
  });

  test("a failed fetch's retry waits for its retry delay, and only that is an attempt", async () => {
    const s = await setup({ onInbound: true });
    vi.setSystemTime(T0);
    const times: number[] = [];
    s.setFetch(async () => {
      times.push(Date.now());
      if (times.length === 1) throw new Error("temporary");
      return mail();
    });
    await s.ingest("resend", note());
    await runUntil(s, 35_000);
    expectSlots(times, [0, 30_000]);
    await s.drain();
    expect((await s.rows())[0]).toMatchObject({
      state: "handled",
      attempts: 1,
    });
  });
});

describe("spam and virus results", () => {
  /** Delivers the SES receipt fixture with this receipt, as SES sends it. */
  const receive = async (
    s: Awaited<ReturnType<typeof setup>>,
    receipt: Record<string, unknown>,
  ) => {
    const { inbound } = sesAdapter.parseWebhook(
      { ...sesReceived, receipt: { ...sesReceived.receipt, ...receipt } },
      "d1",
      {},
    );
    expect(inbound).toHaveLength(1);
    setAdapterForTesting("ses", s.fake);
    script.respond = () => ({ provider: "ses" });
    await s.ingest("ses", ...inbound);
    await s.drain();
  };

  test("an SES receipt's spam and virus results reach onInbound", async () => {
    const s = await setup({ onInbound: true });
    await receive(s, {
      spamVerdict: { status: "GRAY" },
      virusVerdict: { status: "FAIL" },
    });
    const verdicts = {
      spf: "pass",
      dkim: "fail",
      dmarc: "neutral",
      spam: "gray",
      virus: "fail",
    };
    expect(receivedInbound).toHaveLength(1);
    expect(last().verdicts).toEqual(verdicts);
    const [msg] = await s.messages();
    expect(msg?.verdictsSource).toBe("provider");
    const view = await s.t.run(async (ctx) =>
      ctx.runQuery(s.email.queries.get, { messageId: msg?._id as string }),
    );
    expect(view?.verdicts).toEqual(verdicts);
  });

  // No SPF, DKIM or DMARC status that the library knows.
  const scansOnly = {
    spfVerdict: undefined,
    dkimVerdict: undefined,
    dmarcVerdict: undefined,
    spamVerdict: { status: "PASS" },
    virusVerdict: { status: "PASS" },
  };

  test("a receipt with only scan results still reads the trusted header", async () => {
    const s = await setup({
      onInbound: true,
      trustedAuthServIds: ["mx.example"],
    });
    s.setMail(
      mail({
        headers: [
          {
            name: "Authentication-Results",
            value: "mx.example; spf=pass; dmarc=fail",
          },
        ],
      }),
    );
    await receive(s, scansOnly);
    expect(last().verdicts).toEqual({
      spf: "pass",
      dmarc: "fail",
      spam: "pass",
      virus: "pass",
    });
    expect((await s.messages())[0]?.verdictsSource).toBe(
      "authentication-results",
    );
  });

  test("a receipt with only scan results and no trusted header keeps them", async () => {
    const s = await setup({ onInbound: true });
    await receive(s, scansOnly);
    expect(last().verdicts).toEqual({ spam: "pass", virus: "pass" });
    expect((await s.messages())[0]?.verdictsSource).toBe("provider");
  });

  test("receiveRaw takes them, and no header is read", async () => {
    const s = await setup({
      onInbound: true,
      trustedAuthServIds: ["mx.example"],
    });
    const eml = new TextEncoder().encode(
      [
        "Authentication-Results: mx.example; dmarc=pass",
        "From: Bob <bob@example.com>",
        "To: support@example.com",
        "Subject: Hi",
        "Message-ID: <raw-1@example.com>",
        "",
        "hello",
        "",
      ].join("\r\n"),
    );
    await s.t.action(s.email.inbound.receiveRaw, {
      config: s.config,
      mime: eml.buffer as ArrayBuffer,
      source: "mailbox-router",
      verdicts: { spam: "fail", virus: "processing_failed" },
    });
    await s.drain();
    expect(last().verdicts).toEqual({
      spam: "fail",
      virus: "processing_failed",
    });
  });
});

describe("malformedHeaders", () => {
  const EVE = "From: eve@evil.test\r\n";
  const ANN = "From: ann@example.test\r\nSubject: Order\r\n";
  const mime = (raw: string) => new TextEncoder().encode(raw).buffer;
  const receive = async (
    s: Awaited<ReturnType<typeof setup>>,
    raw: string,
  ): Promise<void> => {
    await s.t.action(s.email.inbound.receiveRaw, {
      config: s.config,
      mime: mime(raw) as ArrayBuffer,
      source: "router",
      verdicts: { dmarc: "pass" },
    });
    await s.drain();
  };

  test("is on the hook's message, the stored one and get's view, and changes nothing else", async () => {
    const s = await setup({ onInbound: true });
    await receive(s, `X-A: a\r${EVE}${ANN}\r\nhi\r\n`);
    const [m] = await s.messages();
    expect(m?.malformedHeaders).toBe(true);
    expect(last()).toMatchObject({
      malformedHeaders: true,
      from: { address: "ann@example.test" },
      subject: "Order",
      text: expect.stringMatching(/^hi\s*$/),
      verdicts: { dmarc: "pass" },
    });
    const view = await s.t.query(s.email.queries.get, {
      messageId: m?._id as Id<"messages">,
    });
    expect(view).toMatchObject({ malformedHeaders: true, truncated: false });
    expect((await s.rows())[0]).toMatchObject({ state: "handled" });
  });

  test("is absent when the headers are well-formed", async () => {
    const s = await setup({ onInbound: true });
    await receive(s, `${ANN}\r\nhi\r\n`);
    const [m] = await s.messages();
    expect(m).not.toHaveProperty("malformedHeaders");
    expect(last()).not.toHaveProperty("malformedHeaders");
    const view = await s.t.query(s.email.queries.get, {
      messageId: m?._id as Id<"messages">,
    });
    expect(view).not.toHaveProperty("malformedHeaders");
  });

  test.each([
    ["past the limit", `${ANN}${"X-A: a\r\n".repeat(200)}${EVE}`],
    [
      "cut to fit",
      `From: ann@example.test,${" bo@example.test,".repeat(600)} eve@evil.test\r\n`,
    ],
  ])(
    "is set for a From %s, which the app doesn't get whole",
    async (_, raw) => {
      const s = await setup({ onInbound: true });
      await receive(s, `${raw}\r\nhi\r\n`);
      expect(last()).toMatchObject({ malformedHeaders: true, truncated: true });
      expect(JSON.stringify(last().headers)).not.toContain("eve@evil.test");
    },
  );

  test("is set for a sender's address that was cut, which can end in another domain", async () => {
    const s = await setup({ onInbound: true });
    const local = "x".repeat(320 - "@good.example".length);
    await receive(s, `From: <${local}@good.example.evil.test>\r\n\r\nhi\r\n`);
    expect(last()).toMatchObject({
      malformedHeaders: true,
      from: { address: `${local}@good.example` },
    });
  });

  test("is set for a From cut to fit on a message from any adapter", async () => {
    const s = await setup({ onInbound: true });
    s.setMail(mail({ headers: [{ name: "From", value: "x".repeat(9000) }] }));
    await s.notify(note());
    expect(last()).toMatchObject({ malformedHeaders: true, truncated: true });
  });

  test("is absent when only other headers are dropped", async () => {
    const s = await setup({ onInbound: true });
    await receive(s, `${ANN}${"X-A: a\r\n".repeat(300)}\r\nhi\r\n`);
    expect(last().truncated).toBe(true);
    expect(last()).not.toHaveProperty("malformedHeaders");
  });

  test("a retry of an unhandled message says the same", async () => {
    const s = await setup({ onInbound: true });
    script.onInbound = () => ({ handled: false });
    await receive(s, `${ANN}junk\r\n${EVE}\r\nhi\r\n`);
    const [row] = await s.rows();
    expect(row?.state).toBe("unhandled");
    await s.t.action(s.email.inbound.retry, { id: row?._id as Id<"inbound"> });
    await s.drain();
    expect(receivedInbound).toHaveLength(2);
    expect(last().malformedHeaders).toBe(true);
  });
});

describe("receiveRaw", () => {
  test("receiveRaw runs the same pipeline", async () => {
    const s = await setup({ onInbound: true });
    const id = await s.t.action(s.email.inbound.receiveRaw, {
      config: s.config,
      mime: fixture("multipart-attachment.eml"),
      source: "mailbox-router",
      verdicts: { spf: "pass", dkim: "pass" },
    });
    await s.drain();
    expect(receivedInbound).toHaveLength(1);
    const m = last();
    expect(m.provider).toBe("raw");
    expect(m.attachments).toHaveLength(1);
    expect(m.attachments[0]).toMatchObject({
      filename: "report.pdf",
      contentType: "application/pdf",
    });
    expect(m.verdicts).toEqual({ spf: "pass", dkim: "pass" });
    expect(m.text?.trim()).toBe("See attached.");
    expect(m.deliveredTo).toBeUndefined();
    const [row] = await s.rows();
    expect(row?._id).toBe(id);
    expect(row).toMatchObject({
      provider: "raw",
      source: "mailbox-router",
      state: "handled",
    });
    const [msg] = await s.messages();
    expect(msg).toMatchObject({
      provider: "raw",
      verdictsSource: "mailbox-router",
      rfcMessageId: "<att-1@example.com>",
    });
    // No provider was called.
    expect(s.fetches).toHaveLength(0);
    expect(script.calls).toHaveLength(0);
  });

  test("receiveRaw threads a reply to our message", async () => {
    const s = await setup({ onInbound: true });
    await s.sendMessage({ tags: { ticketId: "t9" } });
    const [out] = await s.messages();
    const eml = new TextEncoder().encode(
      [
        "From: Bob <bob@example.com>",
        "To: support@example.com",
        "Subject: Re: s",
        "Message-ID: <raw-reply@example.com>",
        `In-Reply-To: ${out?.rfcMessageId}`,
        "",
        "thanks",
      ].join("\r\n"),
    );
    await s.t.action(s.email.inbound.receiveRaw, {
      config: s.config,
      mime: eml.buffer as ArrayBuffer,
      source: "router",
    });
    await s.drain();
    expect(last().parent?.tags).toEqual({ ticketId: "t9" });
    expect(last().threadId).toBe(out?.threadId);
  });

  test("receiveRaw uses the default tenant and de-duplicates by Message-ID", async () => {
    const s = await setup({ onInbound: true, defaultTenant: "t1" });
    const args = {
      config: s.config,
      mime: fixture("multipart-attachment.eml"),
      source: "router",
    };
    await s.t.action(s.email.inbound.receiveRaw, args);
    await s.t.action(s.email.inbound.receiveRaw, args);
    await s.drain();
    expect(receivedInbound).toHaveLength(1);
    expect((await s.messages()).map((m) => m.tenant)).toEqual(["t1"]);
    expect((await s.rows()).map((r) => r.tenant)).toEqual(["t1", "t1"]);
  });

  test("an explicit tenant wins and scopes the list", async () => {
    const s = await setup();
    await s.t.action(s.email.inbound.receiveRaw, {
      config: s.config,
      mime: fixture("simple.eml"),
      tenant: "acme",
      source: "router",
    });
    await s.drain();
    expect(
      await s.t.query(s.email.inbound.listUnhandled, { limit: 10 }),
    ).toHaveLength(0);
    expect(
      await s.t.query(s.email.inbound.listUnhandled, {
        tenant: "acme",
        limit: 10,
      }),
    ).toHaveLength(1);
  });

  test("raw MIME kept only when configured", async () => {
    const dropped = await setup({ onInbound: true });
    await dropped.t.action(dropped.email.inbound.receiveRaw, {
      config: dropped.config,
      mime: fixture("simple.eml"),
      source: "router",
    });
    await dropped.drain();
    const [row] = await dropped.rows();
    expect(row?.state).toBe("handled");
    expect(row?.rawStorageId).toBeUndefined();
    // The bytes are gone from storage, not just unlinked: only the text blob is left.
    expect(
      await dropped.inComponent((ctx) =>
        ctx.db.system.query("_storage").collect(),
      ),
    ).toHaveLength(1);
    resetAdaptersForTesting();
    vi.useRealTimers();

    const kept = await setup({ onInbound: true, keepRawMime: true });
    await kept.t.action(kept.email.inbound.receiveRaw, {
      config: kept.config,
      mime: fixture("simple.eml"),
      source: "router",
    });
    await kept.drain();
    const [keptRow] = await kept.rows();
    expect(keptRow?.rawStorageId).toBeDefined();
    expect(
      (await kept.text(keptRow?.rawStorageId))?.includes("Simple probe"),
    ).toBe(true);
    expect(
      await kept.inComponent((ctx) =>
        ctx.db.system.query("_storage").collect(),
      ),
    ).toHaveLength(2);
  });
});

describe("Message-ID form", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("a reply fetched through the real Resend adapter threads to our message", async () => {
    const s = await setup({ onInbound: true });
    s.fake.send = async () => ({
      ok: true,
      providerId: "p1",
      rfcMessageId: "<sent-1@mail.example.com>",
    });
    const outId = await s.sendMessage({
      to: "sender@example.org",
      tags: { ticketId: "t1" },
    });
    const [out] = await s.messages();
    expect(out?.rfcMessageId).toBe("<sent-1@mail.example.com>");

    const reply = {
      ...receivingEmail,
      attachments: [],
      headers: {
        ...receivingEmail.headers,
        "in-reply-to": "<sent-1@mail.example.com>",
        references: "<sent-1@mail.example.com>",
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url !== "https://api.resend.com/emails/receiving/em-in1") {
          throw new Error(`unexpected fetch ${url}`);
        }
        return new Response(JSON.stringify(reply), { status: 200 });
      }),
    );
    // The creds are whatever the app's callback returned: Resend's here.
    s.setFetch((creds, n, keep) =>
      resendAdapter.fetchInbound(
        creds as unknown as ResendCredentials,
        n,
        keep,
      ),
    );
    await s.notify(note());

    const m = last();
    expect(m.parent).toEqual({
      messageId: outId,
      threadId: out?.threadId,
      tags: { ticketId: "t1" },
      senderWasRecipient: true,
    });
    expect(m.threadId).toBe(out?.threadId);
    const stored = (await s.messages()).find((x) => x.direction === "inbound");
    expect(stored).toMatchObject({
      rfcMessageId: "<abc123example@example.org>",
      inReplyTo: "<sent-1@mail.example.com>",
      references: ["<sent-1@mail.example.com>"],
    });
  });

  test("Resend's authentication block reaches the app as provider verdicts", async () => {
    // No trustedAuthServIds: the header is never consulted for Resend.
    const s = await setup({ onInbound: true });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url !== "https://api.resend.com/emails/receiving/em-in1") {
          throw new Error(`unexpected fetch ${url}`);
        }
        return new Response(
          JSON.stringify({ ...receivingEmail, attachments: [] }),
          { status: 200 },
        );
      }),
    );
    s.setFetch((creds, n, keep) =>
      resendAdapter.fetchInbound(
        creds as unknown as ResendCredentials,
        n,
        keep,
      ),
    );
    await s.notify(note());
    expect(last().verdicts).toEqual({
      spf: "pass",
      dkim: "pass",
      dmarc: "pass",
    });
    expect((await s.messages())[0]?.verdictsSource).toBe("provider");
    expect(last().from).toEqual({
      address: "sender@example.org",
      name: "Example Sender",
    });
  });

  test("bare ids from any adapter are stored in <…> form and still thread", async () => {
    const s = await setup({ onInbound: true });
    const outId = await s.sendMessage();
    const [out] = await s.messages();
    const bare = (out?.rfcMessageId ?? "").slice(1, -1);
    s.setMail(
      mail({
        messageId: " bare@example.com ",
        inReplyTo: bare,
        references: ["root@example.com", `<${bare}>`],
      }),
    );
    await s.notify(note());
    expect(last().parent?.messageId).toBe(outId);
    expect(last().threadId).toBe(out?.threadId);
    const stored = (await s.messages()).find((x) => x.direction === "inbound");
    expect(stored).toMatchObject({
      rfcMessageId: "<bare@example.com>",
      inReplyTo: out?.rfcMessageId,
      references: ["<root@example.com>", out?.rfcMessageId],
    });
  });

  test.each<[string, (id: string) => string, string?]>([
    ["with a comment", (id) => `${id} (sent on Monday)`],
    [
      "with an address in the comment",
      (id) => `${id} (message from Bob <bob@example.com> on Monday)`,
    ],
    ["after words", (id) => `Your message of "Mon, 4 Jan 2027" ${id}`],
    ["one of two", (id) => `${id} <other@x>`, "<other@x>"],
    ["folded", (id) => `\r\n\t${id}`],
  ])("an In-Reply-To that isn't one bare id: %s", async (_, written, other) => {
    const s = await setup({ onInbound: true });
    const outId = await s.sendMessage();
    const [out] = await s.messages();
    const id = out?.rfcMessageId as string;
    await s.t.action(s.email.inbound.receiveRaw, {
      config: s.config,
      mime: new TextEncoder().encode(
        [
          "From: bob@example.com",
          "Message-ID: <re@example.com>",
          `In-Reply-To: ${written(id)}`,
          "",
          "hi",
        ].join("\r\n"),
      ).buffer as ArrayBuffer,
      source: "router",
    });
    await s.drain();
    expect(last().parent?.messageId).toBe(outId);
    expect(last().threadId).toBe(out?.threadId);
    const stored = (await s.messages()).at(-1);
    expect(stored?.inReplyTo).toBe(other ? `${id} ${other}` : id);
    expect(stored?.references).toEqual([]);
    // A retry reads it from what is stored.
    expect(stored?.truncated).toBeUndefined();
  });

  /** Hands in raw mail with these headers, and gives the message stored. */
  const handIn = async (
    s: Awaited<ReturnType<typeof setup>>,
    ...headers: string[]
  ) => {
    await s.t.action(s.email.inbound.receiveRaw, {
      config: s.config,
      mime: new TextEncoder().encode([...headers, "", "hi"].join("\r\n"))
        .buffer as ArrayBuffer,
      source: "router",
    });
    await s.drain();
    return (await s.messages()).at(-1);
  };
  const BOB = "From: Bob <bob@example.com>";

  test.each<[string, string, string]>([
    ["with a space", "<Bob Smith.1@pc>", "<Bob Smith.1@pc>"],
    ["folded in both", "<a-long\r\n\tid@x>", "<a-long\r\n\tid@x>"],
    ["folded in the answer", "<a-long-id@x>", "<a-long-\r\n id@x>"],
    ["with a comment", "<m9@x> (added by postmaster@relay)", "<m9@x>"],
    ["after words", "Id <m9@x>", "<m9@x>"],
  ])("an id is found however it is written: %s", async (_, id, cited) => {
    for (const header of ["In-Reply-To", "References"]) {
      const s = await setup({ onInbound: true });
      const root = "References: <root@x>";
      await handIn(s, BOB, `Message-ID: ${id}`, root);
      const answer = await handIn(
        s,
        BOB,
        "Message-ID: <re@x>",
        `${header}: ${cited}`,
      );
      expect(answer?.threadId).toBe("<root@x>");
      resetAdaptersForTesting();
      vi.useRealTimers();
    }
  });

  test.each<[string, string]>([
    ["two ids", "<a@x> <b@x>"],
    ["words", "on Monday"],
    ["only a comment", "(<a@x>)"],
  ])("a Message-ID that isn't one id is kept as written: %s", async (_, id) => {
    const s = await setup({ onInbound: true });
    const stored = await handIn(s, BOB, `Message-ID: ${id}`);
    expect(stored?.rfcMessageId).toBe(`<${id.replace(/^<|>$/g, "")}>`);
  });

  test.each<[string, string, string]>([
    ["an id and a comment", "a@x (Monday)", "<a@x>"],
    ["an id with a quoted part", '"a b"@x', '<"a b"@x>'],
  ])(
    "a Message-ID without angle brackets is read as where it is cited: %s",
    async (_, id, stored) => {
      const s = await setup({ onInbound: true });
      expect((await handIn(s, BOB, `Message-ID: ${id}`))?.rfcMessageId).toBe(
        stored,
      );
    },
  );

  test("an address in an In-Reply-To names no thread", async () => {
    const s = await setup({ onInbound: true });
    const answer = async (n: number, cited: string) =>
      await handIn(
        s,
        "From: Eve <eve@x.io>",
        "To: Bob <bob@x.io>",
        `Message-ID: <re${n}@x>`,
        `In-Reply-To: ${cited}`,
      );
    const threads = [];
    for (const [i, cited] of [
      "<q0@x> from Bob <Bob@x.io>",
      "Bob <bob@x.io>'s message of Monday <q1@x>",
      "Message from Bob <bob@x.io> of Monday",
      "<q3@x> to <eve@x.io>",
      // Nothing else is there, so it is an id that looks like an address.
      "<bob@x.io>",
    ].entries()) {
      threads.push((await answer(i, cited))?.threadId);
    }
    expect(threads).toEqual([
      "<q0@x>",
      "<q1@x>",
      "<re2@x>",
      "<q3@x>",
      "<bob@x.io>",
    ]);
  });

  test("an In-Reply-To with more ids than are kept is cut to the last", async () => {
    const s = await setup({ onInbound: true });
    const ids = Array.from({ length: 12 }, (_, i) => `<p${i}@x>`);
    s.setMail(mail({ inReplyTo: ids.join(" ") }));
    await s.notify(note());
    const [stored] = await s.messages();
    expect(stored?.inReplyTo).toBe(ids.slice(-10).join(" "));
    expect(stored?.threadId).toBe("<p11@x>");
    expect(last().truncated).toBe(true);
  });

  test("an id that is only angle brackets counts as missing", async () => {
    const s = await setup({ onInbound: true });
    s.setMail(mail({ messageId: "<>", inReplyTo: "<>", references: ["<>"] }));
    await s.notify(note());
    const [msg] = await s.messages();
    expect(msg?.rfcMessageId).toMatch(/^<inbound-.+@convex-email\.invalid>$/);
    expect(msg?.inReplyTo).toBeUndefined();
    expect(msg?.references).toEqual([]);
  });
});

describe("what a mail answers", () => {
  test("a second In-Reply-To or References counts, for its thread too", async () => {
    const s = await setup({ onInbound: true });
    for (const name of ["In-Reply-To", "References"]) {
      s.setFetch(async () =>
        parseMime(
          new TextEncoder().encode(
            `From: bob@x.io\r\nMessage-ID: <root-${name}@x>\r\n\r\nhi`,
          ).buffer as ArrayBuffer,
        ),
      );
      await s.notify({ ...note(), providerId: `root-${name}` });
      const { threadId } = last();
      s.setFetch(async () =>
        parseMime(
          new TextEncoder().encode(
            `From: bob@x.io\r\n${name}: <none@x>\r\n${name}: <root-${name}@x>\r\n\r\nhi`,
          ).buffer as ArrayBuffer,
        ),
      );
      await s.notify({ ...note(), providerId: `re-${name}` });
      expect(last().threadId).toBe(threadId);
      expect(last().citedIds).toEqual([`<root-${name}@x>`, "<none@x>"]);
    }
  });

  const sentAs = (m: InboundForApp) => m.citedSent?.map((x) => x.messageId);

  /** Three messages of ours to Bob, each in a thread of its own. */
  const three = async (tenant?: string) => {
    const s = await setup({ onInbound: true });
    const ids: string[] = [];
    for (const ticket of ["t0", "t1", "t2"]) {
      ids.push(await s.sendMessage({ tenant, tags: { ticket } }));
    }
    return { s, ids, sent: await s.messages() };
  };

  test("names each of our messages that it cites, nearest first", async () => {
    const { s, ids, sent } = await three();
    const rfc = sent.map((m) => m.rfcMessageId);
    s.setMail(
      mail({
        inReplyTo: rfc[1],
        references: [rfc[0], "<other@x>", rfc[2], rfc[1]] as string[],
      }),
    );
    await s.notify(note());
    const m = last();
    expect(m.mailId).toBe("<m1@example.com>");
    expect(m.citedIds).toEqual([rfc[1], rfc[2], "<other@x>", rfc[0]]);
    expect(m.citedSent).toEqual(
      [1, 2, 0].map((i) => ({
        messageId: ids[i],
        threadId: sent[i]?.threadId,
        tags: { ticket: `t${i}` },
        senderWasRecipient: true,
      })),
    );
    // The one parent is as before.
    expect(m.parent).toEqual(m.citedSent?.[0]);
    expect(m.threadId).toBe(sent[1]?.threadId);
    expect([m.citedIdsCut, m.citedSentCut]).toEqual([undefined, undefined]);
  });

  test("says so for each when the sender was no recipient of it", async () => {
    const s = await setup({ onInbound: true });
    await s.sendMessage();
    await s.sendMessage({ to: "eve@example.com", bcc: "carol@example.com" });
    const references = (await s.messages()).map((m) => m.rfcMessageId);
    for (const [i, [address, was]] of (
      [
        ["Bob@example.com", [false, true]],
        ["carol@example.com", [true, false]],
      ] as const
    ).entries()) {
      const messageId = `<r${i}@x>`;
      s.setMail(mail({ messageId, from: { address }, references }));
      await s.notify(note(`in${i}`));
      expect(last().citedSent?.map((m) => m.senderWasRecipient)).toEqual(was);
    }
  });

  test("names ours when there is no parent, and those beyond the nearest 21", async () => {
    const { s, ids, sent } = await three();
    const others = Array.from({ length: 30 }, (_, i) => `<o${i}@x>`);
    const ours = sent.map((m) => m.rfcMessageId);
    s.setMail(mail({ references: ["<root@x>", ...ours, ...others] }));
    await s.notify(note());
    expect(last().parent).toBeUndefined();
    expect(sentAs(last())).toEqual([...ids].reverse());
  });

  test.each([5, 21, 30, 80])(
    "the first id of a thread is looked up however long it is (%i more)",
    async (count) => {
      const s = await setup({ onInbound: true });
      await s.sendMessage({ tenant: "acme" });
      const [ours] = await s.messages();
      const id = "<the-provider-chose-it@example.com>";
      // So the thread has another name than the id that the mail cites.
      await s.inComponent((ctx) =>
        (
          ctx.db as unknown as {
            patch: (id: string, doc: object) => Promise<void>;
          }
        ).patch(String(ours?._id), { rfcMessageId: id }),
      );
      const others = Array.from({ length: count }, (_, i) => `<r${i}@x>`);
      s.setMail(mail({ references: [id, ...others] }));
      await s.notify(note());
      expect(last()).toMatchObject({
        threadId: ours?.threadId,
        parent: { messageId: ours?._id },
        tenant: "acme",
        tenantAdopted: true,
      });
    },
  );

  test("one nearer than the first counts before it", async () => {
    const { s, sent } = await three();
    const [first, second, third] = sent.map((m) => m.rfcMessageId);
    const others = Array.from({ length: 30 }, (_, i) => `<o${i}@x>`);
    const references = [first, second, ...others, third] as string[];
    s.setMail(mail({ references }));
    await s.notify(note());
    expect(last().threadId).toBe(sent[2]?.threadId);
  });

  test("adds nothing but its own id when it cites none", async () => {
    const s = await setup({ onInbound: true });
    await s.notify(note());
    const extra = /cited|parent|ownSent|Cut/;
    expect(Object.keys(last()).filter((k) => extra.test(k))).toEqual([]);
    expect(last().mailId).toBe("<m1@example.com>");
  });

  test("a mail without an id has the one that our answer to it cites", async () => {
    const s = await setup({ onInbound: true });
    s.setMail(mail({ messageId: undefined }));
    await s.notify(note());
    const first = last();
    expect(first.mailId).toMatch(/^<inbound-.+@convex-email\.invalid>$/);
    await s.sendMessage({ inReplyTo: first.messageId });
    const ours = (await s.messages()).at(-1);
    expect(ours?.inReplyTo).toBe(first.mailId);
  });

  test("two mails are told to belong together however their ids are written", async () => {
    const written = [
      "<a-long-id@x.io>",
      "a-long-id@x.io",
      "<a-long-id@x.io",
      "<a-long-\r\n\tid@x.io>",
      "<a-long-id@x.io> (added by postmaster@relay.io)",
      "a-long-id@x.io (Monday)",
      "=?utf-8?Q?=3Ca-long-?=\r\n =?utf-8?Q?id=40x.io=3E?=",
    ];
    const s = await setup({ onInbound: true });
    const through = {
      ses: (headers: Record<string, string>) =>
        parseMime(
          new TextEncoder().encode(
            [
              ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
              "",
              "hi",
            ].join("\r\n"),
          ).buffer as ArrayBuffer,
        ),
      resend: async (headers: Record<string, string>) => {
        vi.stubGlobal("fetch", async () =>
          Response.json({
            from: "bob@example.com",
            message_id: headers["Message-ID"] ?? "<q@x>",
            headers,
            text: "hi",
          }),
        );
        try {
          return await resendAdapter.fetchInbound(
            { apiKey: "re_x" } as ResendCredentials,
            note(),
            createFakeKeep(),
          );
        } finally {
          vi.unstubAllGlobals();
        }
      },
    };
    let n = 0;
    for (const read of Object.values(through)) {
      for (const id of written) {
        for (const name of ["Message-ID", "In-Reply-To", "References"]) {
          n += 1;
          // Else the second would be the same mail as the first.
          s.setMail({
            ...(await read({ From: "bob@example.com", [name]: id })),
            subject: `${n}`,
          });
          await s.notify(note(`in${n}`));
          const m = last();
          expect(name === "Message-ID" ? [m.mailId] : m.citedIds).toEqual([
            "<a-long-id@x.io>",
          ]);
          // An app that kept the headers reads the same from them.
          const again = readMessageIds(m.headers);
          expect(again.citedIds).toEqual(m.citedIds);
          if (name === "Message-ID") expect(again.mailId).toBe(m.mailId);
        }
      }
    }
    expect(receivedInbound).toHaveLength(n);
  });

  test("ours is named for an id with a comment inside its brackets", async () => {
    const s = await setup({ onInbound: true });
    const id = await s.sendMessage();
    const rfc = (await s.messages())[0]?.rfcMessageId as string;
    s.setMail(mail({ references: [rfc.replace(">", " (Monday)>")] }));
    await s.notify(note());
    expect(last().citedIds).toEqual([rfc]);
    expect(sentAs(last())).toEqual([id]);
  });

  test("another tenant's messages are never named", async () => {
    const { s, ids, sent } = await three("A");
    await s.sendMessage({ tenant: "B" });
    await s.sendMessage();
    const references = (await s.messages()).map((m) => m.rfcMessageId);
    const cites = async (tenant: string | undefined, address: string) => {
      s.setMail(
        mail({ messageId: `<${tenant}@x>`, from: { address }, references }),
      );
      await s.notifyIn(tenant, note(`in-${tenant}`));
      expect(last().citedIds).toEqual([...references].reverse());
      return sentAs(last());
    };
    const all = (await s.messages()).map((m) => m._id as string);
    expect(await cites("A", "bob@example.com")).toEqual([...ids].reverse());
    expect(await cites("B", "bob@example.com")).toEqual([all[3]]);
    expect(await cites("C", "bob@example.com")).toBeUndefined();
    // From a stranger, so it takes no tenant over and is told of no tenant's.
    expect(await cites(undefined, "eve@example.com")).toEqual([all[4]]);
    expect(last().tenant).toBeUndefined();
    expect(sent).toHaveLength(3);
  });

  test("mail that takes a tenant over is told of that one's alone", async () => {
    const { s, ids } = await three("A");
    await s.sendMessage({ tenant: "B" });
    const all = (await s.messages()).map((m) => m.rfcMessageId);
    s.setMail(mail({ references: [all[3], ...all.slice(0, 3)] as string[] }));
    await s.notifyIn(undefined, note());
    expect(last().tenantAdopted).toBe(true);
    expect(sentAs(last())).toEqual([...ids].reverse());
  });

  describe("when it is one of our own that comes back", () => {
    /** What the app sent, as it is when somebody passes it on. */
    const back = (m: Doc<"messages"> | undefined, over = {}) =>
      mail({
        messageId: m?.rfcMessageId,
        from: { address: "support@example.com", name: "Example" },
        to: [{ address: "bob@example.com" }],
        references: m?.references ?? [],
        ...(m?.inReplyTo ? { inReplyTo: m.inReplyTo } : {}),
        ...over,
      });

    test("says which, on a retry too", async () => {
      const s = await setup({ onInbound: true });
      script.onInbound = () => ({ handled: false });
      const messageId = await s.sendMessage({ tags: { ticket: "t1" } });
      const [sent] = await s.messages();
      s.setMail(back(sent));
      await s.notify(note());
      const m = last();
      expect(m.ownSent).toEqual({
        messageId,
        threadId: sent?.threadId,
        tags: { ticket: "t1" },
        senderWasRecipient: false,
      });
      // It answers nothing, so it has no parent. But its thread is ours.
      expect(Object.keys(m).filter((k) => /cited|parent/.test(k))).toEqual([]);
      expect(m.threadId).toBe(sent?.threadId);
      expect(m.mailId).toBe(sent?.rfcMessageId);
      const [row] = await s.rows();
      await s.t.action(s.email.inbound.retry, { id: row?._id } as never);
      await s.drain();
      expect(receivedInbound).toHaveLength(2);
      expect(last()).toEqual(m);
    });

    test("its parent is what it answers itself", async () => {
      const s = await setup({ onInbound: true });
      const first = await s.sendMessage();
      const second = await s.sendMessage({ inReplyTo: first });
      const [, sent] = await s.messages();
      s.setMail(back(sent));
      await s.notify(note());
      expect(last().ownSent?.messageId).toBe(second);
      expect(last().parent?.messageId).toBe(first);
      expect(sentAs(last())).toEqual([first]);
      expect(last().threadId).toBe(sent?.threadId);
    });

    test("when the provider chose its id, it is in a thread of its own", async () => {
      const s = await setup({ onInbound: true });
      await s.sendMessage();
      const [sent] = await s.messages();
      const rfcMessageId = "<0100-000000@email.amazonses.com>";
      await s.inComponent((ctx) =>
        (
          ctx.db as unknown as {
            patch: (id: string, doc: object) => Promise<void>;
          }
        ).patch(sent?._id as string, { rfcMessageId }),
      );
      s.setMail(mail({ messageId: rfcMessageId }));
      await s.notify(note());
      expect(last().threadId).toBe(rfcMessageId);
      expect(last().ownSent?.threadId).toBe(sent?.threadId);
      // What answers it is in ours all the same.
      s.setMail(mail({ messageId: "<m2@x>", inReplyTo: rfcMessageId }));
      await s.notify(note("in2"));
      expect(last().threadId).toBe(sent?.threadId);
    });

    test("nor in ours when what it answers had such an id and was purged", async () => {
      const s = await setup({ onInbound: true });
      const first = await s.sendMessage();
      await s.inComponent((ctx) =>
        (
          ctx.db as unknown as {
            patch: (id: string, doc: object) => Promise<void>;
          }
        ).patch(first, { rfcMessageId: "<0100@email.amazonses.com>" }),
      );
      await s.sendMessage({ inReplyTo: first });
      const [root, sent] = await s.messages();
      expect(sent?.threadId).toBe(root?.threadId);
      await s.t.mutation(s.email.purge.message, { id: first } as never);
      s.setMail(back(sent));
      await s.notify(note());
      expect(last().threadId).toBe("<0100@email.amazonses.com>");
      expect(last().ownSent?.threadId).toBe(sent?.threadId);
    });

    test("two deliveries of it are one mail, and ours is no copy", async () => {
      const s = await setup({ onInbound: true });
      await s.sendMessage();
      const [sent] = await s.messages();
      s.setMail(back(sent));
      await s.notify(note("in1", { recipients: ["a@example.com"] }));
      const first = last();
      expect(first).not.toHaveProperty("copies");
      await s.notify(note("in2", { recipients: ["b@example.com"] }));
      expect(last().copies).toEqual([first.messageId]);
      expect(last().mailKey).toBe(first.mailKey);
      expect(last().ownSent).toEqual(first.ownSent);
    });

    test("however its id is written, and whoever wrote it", async () => {
      const s = await setup({ onInbound: true });
      const messageId = await s.sendMessage();
      const [sent] = await s.messages();
      const rfc = sent?.rfcMessageId as string;
      for (const [i, id] of [
        rfc.slice(1, -1),
        rfc.replace("@", "\r\n\t@"),
        `${rfc} (added by mx)`,
        rfc.replace(">", " (Monday)>"),
      ].entries()) {
        const from = { address: i % 2 ? "bob@example.com" : "eve@x.io" };
        s.setMail(back(sent, { messageId: id, from, subject: `${i}` }));
        await s.notify(note(`in${i}`));
        expect(last().ownSent?.messageId).toBe(messageId);
        expect(last().ownSent?.senderWasRecipient).toBe(i % 2 === 1);
      }
    });

    test("another tenant's is never named", async () => {
      const s = await setup({ onInbound: true });
      const messageId = await s.sendMessage({ tenant: "A" });
      const [sent] = await s.messages();
      s.setMail(back(sent));
      for (const tenant of ["B", undefined, "A"]) {
        await s.notifyIn(tenant, note(`in-${tenant}`));
        expect(last().ownSent?.messageId).toBe(
          tenant === "A" ? messageId : undefined,
        );
      }
      expect(receivedInbound).toHaveLength(3);
    });

    test("nor is a received one with the same id", async () => {
      const s = await setup({ onInbound: true });
      await s.notify(note());
      s.setMail(mail({ text: "other" }));
      await s.notify(note("in2"));
      expect(receivedInbound).toHaveLength(2);
      expect(last()).not.toHaveProperty("ownSent");
    });
  });

  test("a list that was cut is marked, on a retry too", async () => {
    const s = await setup({ onInbound: true });
    script.onInbound = () => ({ handled: false });
    const ids = Array.from({ length: 51 }, (_, i) => `<r${i}@x>`);
    s.setMail(mail({ references: ids }));
    await s.notify(note());
    const m = last();
    // The first names the mail that the thread began with.
    expect(m.citedIds).toEqual([...ids.slice(2).reverse(), "<r0@x>"]);
    expect([m.citedIdsCut, m.truncated]).toEqual([true, true]);
    const [row] = await s.rows();
    await s.t.action(s.email.inbound.retry, { id: row?._id } as never);
    await s.drain();
    expect(receivedInbound).toHaveLength(2);
    expect(last()).toEqual(m);
    // Something else that was cut says nothing about the ids.
    s.setMail(mail({ messageId: "<m2@x>", subject: "x".repeat(3000) }));
    await s.notify(note("in2"));
    expect(last().truncated).toBe(true);
    expect(last().citedIdsCut).toBeUndefined();
  });

  test("the first of very many says what the mail is filed by", async () => {
    const s = await setup({ onInbound: true });
    await s.sendMessage();
    const [ours] = await s.messages();
    const ids = Array.from({ length: 80 }, (_, i) => `<r${i}@x>`);
    const references = [String(ours?.rfcMessageId), ...ids];
    s.setMail(mail({ references }));
    await s.notify(note("in1"));
    const first = last();
    expect(first.citedSent?.map((m) => m.messageId)).toEqual([ours?._id]);
    expect(first.threadId).toBe(first.citedSent?.[0]?.threadId);
    // Another delivery of it is the same mail.
    await s.notify(note("in2", { recipients: ["other@example.com"] }));
    expect(receivedInbound).toHaveLength(2);
    expect(last().mailKey).toBe(first.mailKey);
  });

  /** Stores `count` messages like `m`, in the component's own table. */
  const storeLike = (
    s: Awaited<ReturnType<typeof setup>>,
    { _id, _creationTime, ...m }: Doc<"messages">,
    ids: string[],
  ) =>
    s.inComponent(async (ctx) => {
      const db = ctx.db as unknown as {
        insert: (table: string, doc: object) => Promise<string>;
      };
      for (const rfcMessageId of ids) {
        await db.insert("messages", { ...m, rfcMessageId });
      }
    });

  test("as many as fit in the queue are named, and it says that some are missing", async () => {
    const s = await setup({ onInbound: true, transactionLimits: true });
    const tags = Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [
        `k${i}`.padEnd(64, "k"),
        "v".repeat(256),
      ]),
    );
    await s.sendMessage({ tags });
    const [ours] = await s.messages();
    if (!ours) throw new Error("not stored");
    const ids = Array.from({ length: 49 }, (_, i) => `<o${i}@x>`);
    await storeLike(s, ours, ids);
    s.setMail(mail({ references: [...ids, ours.rfcMessageId] }));
    await s.notify(note());
    const m = last();
    expect(m.parent).toEqual(m.citedSent?.[0]);
    expect(m.parent?.messageId).toBe(ours._id);
    expect(m.citedSent?.length).toBeGreaterThanOrEqual(3);
    expect(m.citedSent?.length).toBeLessThan(50);
    expect(m.citedSentCut).toBe(true);
    expect(m.citedIds).toHaveLength(50);
    expect(m.citedIdsCut).toBeUndefined();
  });

  test("when others' mail uses the room up, it says that some may be missing", async () => {
    const s = await setup({ onInbound: true, transactionLimits: true });
    const near = await s.sendMessage();
    const far = await s.sendMessage();
    const [a, b] = await s.messages();
    const headers = Array.from({ length: 7 }, () => ({
      name: "X-Big",
      value: "x".repeat(8000),
    }));
    // Close to the most that a message can have.
    s.setMail(
      mail({
        messageId: "<seed@x>",
        headers,
        to: Array.from({ length: 330 }, (_, i) => ({
          address: `${"a".repeat(180)}${i}@example.com`,
        })),
      }),
    );
    await s.notify(note("seed"));
    const seed = (await s.messages()).at(-1);
    if (!seed || !a || !b) throw new Error("not stored");
    const ids = Array.from({ length: 48 }, (_, i) => `<big${i}@x>`);
    for (const id of ids) await storeLike(s, seed, [id, id]);
    await storeLike(
      s,
      { ...seed, threadId: "t" },
      Array.from({ length: 45 }, () => "<m1@example.com>"),
    );
    s.setMail(
      mail({
        references: [b.rfcMessageId, ...ids, a.rfcMessageId] as string[],
      }),
    );
    await s.notify(note());
    const taken = (await s.rows()).at(-1);
    expect([taken?.state, taken?.failure]).toEqual(["handled", undefined]);
    expect(sentAs(last())).toEqual([near]);
    expect(last().parent?.messageId).toBe(near);
    expect(last().citedSentCut).toBe(true);
    expect(far).toBe(b._id);
  }, 30_000);

  test("thousands of ids and very long ones take linear time", async () => {
    const s = await setup({ onInbound: true });
    const id = await s.sendMessage();
    const rfc = (await s.messages())[0]?.rfcMessageId as string;
    const cited = `${"<r@x> ".repeat(20_000)}<${"a".repeat(100_000)}> ${rfc}`;
    s.setFetch(async () =>
      parseMime(
        new TextEncoder().encode(
          [
            "From: bob@example.com",
            `Message-ID: <${"m".repeat(100_000)}@x>`,
            `In-Reply-To: ${cited}`,
            `References: ${cited}`,
            "",
            "hi",
          ].join("\r\n"),
        ).buffer as ArrayBuffer,
      ),
    );
    const start = vi.getRealSystemTime();
    await s.notify(note());
    expect(vi.getRealSystemTime() - start).toBeLessThan(3000);
    const m = last();
    expect(m.citedIds).toEqual([rfc, "<r@x>"]);
    expect(m.citedIdsCut).toBe(true);
    expect(m.mailId).toMatch(/@convex-email\.invalid>$/);
    expect(sentAs(m)).toEqual([id]);
  });
});

describe("account-level routes", () => {
  test("a reply with no route tenant adopts its parent's tenant", async () => {
    const s = await setup({ onInbound: true });
    const outId = await s.sendMessage({
      tenant: "A",
      tags: { ticketId: "t1" },
    });
    const [out] = await s.messages();
    s.setMail(
      mail({
        messageId: "<r1@example.com>",
        inReplyTo: out?.rfcMessageId,
        references: [out?.rfcMessageId as string],
      }),
    );
    await s.notifyIn(undefined, note());
    const m = last();
    expect(m.tenant).toBe("A");
    expect(m.tenantAdopted).toBe(true);
    expect(m.parent?.messageId).toBe(outId);
    expect(m.threadId).toBe(out?.threadId);
    const [row] = await s.rows();
    expect(row?.tenant).toBe("A");
    const stored = (await s.messages()).find((x) => x.direction === "inbound");
    expect(stored?.tenant).toBe("A");
    // A second copy of the same reply is still recognised as a duplicate.
    await s.notifyIn(undefined, note("in2"));
    expect(receivedInbound).toHaveLength(1);
  });

  test("a redelivery of adopted mail is a no-op: no row, no fetch", async () => {
    const s = await setup({ onInbound: true });
    await s.sendMessage({ tenant: "A" });
    const [out] = await s.messages();
    s.setMail(
      mail({ messageId: "<r1@example.com>", inReplyTo: out?.rfcMessageId }),
    );
    await s.notifyIn(undefined, note());
    expect(last().tenantAdopted).toBe(true);
    // The provider sends the same notification again, still with no tenant.
    await s.notifyIn(undefined, note());
    expect(await s.rows()).toHaveLength(1);
    expect(s.fetches).toHaveLength(1);
    expect(
      (await s.messages()).filter((m) => m.direction === "inbound"),
    ).toHaveLength(1);
  });

  test("a redelivery of adopted mail with no Message-ID is stored once", async () => {
    const s = await setup({ onInbound: true });
    await s.sendMessage({ tenant: "A" });
    const [out] = await s.messages();
    s.setMail(mail({ messageId: undefined, inReplyTo: out?.rfcMessageId }));
    await s.notifyIn(undefined, note());
    expect(last().tenantAdopted).toBe(true);
    await s.notifyIn(undefined, note());
    expect(
      (await s.messages()).filter((m) => m.direction === "inbound"),
    ).toHaveLength(1);
    expect(receivedInbound).toHaveLength(1);
  });

  test("a tenant route's row does not swallow a no-tenant notification", async () => {
    const s = await setup({ onInbound: true });
    await s.sendMessage({ tenant: "A" });
    const [out] = await s.messages();
    s.setMail(
      mail({ messageId: "<r1@example.com>", inReplyTo: out?.rfcMessageId }),
    );
    await s.notifyIn("A", note());
    expect(last().tenantAdopted).toBeUndefined();
    // The same provider id on an account-level route: a row per route.
    await s.notifyIn(undefined, note());
    expect(await s.rows()).toHaveLength(2);
    expect(s.fetches).toHaveLength(2);
  });

  test("a stranger quoting our Message-ID gets neither tenant nor parent", async () => {
    const s = await setup({ onInbound: true });
    await s.sendMessage({ tenant: "A", tags: { ticketId: "secret" } });
    const [out] = await s.messages();
    s.setMail(
      mail({
        messageId: "<r1@example.com>",
        from: { address: "mallory@evil.io" },
        inReplyTo: out?.rfcMessageId,
        references: [out?.rfcMessageId as string],
      }),
    );
    await s.notifyIn(undefined, note());
    const m = last();
    expect(m.tenant).toBeUndefined();
    expect(m.tenantAdopted).toBeUndefined();
    expect(m.parent).toBeUndefined();
    const [row] = await s.rows();
    expect(row?.tenant).toBeUndefined();
  });

  test("a route tenant is not marked adopted", async () => {
    const s = await setup({ onInbound: true });
    await s.sendMessage({ tenant: "A" });
    const [out] = await s.messages();
    s.setMail(mail({ inReplyTo: out?.rfcMessageId }));
    await s.notifyIn("A", note());
    expect(last().parent).toBeDefined();
    expect(last().tenantAdopted).toBeUndefined();
  });

  test("an ambiguous Message-ID across tenants is adopted by none", async () => {
    const s = await setup({ onInbound: true });
    s.fake.send = async () => ({
      ok: true,
      providerId: "p1",
      rfcMessageId: "<same@mail.example.com>",
    });
    await s.sendMessage({ tenant: "A" });
    await s.sendMessage({ tenant: "B" });
    s.setMail(
      mail({
        messageId: "<r1@example.com>",
        inReplyTo: "<same@mail.example.com>",
      }),
    );
    await s.notifyIn(undefined, note());
    expect(last().tenant).toBeUndefined();
    expect(last().parent).toBeUndefined();
  });

  test("a route tenant is never replaced by the parent's", async () => {
    const s = await setup({ onInbound: true });
    await s.sendMessage({ tenant: "A" });
    const [out] = await s.messages();
    s.setMail(mail({ inReplyTo: out?.rfcMessageId }));
    await s.notifyIn("B", note());
    expect(last().tenant).toBe("B");
    expect(last().parent).toBeUndefined();
  });
});

describe("hostile Message-IDs", () => {
  test("a 100 KB run of > is dropped in linear time", async () => {
    const s = await setup({ onInbound: true });
    const hostile = `${">".repeat(100_000)}x`;
    const refs = Array.from({ length: 5000 }, (_, i) => `<r${i}@x>`);
    s.setMail(
      mail({
        messageId: hostile,
        inReplyTo: hostile,
        references: [...refs, hostile, "<last@x>"],
      }),
    );
    // Wall-clock time: fake timers move Date and hrtime while draining.
    const start = vi.getRealSystemTime();
    await s.notify(note());
    expect(vi.getRealSystemTime() - start).toBeLessThan(2000);
    const [msg] = await s.messages();
    // No id has a bracket in it, so there they are left out.
    expect(msg?.rfcMessageId).toBe("<x>");
    expect(msg?.inReplyTo).toBe("<x>");
    expect(msg?.truncated).toBe(true);
    // Only the first and the last 49 are looked at; the hostile one is dropped.
    expect(msg?.references).toHaveLength(49);
    expect(msg?.references.at(-1)).toBe("<last@x>");
  });
});

const awsHtml = readFileSync(
  new URL(
    "../../test/fixtures/html/aws-root-email-change.html",
    import.meta.url,
  ),
  "utf8",
);
const CONSOLE_URL =
  "https://console.example.com/account/root-email?id=111122223333";

/** The checks every HTML-only AWS-style message must pass in the app's hands. */
function expectDerivedAwsText(m: InboundForApp) {
  expect(m.textFromHtml).toBe(true);
  const text = m.text ?? "";
  expect(text).toContain(
    "We received a request to change the root user email address for account 111122223333.",
  );
  expect(text).toContain("If you did not make this request, cancel it at");
  expect(text).toContain("Thank you,\nExample Web Services Team");
  expect(text).toContain(CONSOLE_URL);
  expect(text).toContain("Privacy Policy [https://example.com/privacy]");
  // Starts at the body's first sentence: neither the <title> nor the hidden
  // preheader is part of the text.
  expect(text.startsWith("Hello,")).toBe(true);
  expect(text).not.toContain("Root user email address change");
  expect(text).not.toContain("Your root user email address is changing");
  expect(text).not.toContain("<");
  expect(text).not.toContain("track.example.net");
  expect(text).not.toContain("logo.png");
  expect(text).not.toContain("font-family");
  expect(text).not.toContain("\u200c");
  expect(text).not.toMatch(/\n{3,}/);
}

describe("text derived from HTML-only mail", () => {
  test("the fake-adapter path derives text and flags it", async () => {
    const s = await setup({ onInbound: true });
    s.setMail(mail({ text: undefined, html: awsHtml }));
    await s.notify(note());
    const m = last();
    expectDerivedAwsText(m);
    const [msg] = await s.messages();
    expect(msg?.textFromHtml).toBe(true);
    expect(await s.text(msg?.textStorageId)).toBe(m.text);
    // The stored HTML is still the cleaned HTML, not the text.
    expect(await s.text(msg?.htmlStorageId)).toContain("<");
    // get agrees with the message the app received.
    const view = await s.t.query(s.email.queries.get, {
      messageId: m.messageId as Id<"messages">,
    });
    expect(view?.textFromHtml).toBe(true);
  });

  test("the Resend Receiving API with text: null", async () => {
    const s = await setup({ onInbound: true });
    const api = {
      ...receivingEmail,
      attachments: [],
      text: null,
      html: awsHtml,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(api), { status: 200 })),
    );
    s.setFetch((creds, n, keep) =>
      resendAdapter.fetchInbound(
        creds as unknown as ResendCredentials,
        n,
        keep,
      ),
    );
    await s.notify(note());
    expectDerivedAwsText(last());
  });

  test("the SES path with a text/html-only MIME message", async () => {
    const s = await setup({ onInbound: true });
    const ses: SesCredentials = {
      provider: "ses",
      region: "eu-west-1",
      accessKeyId: "AKIATESTACCESSKEY1234",
      secretAccessKey: "test/secret+access/key/value0123456789abcdef",
      configurationSets: { transactional: "tx", bulk: "bulk" },
      trustedTopicArns: ["arn:aws:sns:eu-west-1:123456789012:ses-events"],
      inboundBuckets: ["my-inbound-bucket"],
    };
    const eml = [
      "From: Example Web Services <no-reply@example.com>",
      "To: support@example.com",
      "Subject: Root user email address change",
      "Message-ID: <aws-1@example.com>",
      "Date: Thu, 03 Dec 2026 12:00:00 +0000",
      "MIME-Version: 1.0",
      "Content-Type: text/html; charset=utf-8",
      "Content-Transfer-Encoding: 8bit",
      "",
      awsHtml.replace(/\n/g, "\r\n"),
      "",
    ].join("\r\n");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(eml, { status: 200 })),
    );
    // The row is routed by this suite's fake Resend webhook; the fetch itself
    // is the real SES adapter (signed S3 GET, then the MIME parse).
    s.setFetch((_creds, n, keep) => sesAdapter.fetchInbound(ses, n, keep));
    await s.notify(
      note("ses1", {
        location: { kind: "s3", bucket: "my-inbound-bucket", key: "mail/ses1" },
      }),
    );
    expectDerivedAwsText(last());
  });

  test("receiveRaw with a text/html-only MIME message", async () => {
    const s = await setup({ onInbound: true });
    const eml = [
      "From: no-reply@example.com",
      "To: support@example.com",
      "Subject: Root user email address change",
      "Message-ID: <aws-2@example.com>",
      "MIME-Version: 1.0",
      "Content-Type: text/html; charset=utf-8",
      "",
      awsHtml.replace(/\n/g, "\r\n"),
      "",
    ].join("\r\n");
    await s.t.action(s.email.inbound.receiveRaw, {
      config: s.config,
      mime: new TextEncoder().encode(eml).buffer as ArrayBuffer,
      source: "mailbox-router",
    });
    await s.drain();
    expectDerivedAwsText(last());
  });

  test("a real text part is kept verbatim and nothing is flagged", async () => {
    const s = await setup({ onInbound: true });
    s.setMail(mail({ text: "  Real text\n", html: awsHtml }));
    await s.notify(note());
    const m = last();
    expect(m.text).toBe("  Real text\n");
    expect("textFromHtml" in m).toBe(false);
    const [msg] = await s.messages();
    expect(msg?.textFromHtml).toBeUndefined();
    const view = await s.t.query(s.email.queries.get, {
      messageId: m.messageId as Id<"messages">,
    });
    expect(view?.textFromHtml).toBe(false);
  });

  test("an empty or whitespace-only text part counts as absent", async () => {
    for (const blank of ["", " \n\t "]) {
      resetScript();
      const s = await setup({ onInbound: true });
      s.setMail(mail({ text: blank, html: "<p>from html</p>" }));
      await s.notify(note());
      expect(last().text).toBe("from html");
      expect(last().textFromHtml).toBe(true);
      vi.useRealTimers();
    }
  });

  test.each([
    ["zero-width characters", "\u200b\u200c\u200d\u2060\ufeff"],
    ["soft hyphens", "\u00ad \u00ad\r\n"],
    ["variation selectors", "\ufe0f\ufe00\u{e0100}\u180b"],
    ["direction marks", "\u200e\u200f\u061c\u202e\u2066\u2069"],
    ["blanks", "\u00a0\u2003\u3000\u2028\u2029\u0085\u2800\u3164\u115f"],
    ["control characters", "\u0000\u0007\t"],
    ["a preheader's padding", "\u034f\u200c\u00a0".repeat(200)],
  ])(
    "a text part with nothing that shows counts as absent: %s",
    async (_, blank) => {
      const s = await setup({ onInbound: true });
      const html =
        '<head><title>TITLE</title></head><div style="display:none">HIDDEN</div><p>from html</p>';
      s.setMail(mail({ text: blank, html }));
      await s.notify(note());
      expect(last().text).toBe("from html");
      expect(last().textFromHtml).toBe(true);
    },
  );

  test.each([
    ["an emoji of several characters", "\u200b\u2764\ufe0f\u200d\u{1f525}"],
    ["one character", "\u200b.\u200b"],
    ["a letter that reads from right to left", "\u200f\u05d0"],
  ])("a text part with %s is kept as it came", async (_, text) => {
    const s = await setup({ onInbound: true });
    s.setMail(mail({ text, html: "<p>from html</p>" }));
    await s.notify(note());
    expect(last().text).toBe(text);
    expect(last()).not.toHaveProperty("textFromHtml");
  });

  test.each([
    ["an image", '<img src="https://t.example/p.gif" alt="logo">'],
    ["a hidden part and a title", "<title>T</title><p hidden>HIDDEN</p>"],
    ["direction marks", "<p>\u200e\u202e</p>"],
    ["a blank pattern", "<p>\u2800</p>"],
  ])("HTML that shows nothing leaves the text part: %s", async (_, html) => {
    for (const text of ["\u200b\n", undefined]) {
      resetScript();
      const s = await setup({ onInbound: true });
      s.setMail(mail({ text, html }));
      await s.notify(note());
      expect(last().text).toBe(text);
      expect(last()).not.toHaveProperty("textFromHtml");
      vi.useRealTimers();
    }
  });

  test("neither part: text stays absent", async () => {
    const s = await setup({ onInbound: true });
    s.setMail(mail({ text: undefined, html: undefined }));
    await s.notify(note());
    const m = last();
    expect(m.text).toBeUndefined();
    expect("textFromHtml" in m).toBe(false);
    const [msg] = await s.messages();
    expect(msg?.textStorageId).toBeUndefined();
  });

  test("HTML with no readable content derives nothing", async () => {
    const s = await setup({ onInbound: true });
    s.setMail(
      mail({
        text: undefined,
        html: '<img src="https://t.example/p.gif" width="1" height="1">',
      }),
    );
    await s.notify(note());
    const m = last();
    expect(m.text).toBeUndefined();
    expect("textFromHtml" in m).toBe(false);
  });

  test("derived text goes by reference with the bodies, and is bounded", async () => {
    const s = await setup({ onInbound: true });
    const html = `<p>${"é".repeat(700 * 1024)}</p>`;
    s.setMail(mail({ text: undefined, html }));
    await s.notify(note());
    const m = last();
    expect(m.bodyByReference).toBe(true);
    expect(m.text).toBeUndefined();
    expect(m.textFromHtml).toBe(true);
    // 1 MiB of UTF-8 at most: cut, and the message says so.
    expect(m.truncated).toBe(true);
    const [msg] = await s.messages();
    const stored = (await s.text(msg?.textStorageId)) ?? "";
    expect(new TextEncoder().encode(stored).byteLength).toBeLessThanOrEqual(
      1024 * 1024,
    );
    expect(stored.length).toBeGreaterThan(0);
  });

  test("HTML past the 2 MiB input cap is not read, and the message is truncated", async () => {
    const s = await setup({ onInbound: true });
    const html = `<p>early</p><p>${"x".repeat(2 * 1024 * 1024)}</p><p>LATE</p>`;
    s.setMail(mail({ text: undefined, html }));
    await s.notify(note());
    const m = last();
    expect(m.textFromHtml).toBe(true);
    expect(m.truncated).toBe(true);
    const [msg] = await s.messages();
    const stored = (await s.text(msg?.textStorageId)) ?? "";
    expect(stored.startsWith("early")).toBe(true);
    expect(stored).not.toContain("LATE");
    // The stored HTML itself is whole.
    expect(await s.text(msg?.htmlStorageId)).toContain("LATE");
  });

  test("a retry hands the app the same derived text and flag", async () => {
    const s = await setup({ onInbound: true });
    script.onInbound = () => ({ handled: false });
    s.setMail(mail({ text: undefined, html: "<p>hello</p>" }));
    await s.notify(note());
    const [row] = await s.rows();
    await s.t.action(s.email.inbound.retry, { id: row?._id as string });
    await s.drain();
    expect(receivedInbound).toHaveLength(2);
    expect(last().text).toBe("hello");
    expect(last().textFromHtml).toBe(true);
  });
});

describe("listUnhandled cursor", () => {
  type Listed = { id: string; receivedAt: number; state: string };

  /** Seeds inbound rows directly, alternating `unhandled` and `failed`. */
  const seed = async (
    s: Awaited<ReturnType<typeof setup>>,
    n: number,
    over: {
      tenant?: string;
      providerId?: string;
      state?: "unhandled" | "failed";
    } = {},
  ): Promise<string[]> => {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      ids.push(
        await s.inComponent(async (ctx) =>
          (
            ctx.db as unknown as {
              insert: (t: string, d: object) => Promise<string>;
            }
          ).insert("inbound", {
            provider: "resend",
            providerId: `${over.providerId ?? "p"}${i}`,
            tenant: over.tenant,
            state: over.state ?? (i % 2 === 0 ? "unhandled" : "failed"),
          }),
        ),
      );
    }
    return ids;
  };

  const list = (
    s: Awaited<ReturnType<typeof setup>>,
    args: {
      tenant?: string;
      limit: number;
      after?: { receivedAt: number; id: string };
    },
  ) =>
    s.t.query(s.email.inbound.listUnhandled, args as never) as Promise<
      Listed[]
    >;

  /** Pages through with `limit`, passing back each page's last row. */
  const walk = async (
    s: Awaited<ReturnType<typeof setup>>,
    limit: number,
    tenant?: string,
  ): Promise<Listed[]> => {
    const seen: Listed[] = [];
    let after: { receivedAt: number; id: string } | undefined;
    for (let guard = 0; guard < 20; guard++) {
      const page = await list(s, { tenant, limit, after });
      seen.push(...page);
      if (page.length < limit) break;
      const last = page[page.length - 1] as Listed;
      after = { receivedAt: last.receivedAt, id: last.id };
    }
    return seen;
  };

  test("paging visits every row of both states once, oldest first", async () => {
    const s = await setup();
    const ids = await seed(s, 5);
    const seen = await walk(s, 2);
    expect(seen.map((r) => r.id)).toEqual(ids);
    expect(seen.map((r) => r.state)).toEqual([
      "unhandled",
      "failed",
      "unhandled",
      "failed",
      "unhandled",
    ]);
    const times = seen.map((r) => r.receivedAt);
    expect(times).toEqual([...times].sort((a, b) => a - b));
  });

  test("a run of one state is paged through, not cut short", async () => {
    const s = await setup();
    const ids = await seed(s, 4, { state: "unhandled" });
    expect((await walk(s, 2)).map((r) => r.id)).toEqual(ids);
  });

  test("a cursor at the newest row gives an empty page", async () => {
    const s = await setup();
    await seed(s, 5);
    const all = await list(s, { limit: 10 });
    const newest = all[all.length - 1] as Listed;
    expect(
      await list(s, {
        limit: 10,
        after: { receivedAt: newest.receivedAt, id: newest.id },
      }),
    ).toEqual([]);
  });

  test("without after the call is unchanged: the oldest rows, at most limit", async () => {
    const s = await setup();
    const ids = await seed(s, 5);
    expect((await list(s, { limit: 3 })).map((r) => r.id)).toEqual(
      ids.slice(0, 3),
    );
    expect((await list(s, { limit: 10 })).map((r) => r.id)).toEqual(ids);
  });

  test("after.receivedAt must be a finite number", async () => {
    const s = await setup();
    const [id] = await seed(s, 1);
    for (const receivedAt of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      await expect(
        list(s, { limit: 2, after: { receivedAt, id: id as string } }),
      ).rejects.toThrow("after.receivedAt must be a finite number");
    }
  });

  test("tenant and after together page only that tenant's rows", async () => {
    const s = await setup();
    await seed(s, 3, { providerId: "none" });
    const acme = await seed(s, 5, { tenant: "acme", providerId: "acme" });
    await seed(s, 2, { providerId: "late" });
    const seen = await walk(s, 2, "acme");
    expect(seen.map((r) => r.id)).toEqual(acme);
    expect((await walk(s, 2)).length).toBe(5);
  });
});

describe("one mail delivered more than once", () => {
  const A = "support@example.com";
  const B = "sales@example.com";
  const C = "billing@example.com";

  /** SES's notification `id` for a delivery to `recipients`. */
  const delivery = (id: string, ...recipients: string[]) => {
    const { inbound } = sesAdapter.parseWebhook(
      {
        ...sesReceived,
        mail: {
          ...sesReceived.mail,
          messageId: id,
          destination: recipients,
        },
        receipt: {
          ...sesReceived.receipt,
          recipients,
          action: { ...sesReceived.receipt.action, objectKey: `mail/${id}` },
        },
      },
      `sns-${id}`,
      {},
    );
    expect(inbound).toHaveLength(1);
    return inbound[0] as InboundNotification;
  };

  /** `deliver` hands over one delivery, as SES does, and waits for it. */
  const received = async (opts: Parameters<typeof setup>[0] = {}) => {
    const s = await setup({ onInbound: true, ...opts });
    setAdapterForTesting("ses", s.fake);
    script.respond = (call) =>
      call.provider === "ses" ? { provider: "ses" } : RESEND;
    const deliver = async (id: string, ...recipients: string[]) => {
      await s.ingest("ses", delivery(id, ...recipients));
      await s.drain();
    };
    const blobs = async () =>
      (await s.inComponent((ctx) =>
        ctx.db.system.query("_storage").collect(),
      )) as { _id: string }[];
    return { ...s, deliver, blobs };
  };

  const got = () => receivedInbound as InboundForApp[];
  const deliveredTo = () => got().map((m) => m.deliveredTo);

  test("two addresses in two deliveries: both reach the app", async () => {
    const s = await received();
    await s.deliver("ses1", A);
    await s.deliver("ses2", B);
    expect(deliveredTo()).toEqual([[A], [B]]);
    const messages = await s.messages();
    expect(messages).toHaveLength(2);
    expect(got().map((m) => m.messageId)).toEqual(messages.map((m) => m._id));
    const rows = await s.rows();
    expect(rows.map((r) => [r.state, r.messageId])).toEqual(
      messages.map((m) => ["handled", m._id]),
    );
    expect(messages.map((m) => m.inboundId)).toEqual(rows.map((r) => r._id));
    // The same mail, not another one that reuses its Message-ID.
    expect(rows.map((r) => r.appNote)).toEqual([undefined, undefined]);
    expect(messages.map((m) => m.messageIdReused)).toEqual([
      undefined,
      undefined,
    ]);
    // Each has files of its own.
    expect(messages[0]?.textStorageId).not.toBe(messages[1]?.textStorageId);
  });

  test("two deliveries in one go both reach the app", async () => {
    const s = await received();
    await s.ingest("ses", delivery("ses1", A), delivery("ses2", B));
    await s.drain();
    expect(deliveredTo().flat().sort()).toEqual([B, A].sort());
  });

  test("a delivery repeated is one message, with the same id or another", async () => {
    const s = await received();
    await s.deliver("ses1", A);
    await s.deliver("ses2", B);
    const messages = await s.messages();
    const blobs = await s.blobs();
    await s.deliver("ses1", A);
    expect(await s.rows()).toHaveLength(2);
    await s.deliver("ses3", "Sales@Example.com");
    await s.deliver("ses4", A);
    await s.deliver("ses5", A, B);
    expect(receivedInbound).toHaveLength(2);
    expect(await s.messages()).toEqual(messages);
    expect(await s.blobs()).toEqual(blobs);
    const rows = (await s.rows()).slice(2);
    expect(rows.map((r) => r.appNote)).toEqual(
      Array(3).fill("duplicate of a stored message with the same Message-ID"),
    );
    // Each names the message its address got.
    expect(rows[0]?.messageId).toBe(messages[1]?._id);
    expect(rows[1]?.messageId).toBe(messages[0]?._id);
  });

  test("a part of an earlier delivery's addresses is a duplicate", async () => {
    const s = await received();
    await s.deliver("ses1", A, B);
    await s.deliver("ses2", B);
    expect(deliveredTo()).toEqual([[A, B]]);
    expect(await s.messages()).toHaveLength(1);
  });

  test("with a part of its addresses new, a message names only those", async () => {
    const s = await received();
    await s.deliver("ses1", A);
    script.onInbound = () => ({ handled: false });
    await s.deliver("ses2", B, A, C);
    expect(deliveredTo()).toEqual([[A], [B, C]]);
    // The same again on a retry, whatever has become of the first by then.
    const [first, second] = await s.rows();
    await s.t.mutation(s.email.purge.inbound, { id: first?._id as string });
    await s.t.action(s.email.inbound.retry, { id: second?._id as string });
    await s.drain();
    expect(deliveredTo()).toEqual([[A], [B, C], [B, C]]);
    // Every address has had it.
    await s.deliver("ses3", C, B);
    expect(receivedInbound).toHaveLength(3);
  });

  const LONG = `${"x".repeat(400)}@example.com`;

  test("a delivery to an address that is too long still reaches the app, once", async () => {
    const s = await received();
    await s.deliver("ses1", A);
    await s.deliver("ses2", LONG);
    await s.deliver("ses3", LONG, A);
    await s.deliver("ses4", LONG, B);
    expect(got().map((m) => [m.deliveredTo, m.deliveredToCut])).toEqual([
      [[A], undefined],
      [[], true],
      // The one that is missing here was so in the second too.
      [[B], undefined],
    ]);
  });

  test("with a part of its addresses new, it still says that one is missing", async () => {
    const s = await received();
    script.onInbound = () => ({ handled: false });
    await s.deliver("ses1", A);
    await s.deliver("ses2", A, B, LONG);
    expect([last().deliveredTo, last().deliveredToCut]).toEqual([[B], true]);
    const [, row] = await s.rows();
    await s.t.action(s.email.inbound.retry, { id: row?._id } as never);
    await s.drain();
    expect(got()).toHaveLength(3);
    expect(got()[2]).toEqual(got()[1]);
  });

  test("addresses past the first 500 come with the next delivery", async () => {
    const s = await received();
    const many = Array.from({ length: 600 }, (_, i) => `u${i}@example.com`);
    for (const id of ["ses1", "ses2", "ses3"]) await s.deliver(id, ...many);
    expect(deliveredTo()).toEqual([many.slice(0, 500), many.slice(500)]);
    expect(got().map((m) => m.deliveredToCut)).toEqual([true, undefined]);
    expect(last().copies).toEqual([got()[0]?.messageId]);
  });

  test("a cleaned-up message still counts", async () => {
    const s = await received();
    await s.deliver("ses1", A, B);
    vi.setSystemTime(Date.now() + 1000);
    await s.t.mutation(s.email.cleanup.run, { olderThanMs: 0 });
    expect((await s.messages())[0]?.bodiesPurgedAt).toBeDefined();
    await s.deliver("ses1", A, B);
    await s.deliver("ses2", B);
    expect(receivedInbound).toHaveLength(1);
    await s.deliver("ses3", C);
    expect(deliveredTo()).toEqual([[A, B], [C]]);
    expect(last().text).toBe("hi");
  });

  test("purging one leaves the other, and its notification stays known", async () => {
    const s = await received();
    s.setMail(mail({ references: ["<root@x>"] }));
    await s.deliver("ses1", A);
    await s.deliver("ses2", B);
    const [first, second] = await s.messages();
    await s.t.mutation(s.email.purge.inbound, { id: first?._id as string });
    expect(await s.messages()).toEqual([second]);
    expect(await s.text(second?.textStorageId)).toBe("hi");
    await s.deliver("ses1", A);
    await s.deliver("ses2", B);
    await s.deliver("ses3", B);
    expect(receivedInbound).toHaveLength(2);
    expect(await s.messages()).toHaveLength(1);
    // A later answer still finds the thread, by the one that is left.
    s.setMail(mail({ messageId: "<re@x>", inReplyTo: "<m1@example.com>" }));
    await s.deliver("ses4", B);
    expect(last().threadId).toBe("<root@x>");
  });

  const retry = async (s: Awaited<ReturnType<typeof setup>>, index: number) => {
    const row = (await s.rows())[index];
    await s.t.action(s.email.inbound.retry, { id: row?._id as string });
  };

  describe("mailKey", () => {
    const keys = () => got().map((m) => m.mailKey);
    const patch = (
      s: Awaited<ReturnType<typeof setup>>,
      id: string | undefined,
      doc: Partial<Doc<"messages">>,
    ) =>
      s.inComponent((ctx) =>
        (
          ctx.db as unknown as {
            patch: (id: string, doc: object) => Promise<void>;
          }
        ).patch(id as string, doc),
      );

    // An app stores it: it may not change from one version to the next.
    test("is what it was for a mail that has no text", async () => {
      const s = await setup({ onInbound: true });
      s.setMail(mail({ text: undefined }));
      await s.notify(note());
      expect(keys()).toEqual([
        "1131eb9761b0d4259adf6282efc8d939115e2f52fb3a2fa3f5fa39c12bc2d356",
      ]);
    });

    test("is the same for each delivery, whatever is stored by then", async () => {
      const s = await received();
      await s.deliver("ses1", A);
      await s.t.mutation(s.email.purge.inbound, {
        id: last().messageId,
      });
      await s.deliver("ses2", A);
      await s.deliver("ses3", B);
      const [key] = keys();
      expect(key).toMatch(/^[0-9a-f]{64}$/);
      expect(keys()).toEqual([key, key, key]);
      // Apps store it, so it must not change with the version. If this fails,
      // the mail that they know by then is new to them.
      expect(key).toBe(
        "9094f59bb7ad5ae6d960ac8d83d697b163247a474b2b757e85ce0814a325b1e4",
      );
    });

    test("of another mail is another, and so is each without a Message-ID", async () => {
      const s = await received();
      for (const [i, over] of [
        {},
        { messageId: "<m2@example.com>" },
        { text: "hi!" },
        { subject: "Hello." },
        { from: { address: "eve@x.io" } },
        { messageId: undefined },
        { messageId: undefined },
      ].entries()) {
        s.setMail(mail(over));
        await s.deliver(`ses${i}`, A);
      }
      expect(new Set(keys()).size).toBe(7);
    });

    test("doesn't depend on how a server writes the Message-ID", async () => {
      const s = await received();
      for (const [i, messageId] of [
        "<a b@x>",
        "<a\tb@x>",
        "<ab@x>",
      ].entries()) {
        s.setMail(mail({ messageId }));
        await s.deliver(`ses${i}`, A);
      }
      expect(got()).toHaveLength(3);
      expect(new Set(keys()).size).toBe(1);
    });

    test("is another in each tenant", async () => {
      const s = await setup({ onInbound: true });
      for (const tenant of [undefined, "", "A", "B"]) {
        await s.notifyIn(tenant, note());
      }
      expect(new Set(keys()).size).toBe(4);
    });

    const bob = (...headers: string[]) =>
      new TextEncoder().encode(
        [
          "From: bob@example.com",
          "Message-ID: <m1@example.com>",
          ...headers,
          "",
          "hi",
          "",
        ].join("\r\n"),
      ).buffer as ArrayBuffer;
    const many = Array.from({ length: 700 }, (_, i) => `a${i}@example.com`);
    const filler = Array.from({ length: 210 }, (_, i) => `X-Filler-${i}: x`);

    test.each<[string, string[], string[], string[]]>([
      [
        "a header over 8 KiB",
        [`To: ${[...many, "eve@x.io"].join(", ")}`],
        [`To: ${[...many, "carol@example.com"].join(", ")}`],
        [`To: ${[...many, "carol@example.com"].join(",\r\n\t")}`],
      ],
      [
        "a header behind too many others",
        [...filler, "Precedence: bulk"],
        [...filler, "Precedence: list"],
        [...filler, "Precedence:\r\n list"],
      ],
      [
        "more ids than are kept",
        [`References: <a@x> ${"<r@x> ".repeat(60)}`],
        [`References: <b@x> ${"<r@x> ".repeat(60)}`],
        [`References: <b@x>\r\n ${"<r@x>\r\n ".repeat(59)}<r@x>`],
      ],
    ])("counts what is cut when the mail is stored: %s", async (_, ...ways) => {
      const s = await received();
      for (const [i, headers] of ways.entries()) {
        s.setFetch(async () => await parseMime(bob(...headers)));
        // Addresses of their own, so that each is told.
        await s.deliver(`ses${i}`, `mx${i}@example.com`);
        expect(last().truncated).toBe(true);
      }
      const [other, one, folded] = keys();
      expect(one).not.toBe(other);
      expect(folded).toBe(one);
    });

    // What a server adds on the way, up to and over each limit of what is stored.
    const KiB = 1024;
    const hops = (n: number) =>
      Array.from({ length: n }, (_, i) => `Received: by mx${i}`);
    const blob = (size: number) => `X-Scan: ${"a".repeat(size)}`;
    test.each<[string, string[], string[]]>([
      ["as many headers as are kept", hops(197), hops(198)],
      ["many more", hops(1), hops(400)],
      ["a header's length", [blob(8 * KiB)], [blob(8 * KiB + 1)]],
      [
        "the length of a name",
        [`${"X".repeat(512)}: a`],
        [`${"X".repeat(513)}: a`],
      ],
      [
        "all headers' length",
        Array(7).fill(blob(8000)),
        Array(9).fill(blob(8000)),
      ],
    ])("doesn't depend on what servers add: %s", async (_, one, more) => {
      const s = await received();
      const cut: boolean[] = [];
      for (const [i, added] of [one, more].entries()) {
        for (const [j, mime] of [
          bob(...added, "Precedence: list"),
          // In front of them, as servers do, so that `From` is cut off itself.
          new TextEncoder().encode(
            [
              ...added,
              "From: bob@example.com",
              "Message-ID: <m1@example.com>",
              "Precedence: list",
              "",
              "hi",
              "",
            ].join("\r\n"),
          ).buffer as ArrayBuffer,
        ].entries()) {
          s.setFetch(async () => await parseMime(mime));
          await s.deliver(`ses${i}${j}`, `mx${i}${j}@example.com`);
          cut.push(last().truncated === true);
        }
      }
      expect(cut).toEqual([false, false, true, true]);
      expect(new Set(keys()).size).toBe(1);
    });

    const DAY = "Date: Thu, 31 Dec 2026 10:00:00 +0000";
    test.each<[string, string, string, number]>([
      ["one date in two zones", DAY, "Date: 31 Dec 2026 12:00 +0200", 1],
      [
        "a date as Resend writes it",
        DAY,
        'Date: "2026-12-31T10:00:00.000Z"',
        1,
      ],
      ["loose dates", "Date: x 1", "Date: y 1", 2],
      ["a comment behind a date", DAY, `${DAY} (UTC)`, 1],
      ["two comments in it", `${DAY} (one)`, `${DAY} (pay me)`, 1],
      ["a long comment, cut", DAY, `${DAY} (${"c".repeat(9000)})`, 1],
      ["a zone by name", DAY, DAY.replace("+0000", "GMT"), 1],
      ["white space in it", DAY, DAY.replace(" 2026 ", "  2026\r\n\t"), 1],
      [
        "a day that isn't",
        "Date: 31 Feb 2026 10:00 +0000",
        "Date: 3 Mar 2026 10:00 +0000",
        2,
      ],
      [
        "an id that is a person's address",
        "In-Reply-To: <bob@example.com>",
        "In-Reply-To: <bob@example.com> hello",
        2,
      ],
      [
        "a second References",
        "References: <a@x>",
        "References: <a@x>\r\nReferences: <b@x>",
        2,
      ],
    ])("is one or two, by %s", async (_, one, other, count) => {
      const s = await received();
      for (const [i, line] of [one, other].entries()) {
        s.setFetch(async () => await parseMime(bob(line)));
        await s.deliver(`ses${i}`, `mx${i}@example.com`);
      }
      expect(new Set(keys()).size).toBe(count);
    });

    test("tells the names in From and Reply-To apart when there are no headers", async () => {
      const s = await received();
      for (const [i, name] of ["Alice", "Mallory", "Mallory"].entries()) {
        const who = { address: "b@x.io", name };
        s.setMail(mail(i < 2 ? { from: who } : { replyTo: [who] }));
        await s.deliver(`ses${i}`, `mx${i}@example.com`);
      }
      expect(new Set(keys()).size).toBe(3);
    });

    test("is its own when the provider's answer wasn't whole", async () => {
      const s = await received();
      s.setMail(mail({ truncated: true }));
      await s.deliver("ses1", A);
      await s.deliver("ses2", B);
      expect(last().copies).toEqual([got()[0]?.messageId]);
      expect(new Set(keys()).size).toBe(2);
    });

    test("is its own where an earlier version didn't keep all that is compared", async () => {
      const s = await received();
      script.onInbound = () => ({ handled: false });
      const file = (contentType: string) => ({
        attachments: [
          {
            filename: "a",
            contentType,
            size: 1,
            disposition: "attachment" as const,
            content: new Uint8Array([1]).buffer as ArrayBuffer,
          },
        ],
      });
      for (const [i, type] of ["text/html", "text/plain"].entries()) {
        s.setMail(mail(file(type)));
        await s.deliver(`ses${i}`, A);
      }
      for (const m of await s.messages()) {
        await patch(s, m._id, { contentHash: m.contentHash?.split(".")[0] });
      }
      for (const i of [0, 1, 0]) {
        await retry(s, i);
        await s.drain();
      }
      const [html, plain, ...old] = keys();
      expect(new Set([html, plain, old[0], old[1]]).size).toBe(4);
      // The same each time the message is handed over.
      expect(old[2]).toBe(old[0]);
    });
  });

  describe("copies", () => {
    const copies = () => got().map((m) => m.copies);
    type Setup = Awaited<ReturnType<typeof received>>;
    const ids = async (s: Setup): Promise<string[]> =>
      (await s.messages()).map((m) => m._id);

    test("a later delivery names the earlier ones, oldest first", async () => {
      const s = await received();
      await s.deliver("ses1", A);
      await s.deliver("ses2", B);
      await s.deliver("ses3", C);
      const [a, b] = await ids(s);
      expect(copies()).toEqual([undefined, [a], [a, b]]);
      expect(got()[0]).not.toHaveProperty("copies");
    });

    test("a retry names later ones too, never itself", async () => {
      const s = await received();
      script.onInbound = () => ({ handled: false });
      await s.deliver("ses1", A);
      await s.deliver("ses2", B);
      await retry(s, 0);
      await s.drain();
      const [a, b] = await ids(s);
      expect(copies()).toEqual([undefined, [a], [b]]);
    });

    test("of two stored at once, the one handled last names the other", async () => {
      const s = await received();
      await s.ingest("ses", delivery("ses1", A), delivery("ses2", B));
      await s.drain();
      expect(got()).toHaveLength(2);
      expect(got()[1]?.copies).toEqual([got()[0]?.messageId]);
    });

    test("they are read when the hook runs, not when it is queued", async () => {
      const s = await received();
      script.onInbound = () => ({ handled: false });
      await s.deliver("ses1", A);
      await s.deliver("ses2", B);
      await s.deliver("ses3", C);
      const [a, b, c] = await ids(s);
      const purge = (id: string | undefined) =>
        s.t.mutation(s.email.purge.inbound, { id: id as string });
      await retry(s, 1);
      await purge(a);
      await s.drain();
      expect(last().messageId).toBe(b);
      expect(last().copies).toEqual([c]);
      // A call that outlives its own message still names the others.
      await retry(s, 1);
      await purge(b);
      await s.drain();
      expect(last().messageId).toBe(b);
      expect(last().copies).toEqual([c]);
    });

    test("a cleaned-up copy is still named", async () => {
      const s = await received();
      await s.deliver("ses1", A);
      vi.setSystemTime(Date.now() + 1000);
      await s.t.mutation(s.email.cleanup.run, { olderThanMs: 0 });
      await s.deliver("ses2", B);
      expect(last().copies).toEqual([(await ids(s))[0]]);
    });

    test("other mail with the same Message-ID is never named", async () => {
      const s = await received();
      const outId = await s.sendMessage();
      const out = (await s.messages())[0]?.rfcMessageId;
      s.setMail(mail({ messageId: out }));
      await s.deliver("ses1", A);
      s.setMail(mail({ messageId: out, text: "something else" }));
      await s.deliver("ses2", B);
      s.setMail(mail({ messageId: out, from: { address: "eve@x.io" } }));
      await s.deliver("ses3", B);
      s.setMail(mail({ messageId: out }));
      await s.notifyIn("acme", note("in4", { recipients: [B] }));
      expect(got()).toHaveLength(4);
      expect(copies()).toEqual([undefined, undefined, undefined, undefined]);
      expect(outId).toBeDefined();
    });

    test("at most 50 are named, the oldest", async () => {
      const s = await received({ transactionLimits: true });
      await s.deliver("ses1", A);
      const [message] = await s.messages();
      const [row] = await s.rows();
      if (!message || !row) throw new Error("not stored");
      await store(s, message, row, 60);
      await s.deliver("ses2", B);
      expect(last().copies).toEqual((await ids(s)).slice(0, 50));
    });

    test("those before the latest 500 messages of the Message-ID are not", async () => {
      const s = await received({ transactionLimits: true });
      await s.deliver("ses1", A);
      const [message] = await s.messages();
      const [row] = await s.rows();
      if (!message || !row) throw new Error("not stored");
      await store(s, { ...message, contentHash: "another" }, row, 498);
      await store(s, message, row, 3);
      await s.deliver("ses2", B);
      const all = await ids(s);
      expect(last().copies).toEqual(all.slice(499, 502));
    });

    test("nor those before the latest 4 MiB of them", async () => {
      const s = await received({ transactionLimits: true });
      await s.deliver("ses1", A);
      const [message] = await s.messages();
      const [row] = await s.rows();
      if (!message || !row) throw new Error("not stored");
      const headers = [{ name: "X-Big", value: "x".repeat(800_000) }];
      await store(s, { ...message, headers }, row, 8);
      await s.deliver("ses2", B);
      // The sixth of the large ones passes the limit.
      expect(last().copies).toEqual((await ids(s)).slice(3, 9));
    });
  });

  describe("a forged copy that comes first", () => {
    const PASS: Verdicts = { spf: "pass", dkim: "pass", dmarc: "pass" };
    /** Nothing that a forger couldn't get too: the domain has no DMARC. */
    const UNPROVED: Verdicts = { spf: "pass", dkim: "pass", dmarc: "none" };
    const DUPLICATE = "duplicate of a stored message with the same Message-ID";

    const judging = async (opts: Parameters<typeof setup>[0] = {}) => {
      const s = await received(opts);
      /** One delivery, with the verdicts SES gave this one. */
      const judged = async (
        id: string,
        verdicts: Verdicts | undefined,
        ...recipients: string[]
      ) => {
        await s.ingest("ses", { ...delivery(id, ...recipients), verdicts });
        await s.drain();
      };
      return { ...s, judged };
    };

    // Whatever a test here hands over: `mailKey` says what `copies` does.
    afterEach(() => {
      const told = got();
      for (const [i, later] of told.entries()) {
        for (const earlier of told.slice(0, i)) {
          // A retry hands the same one over again.
          if (earlier.messageId === later.messageId) continue;
          const pair = `${earlier.messageId} and ${later.messageId}`;
          const isCopy = later.copies?.includes(earlier.messageId) ?? false;
          const judgedAlike =
            JSON.stringify(earlier.verdicts) === JSON.stringify(later.verdicts);
          if (isCopy || judgedAlike) {
            expect(earlier.mailKey === later.mailKey, pair).toBe(isCopy);
          }
        }
      }
    });

    test.each<[string, Verdicts | undefined, Verdicts]>([
      ["DMARC failed", { ...PASS, dmarc: "fail" }, PASS],
      ["no DMARC result", { spf: "pass", dkim: "pass" }, PASS],
      ["no verdicts", undefined, PASS],
      ["another method passed", { spf: "pass" }, { dkim: "pass" }],
      ["a scan failed", { dkim: "pass", spam: "fail" }, { dkim: "pass" }],
      ["not scanned", { spf: "pass" }, { spf: "pass", virus: "pass" }],
      ["fail for none", { dmarc: "fail" }, { dmarc: "none" }],
      // A sender picks these by its own signature and envelope domain.
      ["a broken signature", { dkim: "permerror" }, { dkim: "none" }],
    ])("worse verified, it hides nothing: %s", async (_, forged, genuine) => {
      const s = await judging();
      await s.judged("ses1", forged, A);
      await s.judged("ses2", genuine, A);
      expect(deliveredTo()).toEqual([[A], [A]]);
      expect(last().verdicts).toEqual(genuine);
      // What the app did with the forged one is no reason to skip this one.
      expect(last()).not.toHaveProperty("copies");
      // But word for word it is this mail: the verdicts tell them apart.
      expect(last().mailKey).toBe(got()[0]?.mailKey);
      expect((await s.rows())[1]?.appNote).toBe(
        "Message-ID reused by a different message",
      );
      // From here on the genuine one is known.
      await s.judged("ses3", genuine, A);
      await s.judged("ses4", forged, A);
      expect(receivedInbound).toHaveLength(2);
      const [, kept] = await s.messages();
      const rows = (await s.rows()).slice(2);
      expect(rows.map((r) => r.appNote)).toEqual([DUPLICATE, DUPLICATE]);
      expect(rows[0]?.messageId).toBe(kept?._id);
    });

    const header = (name: string, value: string) => ({
      headers: [{ name, value }],
    });
    const file = (over: Partial<ParsedInbound["attachments"][number]>) => ({
      attachments: [
        {
          filename: "a.pdf",
          contentType: "application/pdf",
          size: 1,
          disposition: "attachment" as const,
          content: new Uint8Array([1]).buffer as ArrayBuffer,
          ...over,
        },
      ],
    });
    test.each<[string, Partial<ParsedInbound>, Partial<ParsedInbound>?]>([
      ["Reply-To", { replyTo: [{ address: "eve@x.io" }] }],
      ["In-Reply-To", { inReplyTo: "<other@x>" }],
      ["References", { references: ["<other@x>"] }],
      ["malformed headers", { malformedHeaders: true }],
      ["cut", { truncated: true }],
      // As written: the parsed fields don't say that there are two.
      [
        "a second From",
        {
          headers: [
            { name: "From", value: "eve@x.io" },
            { name: "From", value: "bob@example.com" },
          ],
        },
        header("From", "bob@example.com"),
      ],
      ["Reply-To as written", header("Reply-To", "nobody")],
      ["To", header("To", "other@example.com")],
      ["Cc", header("Cc", "eve@x.io")],
      ["Date", header("Date", "Thu, 1 Jan 2009 00:00:00 +0000")],
      ["an automatic reply", header("Auto-Submitted", "auto-replied")],
      ["bulk mail", header("PRECEDENCE", "bulk")],
      [
        "an attachment's type",
        file({ contentType: "text/html" }),
        file({ contentType: "application/pdf" }),
      ],
      ["an attachment shown inline", file({ disposition: "inline" }), file({})],
    ])(
      "as well verified, but different, it hides nothing: %s",
      async (_, forged, genuine = {}) => {
        const s = await judging();
        s.setMail(mail(forged));
        await s.judged("ses1", UNPROVED, A);
        s.setMail(mail(genuine));
        await s.judged("ses2", UNPROVED, A);
        await s.judged("ses3", UNPROVED, B);
        await s.judged("ses4", UNPROVED, A, B);
        expect(deliveredTo()).toEqual([[A], [A], [B]]);
        expect(got().map((m) => m.copies)).toEqual([
          undefined,
          undefined,
          [got()[1]?.messageId],
        ]);
      },
    );

    test("its addresses are still to get the genuine one", async () => {
      const s = await judging();
      await s.judged("ses1", PASS, A);
      await s.judged("ses2", { dmarc: "fail" }, B);
      await s.judged("ses3", PASS, A, B);
      const [first] = got();
      expect(deliveredTo()).toEqual([[A], [B], [B]]);
      // The worse one doesn't count as one for the better, only the reverse.
      expect(got().map((m) => m.copies)).toEqual([
        undefined,
        [first?.messageId],
        [first?.messageId],
      ]);
    });

    test("it doesn't choose the genuine one's thread", async () => {
      const s = await judging();
      const reply = mail({ messageId: "<b@x>", inReplyTo: "<a@x>" });
      s.setMail(reply);
      await s.judged("ses1", { dmarc: "fail" }, A);
      s.setMail(mail({ messageId: "<a@x>", references: ["<root@x>"] }));
      await s.judged("ses2", PASS, A);
      s.setMail(reply);
      await s.judged("ses3", PASS, A);
      expect(got()).toHaveLength(3);
      expect(last().threadId).toBe("<root@x>");
    });

    test("a genuine mail judged again is told once, unless it did better", async () => {
      const s = await judging();
      await s.judged("ses1", PASS, A);
      await s.judged("ses2", { ...PASS, dmarc: "temperror" }, A);
      await s.judged("ses3", { spf: "softfail", dkim: "pass" }, A);
      await s.judged("ses4", undefined, A);
      expect(receivedInbound).toHaveLength(1);
      // At another address too, it is known for the same mail.
      await s.judged("ses5", { ...PASS, dmarc: "temperror" }, B);
      expect(last().copies).toEqual([got()[0]?.messageId]);
      await s.judged("ses6", PASS, B);
      await s.judged("ses7", PASS, B);
      expect(deliveredTo()).toEqual([[A], [B], [B]]);
    });

    test("what each server writes for itself tells no mails apart", async () => {
      const s = await judging();
      for (const [i, to] of [A, B, A].entries()) {
        s.setMail(
          mail({
            headers: [
              { name: "Received", value: `by mx${i}.example.com` },
              { name: "Authentication-Results", value: `mx${i}; spf=pass` },
              { name: "From", value: "Bob <bob@example.com>" },
            ],
          }),
        );
        await s.judged(`ses${i}`, UNPROVED, to);
      }
      expect(deliveredTo()).toEqual([[A], [B]]);
      expect(last().copies).toEqual([got()[0]?.messageId]);
    });

    /** A mail as raw MIME, with these headers, read by the real parser. */
    const raw = (...headers: string[]) =>
      new TextEncoder().encode([...headers, "", "hi", ""].join("\r\n"))
        .buffer as ArrayBuffer;
    const BOB = ["From: Bob <bob@example.com>", "Message-ID: <m1@example.com>"];

    test("however a server folds and orders the headers, it is one mail", async () => {
      const s = await judging();
      const date = "Date: Thu, 31 Dec 2026 10:00:00 +0000";
      const to = "To: Support <support@example.com>, sales@example.com";
      const subject = "Subject: A subject long enough to be folded";
      const folded = [
        "To: Support\r\n\t<support@example.com>,\r\n  sales@example.com",
        "Subject: A subject long\r\n\tenough to be folded",
      ];
      const ways: [string[], string][] = [
        [[...BOB, to, subject, date], A],
        [[...BOB, ...folded, date], A],
        [[date, ...folded.reverse(), ...[...BOB].reverse()], A],
        [[date, ...folded, ...BOB], B],
      ];
      for (const [i, [headers, at]] of ways.entries()) {
        s.setFetch(async () => await parseMime(raw(...headers)));
        await s.judged(`ses${i}`, PASS, at);
      }
      expect(deliveredTo()).toEqual([[A], [B]]);
      expect(last().copies).toEqual([got()[0]?.messageId]);
    });

    const DATE = "Date: Thu, 31 Dec 2026 10:00:00 +0000";
    test.each<[string, string, string, number]>([
      ["To folded", "To: a@x.io,b@x.io", "To: a@x.io,\r\n b@x.io", 1],
      ["a name", "To: Al B <a@x.io>", "To: AlB <a@x.io>", 2],
      ["Reply-To", 'Reply-To: "B"<b@x>', 'Reply-To: "B"\r\n <b@x>', 1],
      ["ids", "References: <a@x><b@x>", "References: <a@x>\r\n <b@x>", 1],
      ["a folded id", "References: <a-b@x>", "References: <a-\r\n b@x>", 1],
      [
        "a long folded id",
        `References: <${"a".repeat(508)}@x>`,
        `References: <${"a".repeat(508)}\r\n @x>`,
        1,
      ],
      ["other ids", "References: <a@x> <b@x>", "References: <b@x> <a@x>", 2],
      ["a date", DATE, 'Date: "2026-12-31T10:00:00.000Z"', 1],
      ["a later date", DATE, DATE.replace(":00 +", ":01 +"), 2],
      ["no date", "Date: Monday", "Date: Tuesday", 2],
      ["a comment in the date", DATE, `${DATE} (UTC)`, 1],
      [
        "a cut comment in it",
        `${DATE} (${"c".repeat(9000)})`,
        `${DATE.replace("+0000", "GMT")} (${"c".repeat(9000)})`,
        1,
      ],
      ["the date's zone", DATE, DATE.replace("10:00:00 +0000", "05:00 EST"), 1],
      ["a date that says more", DATE, `${DATE} pay me`, 2],
      ["dates that can't be read", "Date: x 1", "Date: y 1", 2],
    ])("one mail or two, by %s", async (_, one, other, count) => {
      const s = await judging();
      for (const [i, header] of [one, other].entries()) {
        s.setFetch(async () => await parseMime(raw(...BOB, header)));
        await s.judged(`ses${i}`, PASS, A);
      }
      expect(got()).toHaveLength(count);
      await s.judged("ses3", PASS, B);
      expect(last().copies).toEqual([got()[count - 1]?.messageId]);
      expect(new Set(got().map((m) => m.mailKey)).size).toBe(count);
    });

    test("the order of two headers of one name still counts", async () => {
      const s = await judging();
      const from = (...values: string[]) =>
        mail({ headers: values.map((value) => ({ name: "From", value })) });
      s.setMail(from("eve@x.io", "bob@example.com"));
      await s.judged("ses1", UNPROVED, A);
      s.setMail(from("bob@example.com", "eve@x.io"));
      await s.judged("ses2", UNPROVED, A);
      expect(deliveredTo()).toEqual([[A], [A]]);
    });

    test("a long To is compared to its end, however it is folded", async () => {
      const s = await judging();
      const many = Array.from(
        { length: 300 },
        (_, i) => `person-number-${i}@example.com`,
      );
      const to = (end: string, fold: string) =>
        raw(...BOB, `To: ${[...many, end].join(`,${fold}`)}`);
      const ways = [
        to("eve@x.io", " "),
        to("carol@example.com", " "),
        to("carol@example.com", "\r\n\t"),
      ];
      for (const [i, mime] of ways.entries()) {
        s.setFetch(async () => await parseMime(mime));
        await s.judged(`ses${i}`, PASS, A);
        expect(got()).toHaveLength(Math.min(i + 1, 2));
      }
      expect(got().map((m) => m.to.at(-1)?.address)).toEqual([
        "eve@x.io",
        "carol@example.com",
      ]);
      expect(last().truncated).toBe(true);
    });

    test("a mail that did better is told again, and names one that passed DMARC", async () => {
      const s = await judging();
      await s.judged("ses1", { ...PASS, spf: "temperror" }, A);
      await s.judged("ses2", PASS, A);
      await s.judged("ses3", PASS, A);
      expect(deliveredTo()).toEqual([[A], [A]]);
      expect(last().copies).toEqual([got()[0]?.messageId]);
      // Not with malformed headers: the pass may be another sender's.
      s.setMail(mail({ messageId: "<m2@x>", malformedHeaders: true }));
      await s.judged("ses4", { ...PASS, spf: "temperror" }, A);
      await s.judged("ses5", PASS, A);
      expect(got()).toHaveLength(4);
      expect(last()).not.toHaveProperty("copies");
    });

    describe("and the mails that answer it", () => {
      const evil = { references: ["<evil@x>"] };
      const answer = (over: Partial<ParsedInbound> = {}) =>
        mail({
          messageId: `<re${got().length}@example.com>`,
          inReplyTo: "<m1@example.com>",
          references: ["<m1@example.com>"],
          ...over,
        });
      const carol = { from: { address: "carol@example.org" } };
      const eve = { from: { address: "eve@x.io" } };

      test("follow the one that is proved, not the first", async () => {
        const s = await judging();
        s.setMail(mail(evil));
        await s.judged("ses1", { spf: "pass", dkim: "pass", dmarc: "fail" }, A);
        s.setMail(mail());
        await s.judged("ses2", PASS, A);
        for (const over of [{}, carol]) {
          s.setMail(answer(over));
          await s.judged(`re${got().length}`, PASS, A);
          expect(last().threadId).toBe("<m1@example.com>");
        }
        // Ours too, when it cites the Message-ID.
        await s.sendMessage({ inReplyTo: "<m1@example.com>" });
        expect((await s.messages()).at(-1)).toMatchObject({
          direction: "outbound",
          threadId: "<m1@example.com>",
          references: ["<m1@example.com>"],
        });
      });

      test("malformed headers prove nothing", async () => {
        const s = await judging();
        s.setMail(mail({ ...evil, malformedHeaders: true }));
        await s.judged("ses1", PASS, A);
        s.setMail(mail());
        await s.judged("ses2", PASS, A);
        s.setMail(answer());
        await s.judged("ses3", PASS, A);
        expect(last().threadId).toBe("<m1@example.com>");
      });

      test("of several proved ones, the sender's own, then the oldest", async () => {
        const s = await judging();
        // Another sender, proved to be just that.
        s.setMail(mail({ ...evil, ...eve }));
        await s.judged("ses1", PASS, A);
        s.setMail(mail({ references: ["<first@x>"] }));
        await s.judged("ses2", PASS, A);
        s.setMail(mail({ references: ["<second@x>"] }));
        await s.judged("ses3", PASS, A);
        s.setMail(answer());
        await s.judged("ses4", PASS, A);
        expect(last().threadId).toBe("<first@x>");
        // And ours to that sender.
        await s.sendMessage({ inReplyTo: "<m1@example.com>" });
        expect((await s.messages()).at(-1)?.threadId).toBe("<first@x>");
      });

      test("no later mail takes them over, unless its own sender's is proved", async () => {
        const s = await judging();
        // The sender's domain has no DMARC, so nobody can prove to be them.
        await s.judged("ses1", { spf: "softfail", dmarc: "none" }, A);
        s.setMail(mail({ ...evil, ...eve }));
        await s.judged("ses2", PASS, A);
        // Passes that a forger gets for a domain of their own.
        s.setMail(mail(evil));
        await s.judged("ses3", UNPROVED, A);
        // In the name of someone who is about to answer.
        s.setMail(mail({ ...evil, ...carol }));
        await s.judged("ses4", UNPROVED, A);
        for (const over of [{}, carol]) {
          s.setMail(answer(over));
          await s.judged(`re${got().length}`, UNPROVED, A);
          expect(last().threadId).toBe("<m1@example.com>");
        }
      });

      test("with no verdicts, follow the oldest", async () => {
        const s = await judging();
        for (const root of ["<first@x>", "<second@x>"]) {
          s.setMail(mail({ references: [root] }));
          await s.judged(root, undefined, A);
        }
        s.setMail(answer());
        await s.judged("re", undefined, A);
        expect(last().threadId).toBe("<first@x>");
      });

      test("follow ours before any received one", async () => {
        const s = await judging();
        const id = await s.sendMessage();
        const [ours] = await s.messages();
        const messageId = ours?.rfcMessageId as string;
        s.setMail(mail({ ...evil, messageId }));
        await s.judged("ses1", PASS, A);
        s.setMail(answer({ inReplyTo: messageId, references: [] }));
        await s.judged("ses2", PASS, A);
        expect(last().threadId).toBe(ours?.threadId);
        expect(last().parent?.messageId).toBe(id);
      });

      test("find the genuine one behind a forged one with a space in the id", async () => {
        // A server folded the id where the forger put a space.
        const folded = "<m1@exam ple.com>";
        const cites = { inReplyTo: folded, references: [] };
        const s = await judging();
        for (const messageId of [folded, "<m1@example.com>"]) {
          s.setMail(mail(messageId === folded ? { ...evil, messageId } : {}));
          await s.judged(messageId, messageId === folded ? UNPROVED : PASS, A);
        }
        s.setMail(answer(cites));
        await s.judged("re", PASS, A);
        expect(last().threadId).toBe("<m1@example.com>");
      });

      test.each(["<m1@exam ple.com>", "<m1@example.com>"])(
        "find the genuine one however large the forged ones are: %s",
        async (forged) => {
          const s = await judging({ transactionLimits: true });
          const headers = Array.from({ length: 200 }, (_, i) => ({
            name: `X-${i}`,
            value: "x".repeat(320),
          }));
          const to = Array.from({ length: 330 }, (_, i) => ({
            address: `${"a".repeat(180)}${i}@example.com`,
          }));
          s.setMail(mail({ ...evil, headers, to, messageId: forged }));
          await s.judged("ses1", { dmarc: "fail" }, A);
          const [message] = await s.messages();
          const [row] = await s.rows();
          if (!message || !row) throw new Error("not stored");
          await store(s, message, row, 20);
          s.setMail(mail());
          await s.judged("ses2", PASS, A);
          s.setMail(answer({ inReplyTo: "<m1@exam ple.com>", references: [] }));
          await s.judged("ses3", PASS, A);
          expect(last().threadId).toBe("<m1@example.com>");
        },
      );

      test("find ours behind a forged one with a space in the id", async () => {
        const s = await judging();
        const id = await s.sendMessage();
        const [ours] = await s.messages();
        const folded = ours?.rfcMessageId?.replace("@", " @");
        s.setMail(mail({ ...evil, messageId: folded }));
        await s.judged("ses1", PASS, A);
        s.setMail(answer({ inReplyTo: folded, references: [] }));
        await s.judged("ses2", PASS, A);
        expect(last().threadId).toBe(ours?.threadId);
        expect(last().parent?.messageId).toBe(id);
      });

      test("are found behind many forged ones", async () => {
        const s = await judging({ transactionLimits: true });
        s.setMail(mail(evil));
        await s.judged("ses1", { dmarc: "fail" }, A);
        const [message] = await s.messages();
        const [row] = await s.rows();
        if (!message || !row) throw new Error("not stored");
        await store(s, message, row, 600);
        s.setMail(mail());
        await s.judged("ses2", PASS, A);
        s.setMail(answer());
        await s.judged("ses3", PASS, A);
        expect(last().threadId).toBe("<m1@example.com>");
      });
    });

    test("whatever is stored under the ids it cites, the genuine one is taken", async () => {
      const s = await judging({ transactionLimits: true });
      // As large as a stored message gets: some 230 KB.
      const fat: Partial<ParsedInbound> = {
        headers: Array.from({ length: 200 }, (_, i) => ({
          name: `X-${i}`,
          value: "x".repeat(320),
        })),
        to: Array.from({ length: 330 }, (_, i) => ({
          address: `${"a".repeat(180)}${i}@example.com`,
        })),
        references: Array.from(
          { length: 50 },
          (_, i) => `<${"r".repeat(490)}${i}@x.io>`,
        ),
      };
      s.setMail(mail({ ...fat, messageId: "<seed@x>" }));
      await s.judged("seed", { dmarc: "fail" }, A);
      const [message] = await s.messages();
      const [row] = await s.rows();
      if (!message || !row) throw new Error("not stored");
      const cited = Array.from({ length: 21 }, (_, i) => `<ref${i}@x>`);
      for (const rfcMessageId of cited) {
        await store(
          s,
          { ...message, rfcMessageId, threadId: `thread ${rfcMessageId}` },
          row,
          rfcMessageId === "<ref20@x>" ? 12 : 1,
        );
      }
      await store(s, { ...message, rfcMessageId: "<m1@example.com>" }, row, 40);
      s.setMail(mail({ references: cited }));
      await s.judged("ses1", PASS, A);
      const taken = (await s.rows()).at(-1);
      expect([taken?.state, taken?.failure]).toEqual(["handled", undefined]);
      expect(last().threadId).toBe("thread <ref20@x>");
      await s.judged("ses2", PASS, A);
      expect(deliveredTo()).toEqual([[A], [A]]);
      // It moves a lot of data, which takes a busy machine a while.
    }, 30_000);

    test("a message stored by an earlier version is still known", async () => {
      const s = await judging();
      s.setMail(mail(file({})));
      await s.judged("ses1", PASS, A);
      // Its hash said nothing of the attachments' types.
      const [old] = await s.messages();
      const before = old?.contentHash?.split(".")[0];
      expect(before).toMatch(/^[0-9a-f]{64}$/);
      expect(before).not.toBe(old?.contentHash);
      await s.inComponent((ctx) =>
        (
          ctx.db as unknown as {
            patch: (id: string, doc: object) => Promise<void>;
          }
        ).patch(old?._id as string, { contentHash: before }),
      );
      await s.judged("ses2", PASS, A);
      expect(receivedInbound).toHaveLength(1);
      await s.judged("ses3", PASS, B);
      expect(last().copies).toEqual([old?._id]);
      // It had no scan results either: with them, the mail is told once more.
      const scanned: Verdicts = { ...PASS, spam: "pass", virus: "pass" };
      await s.judged("ses4", scanned, A);
      await s.judged("ses5", scanned, A);
      expect(deliveredTo()).toEqual([[A], [B], [A]]);
    });

    test.each<[string, string, Partial<Doc<"messages">>]>([
      [
        "ids with a comma",
        "References: <a@x>, <b@x>",
        { references: ["<a@x>,>", "<b@x>"] },
      ],
      [
        "an id with a comment",
        "References: <a@x> (c)",
        { references: ["<a@x>", "<(c)>"] },
      ],
      [
        "words in In-Reply-To",
        "In-Reply-To: <a@x> from Bob <bob@example.com>",
        { inReplyTo: "<a@x> from Bob <bob@example.com>" },
      ],
      [
        "a comment in Message-ID",
        "Message-ID: <m9@x> (added by postmaster@relay)",
        { rfcMessageId: "<m9@x> (added by postmaster@relay)>" },
      ],
      [
        "a comment in Message-ID, without angle brackets",
        "Message-ID: m9@x (Monday)",
        { rfcMessageId: "<m9@x (Monday)>" },
      ],
    ])(
      "so is one whose ids it read in another way: %s",
      async (_, header, old) => {
        const s = await judging();
        script.onInbound = () => ({ handled: false });
        const headers = header.startsWith("Message-ID")
          ? [BOB[0] as string, header]
          : [...BOB, header];
        s.setFetch(async () => await parseMime(raw(...headers)));
        await s.judged("ses1", PASS, A);
        const [message] = await s.messages();
        await s.inComponent((ctx) =>
          (
            ctx.db as unknown as {
              patch: (id: string, doc: object) => Promise<void>;
            }
          ).patch(message?._id as string, old),
        );
        await s.judged("ses2", PASS, A);
        expect(receivedInbound).toHaveLength(1);
        await s.judged("ses3", PASS, B);
        expect(last().copies).toEqual([message?._id]);
        // And the other way round, when the old one is handed over again.
        const copy = last().messageId;
        await retry(s, 0);
        await s.drain();
        expect(last().messageId).toBe(message?._id);
        expect(last().copies).toEqual([copy]);
      },
    );

    test("as many as are read don't hide the genuine one", async () => {
      const s = await judging({ transactionLimits: true });
      await s.judged("ses1", { dmarc: "fail" }, A);
      const [message] = await s.messages();
      const [row] = await s.rows();
      if (!message || !row) throw new Error("not stored");
      await store(s, message, row, 499);
      await s.judged("ses2", PASS, A);
      expect(deliveredTo()).toEqual([[A], [A]]);
      // The latest are read, so those in front of it don't hide it either.
      await s.judged("ses3", PASS, A);
      await s.judged("ses4", PASS, B);
      expect(deliveredTo()).toEqual([[A], [A], [B]]);
      expect(last().copies).toEqual([got()[1]?.messageId]);
      // Behind as many, a repeat is told again, not lost.
      await store(s, message, row, 500);
      await s.judged("ses5", PASS, A);
      expect(deliveredTo()).toEqual([[A], [A], [B], [A]]);
      expect(last()).not.toHaveProperty("copies");
      // Where `copies` can't say it any more, the key does.
      expect(last().mailKey).toBe(got()[1]?.mailKey);
      receivedInbound.length = 0;
    });
  });

  test("handed in raw and delivered, it is told again only when verified better", async () => {
    const mime = new TextEncoder().encode(
      [
        "From: Bob <bob@example.com>",
        "To: support@example.com",
        "Message-ID: <m1@example.com>",
        "Subject: Hello",
        "",
        "hi",
      ].join("\r\n"),
    ).buffer as ArrayBuffer;
    for (const rawFirst of [true, false]) {
      const s = await received();
      const raw = async () => {
        await s.t.action(s.email.inbound.receiveRaw, {
          config: s.config,
          mime,
          source: "router",
        });
        await s.drain();
      };
      const deliver = async (id: string) => {
        const verdicts = { spf: "pass", dkim: "pass", dmarc: "pass" } as const;
        await s.ingest("ses", { ...delivery(id, A), verdicts });
        await s.drain();
      };
      if (rawFirst) await raw();
      // The parser ends the text with a line break.
      s.setMail(
        mail({
          text: "hi\n",
          headers: [
            { name: "From", value: "Bob <bob@example.com>" },
            { name: "To", value: "support@example.com" },
          ],
        }),
      );
      await deliver("ses1");
      if (!rawFirst) await raw();
      // Nobody vouched for the raw one: it may be anybody's.
      expect(receivedInbound).toHaveLength(rawFirst ? 2 : 1);
      expect(await s.messages()).toHaveLength(rawFirst ? 2 : 1);
      // Either way it is known by now.
      await raw();
      await deliver("ses2");
      expect(receivedInbound).toHaveLength(rawFirst ? 2 : 1);
      expect((await s.rows()).at(-1)?.appNote).toBe(
        "duplicate of a stored message with the same Message-ID",
      );
      resetAdaptersForTesting();
      vi.useRealTimers();
    }
  });

  test("a delivery that names no address is a duplicate", async () => {
    const s = await received();
    await s.deliver("ses1", A);
    await s.deliver("ses2");
    expect(deliveredTo()).toEqual([[A]]);
  });

  test("a different message with the same Message-ID is told apart", async () => {
    const s = await received();
    await s.deliver("ses1", A);
    s.setMail(mail({ text: "something else" }));
    // Its address had the other message, not this one.
    await s.deliver("ses2", A);
    await s.deliver("ses3", B);
    await s.deliver("ses4", B);
    expect(deliveredTo()).toEqual([[A], [A], [B]]);
    const reused = "Message-ID reused by a different message";
    expect((await s.rows()).map((r) => r.appNote)).toEqual([
      undefined,
      reused,
      reused,
      "duplicate of a stored message with the same Message-ID",
    ]);
  });

  test("each is a reply to our message, in its thread", async () => {
    const s = await received();
    const outId = await s.sendMessage({ tenant: "acme" });
    const [out] = await s.messages();
    s.setMail(mail({ inReplyTo: out?.rfcMessageId }));
    await s.deliver("ses1", A);
    await s.deliver("ses2", B);
    expect(deliveredTo()).toEqual([[A], [B]]);
    for (const m of got()) {
      // Both arrived with no tenant.
      expect(m).toMatchObject({ tenant: "acme", tenantAdopted: true });
      expect(m.threadId).toBe(out?.threadId);
      expect(m.parent?.messageId).toBe(outId);
    }
    await s.deliver("ses3", B);
    expect(receivedInbound).toHaveLength(2);
  });

  test("they share a thread, also when what they answer comes in between", async () => {
    const s = await received();
    const reply = mail({ messageId: "<b@x>", inReplyTo: "<a@x>" });
    s.setMail(reply);
    await s.deliver("ses1", A);
    s.setMail(mail({ messageId: "<a@x>", references: ["<root@x>"] }));
    await s.deliver("ses2", A);
    expect(last().threadId).toBe("<root@x>");
    s.setMail(reply);
    await s.deliver("ses3", B);
    expect(deliveredTo()).toEqual([[A], [A], [B]]);
    expect(last().threadId).toBe(got()[0]?.threadId);
    s.setMail(mail({ messageId: "<c@x>", inReplyTo: "<b@x>" }));
    await s.deliver("ses4", B);
    expect(last().threadId).toBe(got()[0]?.threadId);
  });

  /** Stores `count` copies of a received message, each for its own address. */
  const store = (
    s: Awaited<ReturnType<typeof received>>,
    message: Doc<"messages">,
    row: Doc<"inbound">,
    count: number,
  ) =>
    s.inComponent(async (ctx) => {
      const db = ctx.db as unknown as {
        insert: (table: string, doc: object) => Promise<string>;
        patch: (id: string, doc: object) => Promise<void>;
      };
      const { _id, _creationTime, ...m } = message;
      const { _id: __, _creationTime: ___, ...r } = row;
      for (let i = 0; i < count; i++) {
        const inboundId = await db.insert("inbound", {
          ...r,
          providerId: `copy-${m.rfcMessageId}-${i}`,
          notification: { ...r.notification, recipients: [`u${i}@x.io`] },
        });
        const messageId = await db.insert("messages", { ...m, inboundId });
        await db.patch(inboundId, { messageId });
      }
    });

  test("a mail to more than 50 addresses is still known at each", async () => {
    const s = await received({ transactionLimits: true });
    await s.deliver("ses1", A);
    const [message] = await s.messages();
    const [row] = await s.rows();
    if (!message || !row) throw new Error("not stored");
    await store(s, message, row, 200);
    await s.deliver("ses2", "u199@x.io");
    expect(receivedInbound).toHaveLength(1);
    await s.deliver("ses3", "u200@x.io");
    expect(deliveredTo()).toEqual([[A], ["u200@x.io"]]);
  });

  test("an answer to mails with many copies each is stored", async () => {
    const s = await received({ transactionLimits: true });
    const ids = ["<m0@x>", "<m1@x>", "<m2@x>", "<m3@x>"];
    // Close to the most a message keeps of its headers.
    const headers = Array.from({ length: 7 }, () => ({
      name: "X-Big",
      value: "x".repeat(8000),
    }));
    for (const [i, messageId] of ids.entries()) {
      s.setMail(mail({ messageId, headers }));
      await s.deliver(`ses${i}`, A);
    }
    const messages = await s.messages();
    const rows = await s.rows();
    for (const [i, message] of messages.entries()) {
      const row = rows[i];
      if (row) await store(s, { ...message, threadId: "t" }, row, 49);
    }
    s.setMail(mail({ messageId: "<re@x>", references: ids }));
    await s.deliver("re", A);
    expect((await s.rows()).filter((r) => r.state !== "handled")).toEqual([]);
    expect(last().threadId).toBe(messages.at(-1)?.threadId);
  });
});

describe("mail that is too large to be read as a whole", () => {
  const PHOTO = "QUJD\r\n";
  const multipart = (files: number, photo = PHOTO) =>
    [
      "From: Bob <bob@example.com>",
      "To: support@example.com",
      "Subject: Photos",
      "Message-ID: <photos@example.com>",
      "Date: Fri, 1 Jan 2027 10:00:00 +0000",
      "Content-Type: multipart/mixed; boundary=b",
      "",
      "--b",
      "",
      "Here they are",
      ...Array.from({ length: files }, (_, i) =>
        [
          "--b",
          `Content-Type: image/png; name=${i}.png`,
          `Content-Disposition: attachment; filename=${i}.png`,
          "Content-Transfer-Encoding: base64",
          "",
          btoa(`photo ${i}`),
          photo,
        ].join("\r\n"),
      ),
      "--b--",
      "",
    ].join("\r\n");

  const streamOf = (mail: string) =>
    new Blob([mail]).stream() as ReadableStream<Uint8Array>;
  /** As it is fetched, but any mail is a large one. */
  const large = (mail: string, keep: Keep) =>
    parseMail(streamOf(mail), { ...keep, maxWhole: 1 });

  const setupLarge = async (
    files: number,
    opts: Parameters<typeof setup>[0] = {},
  ) => {
    const s = await setup({ onInbound: true, ...opts });
    s.setFetch((_creds, _n, keep) => large(multipart(files), keep));
    const stored = async () =>
      (
        (await s.inComponent((ctx) =>
          ctx.db.system.query("_storage").collect(),
        )) as { _id: string }[]
      )
        .map((f) => f._id)
        .sort();
    /** The files of all messages, as the component has them on record. */
    const used = async () =>
      [
        ...(
          (await s.inComponent((ctx) =>
            ctx.db.query("attachments").collect(),
          )) as Doc<"attachments">[]
        ).map((a) => a.storageId),
        ...(await s.messages()).flatMap((m) =>
          [m.textStorageId, m.htmlStorageId].filter((id) => id !== undefined),
        ),
      ].sort();
    /** No file is left over, and none is missing. */
    const expectOnlyUsed = async (count: number) => {
      const ids = await used();
      expect(ids).toHaveLength(count);
      expect(await stored()).toEqual(ids);
      const held = (await s.rows()).flatMap((r) => r.heldFiles ?? []);
      expect(held).toEqual([]);
    };
    const run = (f: unknown, args: unknown) =>
      s.inComponent(async (ctx) => {
        const { runMutation } = ctx as unknown as {
          runMutation: (f: unknown, args: unknown) => Promise<unknown>;
        };
        return await runMutation(f, args);
      });
    /** In a fetch what goes wrong is taken for a failed one, and tried again. */
    const wrong: unknown[] = [];
    const meanwhile = async (work: () => Promise<unknown>) => {
      try {
        await work();
      } catch (e) {
        wrong.push(e);
      }
    };
    return { ...s, stored, used, expectOnlyUsed, run, meanwhile, wrong };
  };

  test("arrives with its files, and is the same mail in either way", async () => {
    const s = await setupLarge(3);
    await s.notify(note("in1", { recipients: ["a@example.com"] }));
    const first = last();
    expect(first).toMatchObject({ subject: "Photos", text: "Here they are" });
    expect(first.truncated).toBeUndefined();
    expect(first.attachments.map((a) => [a.filename, a.size])).toEqual([
      ["0.png", 10],
      ["1.png", 10],
      ["2.png", 10],
    ]);
    await s.expectOnlyUsed(4);

    s.setFetch((_creds, _n, keep) => parseMail(streamOf(multipart(3)), keep));
    await s.notify(note("in2", { recipients: ["b@example.com"] }));
    expect(last().mailKey).toBe(first.mailKey);
    expect(last().copies).toEqual([first.messageId]);
    expect(last().attachments.map(({ id: _, ...a }) => a)).toEqual(
      first.attachments.map(({ id: _, ...a }) => a),
    );
    const [one, two] = await s.messages();
    expect(two?.contentHash).toBe(one?.contentHash);
    await s.expectOnlyUsed(8);
  });

  test("a second delivery of it is a repeat, and leaves no files", async () => {
    const s = await setupLarge(3);
    await s.notify(note("in1"));
    await s.notify(note("in2"));
    expect(receivedInbound).toHaveLength(1);
    expect((await s.rows()).at(-1)?.appNote).toMatch(/^duplicate/);
    await s.expectOnlyUsed(4);
  });

  test("handed in raw, its original is removed as any other", async () => {
    const s = await setupLarge(0);
    const actual = await vi.importActual<
      typeof import("../shared/largeMime.js")
    >("../shared/largeMime.js");
    vi.mocked(parseMail).mockImplementationOnce((body, keep) =>
      actual.parseMail(body, { ...keep, maxWhole: 1 }),
    );
    await s.t.action(s.email.inbound.receiveRaw, {
      config: s.config,
      mime: new TextEncoder().encode(multipart(2)).buffer as ArrayBuffer,
      source: "test",
    });
    await s.drain();
    expect(last().attachments).toHaveLength(2);
    await s.expectOnlyUsed(3);
  });

  test("files of a run that fails are removed, and the next has its own", async () => {
    const s = await setupLarge(3);
    let turn = 0;
    s.setFetch(async (_creds, _n, keep) => {
      turn += 1;
      const parsed = await large(multipart(3), keep);
      if (turn < 3) throw new Error("the line went down");
      return parsed;
    });
    await s.notify(note());
    expect(turn).toBe(3);
    expect(receivedInbound).toHaveLength(1);
    expect((await s.rows())[0]).not.toHaveProperty("tries");
    await s.expectOnlyUsed(4);
  });

  test("nor does a mail that ends failed leave any", async () => {
    const s = await setupLarge(3);
    s.setFetch(async (_creds, _n, keep) => {
      await large(multipart(3), keep);
      throw new Error("the line went down");
    });
    await s.notify(note());
    expect((await s.rows())[0]?.state).toBe("failed");
    await s.expectOnlyUsed(0);
  });

  test("files of a run that died are removed when it is run again", async () => {
    const s = await setupLarge(3);
    const died: string[] = [];
    let turn = 0;
    s.setFetch(async (_creds, _n, keep) => {
      turn += 1;
      const parsed = await large(multipart(3), keep);
      if (turn > 1) return parsed;
      died.push(...(await s.stored()));
      // Convex says that the run is over. But it goes on, to its end.
      await s.meanwhile(async () => {
        const [row] = await s.rows();
        expect(row?.heldFiles).toHaveLength(3);
        await s.run(internal.inbound.processed, {
          workId: "w",
          context: { inboundId: row?._id },
          result: { kind: "failed", error: "timed out" },
        });
        expect(await s.stored()).toEqual([]);
      });
      return parsed;
    });
    await s.notify(note());
    await s.drain();
    expect(turn).toBe(2);
    expect(s.wrong).toEqual([]);
    expect(died).toHaveLength(3);
    expect(receivedInbound).toHaveLength(1);
    expect(last().attachments).toHaveLength(3);
    await s.expectOnlyUsed(4);
  });

  test("nor are those of the last run that died left", async () => {
    const s = await setupLarge(3);
    s.setFetch(async (_creds, _n, keep) => {
      const parsed = await large(multipart(3), keep);
      await s.meanwhile(async () => {
        const [row] = await s.rows();
        await s.run(internal.inbound.processed, {
          workId: "w",
          context: { inboundId: row?._id, rerun: "withoutHtml" },
          result: { kind: "failed", error: "timed out" },
        });
        expect(await s.stored()).toEqual([]);
      });
      return parsed;
    });
    await s.notify(note());
    expect(s.wrong).toEqual([]);
    expect((await s.rows())[0]?.state).toBe("failed");
    expect(receivedInbound).toEqual([]);
    await s.expectOnlyUsed(0);
  });

  test("of two runs at once, the first to end has the mail, with its files", async () => {
    const s = await setupLarge(3);
    let turn = 0;
    s.setFetch(async (_creds, _n, keep) => {
      turn += 1;
      const isFirst = turn === 1;
      const parsed = await large(multipart(3), keep);
      if (isFirst) {
        // Another one does all of it in the meantime.
        await s.meanwhile(async () => {
          const [row] = await s.rows();
          // Called from the component, so it is one of its own functions.
          await s.t.action(
            internal.inbound.process as unknown as FunctionReference<"action">,
            { inboundId: row?._id },
          );
          expect(await s.messages()).toHaveLength(1);
        });
      }
      return parsed;
    });
    await s.notify(note());
    expect(s.wrong).toEqual([]);
    expect(turn).toBe(2);
    expect(receivedInbound).toHaveLength(1);
    await s.expectOnlyUsed(4);
  });

  test("one that is purged while it is read leaves nothing", async () => {
    const s = await setupLarge(3);
    s.setFetch(async (_creds, _n, keep) => {
      let count = 0;
      return await large(multipart(3), {
        ...keep,
        store: async (file) => {
          const stored = await keep.store(file);
          count += 1;
          if (count === 2) {
            await s.meanwhile(async () => {
              const [row] = await s.rows();
              await s.run(api.purge.inbound, { id: row?._id });
              expect(await s.stored()).toEqual([]);
            });
          }
          return stored;
        },
      });
    });
    await s.notify(note());
    expect(s.wrong).toEqual([]);
    expect(receivedInbound).toEqual([]);
    await s.expectOnlyUsed(0);
  });

  test("files of a stored message are never removed for its run", async () => {
    const s = await setupLarge(3);
    await s.notify(note());
    const [row] = await s.rows();
    const files = await s.used();
    await s.run(internal.held.discard, { inboundId: row?._id, files });
    await s.expectOnlyUsed(4);
  });

  test("a file that the message turns out not to have is removed", async () => {
    const s = await setupLarge(3);
    s.setFetch(async (_creds, _n, keep) => {
      await keep.store(new Blob(["of a mail that is a file itself"]));
      return await large(multipart(3), keep);
    });
    await s.notify(note());
    expect(last().attachments).toHaveLength(3);
    await s.expectOnlyUsed(4);
  });

  test("once its row is ended, a run stores no more, and leaves nothing", async () => {
    const s = await setupLarge(3);
    const kept: string[] = [];
    s.setFetch(async (_creds, _n, keep) => {
      const store: Keep["store"] = async (file) => {
        const stored = await keep.store(file);
        kept.push(String(stored?.storageId));
        if (kept.length > 1) return stored;
        const [row] = await s.rows();
        await s.meanwhile(() =>
          s.run(internal.inbound.processed, {
            workId: "w",
            context: { inboundId: row?._id },
            result: { kind: "canceled" },
          }),
        );
        return stored;
      };
      return await large(multipart(3), { ...keep, store });
    });
    await s.notify(note());
    expect(s.wrong).toEqual([]);
    expect(kept).toHaveLength(1);
    expect((await s.rows())[0]).toMatchObject({
      state: "failed",
      failure: "processing was canceled",
    });
    await s.expectOnlyUsed(0);
  });

  test("when its files can't be removed, how a run ended is recorded all the same", async () => {
    const s = await setupLarge(1);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    let turn = 0;
    s.setFetch(async (_creds, _n, keep) => {
      turn += 1;
      const parsed = await large(multipart(1), keep);
      if (turn === 1) throw new Error("the line went down");
      return parsed;
    });
    mutations.around = async (name, run) => {
      if (name === "held:discard") throw new Error("storage is down");
      return await run();
    };
    await s.notify(note());
    expect(turn).toBe(2);
    expect(receivedInbound).toHaveLength(1);
    expect(logged).toHaveBeenCalledWith(
      expect.stringMatching(/were not removed: storage is down/),
    );
    logged.mockRestore();
    // The row still held it, so it is gone.
    await s.expectOnlyUsed(2);
  });

  test("when others are too busy for it, they are removed later", async () => {
    const BUSY =
      'Documents read from or written to the "attachments" table changed while this mutation was being run and on every subsequent retry.';
    const s = await setup({ onInbound: true });
    let refused = 0;
    mutations.around = async (name, run) => {
      if (name === "inbound:commit") throw new Error("something went wrong");
      if (name !== "held:discard") return await run();
      refused += 1;
      throw new Error(BUSY);
    };
    await s.notify(note());
    expect(refused).toBe(1);
    expect((await s.rows())[0]?.state).toBe("failed");
    const files = await s.inComponent((ctx) =>
      ctx.db.system.query("_storage").collect(),
    );
    expect(files).toEqual([]);
  });

  test("with more files than a message has, the others are removed", async () => {
    const s = await setupLarge(0, { transactionLimits: true });
    const html = [
      "Content-Type: text/html",
      "",
      `<p>${"word ".repeat(1000)}</p>`,
    ].join("\r\n");
    const mail = multipart(130).replace(
      "--b\r\n\r\nHere",
      `--b\r\n${html}\r\n--b\r\n\r\nHere`,
    );
    s.setFetch((_creds, _n, keep) => large(mail, keep));
    await s.notify(note());
    expect((await s.rows())[0]).toMatchObject({ state: "handled" });
    expect(last().attachments).toHaveLength(100);
    expect(last().truncated).toBe(true);
    await s.expectOnlyUsed(102);
  });

  test("after a run that took too much, less of it is kept", async () => {
    const s = await setupLarge(0);
    const limits: number[][] = [];
    s.setFetch(async (_creds, _n, keep) => {
      limits.push([keep.maxFile, keep.maxBodies, keep.maxWhole]);
      if (limits.length === 1) {
        await s.meanwhile(async () => {
          const [row] = await s.rows();
          await s.run(internal.inbound.processed, {
            workId: "w",
            context: { inboundId: row?._id },
            result: {
              kind: "failed",
              error: "JavaScript execution ran out of memory",
            },
          });
        });
      }
      return await large(multipart(1), keep);
    });
    await s.notify(note());
    await s.drain();
    const [first, second] = limits;
    expect(second?.[0]).toBeLessThan(first?.[0] ?? 0);
    expect(second?.[1]).toBeLessThan(first?.[1] ?? 0);
    // A small mail of very many lines, each in many mails, takes too much too.
    expect(second?.[2]).toBeLessThan(first?.[2] ?? 0);
    expect(s.wrong).toEqual([]);
  });
});

describe("a file that can't be stored as it comes", () => {
  const ODD = ["pdf", "garbage", "image/png x", "a/b/c", "a/b;c", "é/b"];
  const MIME = [
    "From: Bob <bob@example.com>",
    "To: support@example.com",
    "Subject: Files",
    "Message-ID: <files@example.com>",
    "Content-Type: multipart/mixed; boundary=b",
    "",
    "--b",
    "",
    "Here they are",
    ...ODD.flatMap((type, i) => [
      "--b",
      `Content-Type: ${type}`,
      `Content-Disposition: attachment; filename=${i}`,
      "Content-Transfer-Encoding: base64",
      "",
      btoa(`file ${i}`),
    ]),
    "--b--",
    "",
  ].join("\r\n");
  const streamOf = (text: string) =>
    new Blob([text]).stream() as ReadableStream<Uint8Array>;

  const filesOf = async (s: Awaited<ReturnType<typeof setup>>) => {
    const rows = (await s.inComponent((ctx) =>
      ctx.db.query("attachments").collect(),
    )) as Doc<"attachments">[];
    return await Promise.all(
      rows.map(async (a) => [a.contentType, await s.text(a.storageId)]),
    );
  };
  const storedFiles = async (s: Awaited<ReturnType<typeof setup>>) =>
    (await s.inComponent((ctx) =>
      ctx.db.system.query("_storage").collect(),
    )) as { _id: string; contentType?: string }[];

  test.each([
    ["as a whole", MAX_WHOLE_MAIL],
    ["as it comes in", 1],
  ])(
    "with a type that is none, in a mail read %s, it arrives all the same",
    async (_, maxWhole) => {
      const s = await setup({ onInbound: true });
      const logged = vi.spyOn(console, "warn");
      refuseFiles();
      s.setFetch((_creds, _n, keep) =>
        parseMail(streamOf(MIME), { ...keep, maxWhole }),
      );
      await s.notify(note());
      expect(last()).toMatchObject({ subject: "Files", text: "Here they are" });
      expect(last().truncated).toBeUndefined();
      // None was even tried with a type that is none.
      expect(logged).not.toHaveBeenCalled();
      logged.mockRestore();
      // The message says what the mail did.
      const parsed = await parseMime(
        new TextEncoder().encode(MIME).buffer as ArrayBuffer,
      );
      const said = parsed.attachments.map((a) => a.contentType);
      expect(said.slice(0, 4)).toEqual(ODD.slice(0, 4));
      expect(await filesOf(s)).toEqual(
        said.map((type, i) => [type, `file ${i}`]),
      );
      expect(last().attachments.map((a) => a.contentType)).toEqual(said);
      const types = (await storedFiles(s)).map((f) => f.contentType);
      // The one of `a/b;c` is read as `a/b`.
      expect(types.filter((t) => t !== undefined).sort()).toEqual([
        "a/b",
        "text/plain",
      ]);
    },
  );

  const NO_ROOM = "no room for this file";

  /** Two files, in memory or stored at once, of which one is too much. */
  const twoFiles = (isLarge: boolean) => async (keep: Keep) => {
    const attachments: ParsedInbound["attachments"] = [];
    let truncated = false;
    for (const content of ["fine", "too much"]) {
      const a = {
        filename: content,
        contentType: "text/plain",
        size: content.length,
        disposition: "attachment" as const,
      };
      const file = new Blob([content], { type: "text/plain" });
      if (!isLarge) {
        attachments.push({ ...a, content: await file.arrayBuffer() });
        continue;
      }
      const stored = await keep.store(file);
      if (stored) {
        attachments.push({ ...a, content: new ArrayBuffer(0), stored });
      } else truncated = true;
    }
    return mail({ attachments, ...(truncated ? { truncated } : {}) });
  };

  test.each([false, true])(
    "one that is refused again and again is left out, and said to be (%s)",
    async (isLarge) => {
      const s = await setup({ onInbound: true, onInboundFailed: true });
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
      let tries = 0;
      s.setFetch(async (_creds, _n, keep) => {
        tries += 1;
        return await twoFiles(isLarge)(keep);
      });
      refuseFiles((file) => file.size === 8 && NO_ROOM);
      await s.notify(note());
      // It may have been so for a moment only.
      expect(tries).toBe(4);
      // The last try has two goes at it.
      expect(warned).toHaveBeenCalledTimes(2);
      warned.mockRestore();
      expect(receivedFailures).toEqual([]);
      expect(receivedInbound).toHaveLength(1);
      expect(last()).toMatchObject({ text: "hi", truncated: true });
      expect(await filesOf(s)).toEqual([["text/plain", "fine"]]);
      // Nothing else is left: the text and the one file.
      expect(await storedFiles(s)).toHaveLength(2);
      expect(logged.mock.calls.flat().join("\n")).toMatch(
        /left out .*no room for this file/,
      );
      logged.mockRestore();
    },
  );

  test.each([
    ["with a type", "text/plain"],
    ["with one that is none", "pdf"],
  ])(
    "one that is refused once in the last try is there all the same (%s)",
    async (_, type) => {
      const s = await setup({ onInbound: true });
      const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
      let tries = 0;
      s.setFetch(async (_creds, _n, keep) => {
        tries += 1;
        if (tries < 4) throw new Error("the provider is away");
        const stored = await keep.store(new Blob(["too much"], { type }));
        if (!stored) return mail({ truncated: true });
        const file = { filename: "a", contentType: type, size: 8, stored };
        const content = new ArrayBuffer(0);
        return mail({
          attachments: [{ ...file, disposition: "attachment", content }],
        });
      });
      // With its type and without, before the check that storage works.
      let refused = type === "pdf" ? 1 : 2;
      refuseFiles((f) => f.size === 8 && refused-- > 0 && NO_ROOM);
      await s.notify(note());
      warned.mockRestore();
      expect(tries).toBe(4);
      expect(last().truncated).toBeUndefined();
      expect(await filesOf(s)).toEqual([[type, "too much"]]);
      // The file and the text.
      expect(await storedFiles(s)).toHaveLength(2);
    },
  );

  const BODY = "a body of its own size";
  const isBody = (file: Blob) => file.size >= BODY.length && NO_ROOM;

  test.each<[string, Partial<ParsedInbound>, string]>([
    ["text", { text: BODY }, "html"],
    ["html", { html: `<p>${BODY}</p>`, text: "hi" }, "text"],
  ])(
    "a mail whose %s can't be stored arrives without, and says so",
    async (left, body, kept) => {
      const s = await setup({ onInbound: true });
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
      s.setMail(mail({ html: "<p>hi</p>", ...body }));
      refuseFiles(isBody);
      await s.notify(note());
      logged.mockRestore();
      warned.mockRestore();
      const [message] = await s.messages();
      const ids = {
        text: message?.textStorageId,
        html: message?.htmlStorageId,
      };
      expect(ids[left as "text"]).toBeUndefined();
      expect(await s.text(ids[kept as "text"])).toContain("hi");
      expect(last().truncated).toBe(true);
      expect(message?.truncated).toBe(true);
    },
  );

  test.each<[string, Partial<ParsedInbound>]>([
    ["text", { text: BODY }],
    [
      "text, which is made from its HTML,",
      { html: `<b>${BODY}</b>`, text: "" },
    ],
  ])("a mail with its %s is no repeat of the one without", async (_, body) => {
    const s = await setup({ onInbound: true });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    // It isn't all there either way.
    s.setMail(mail({ ...body, truncated: true }));
    refuseFiles((file) => file.type !== "text/html" && isBody(file));
    await s.notify(note("in1"));
    // A repeat of the one without is one.
    await s.notify(note("in2"));
    refuseFiles();
    await s.notify(note("in3"));
    await s.notify(note("in4"));
    logged.mockRestore();
    warned.mockRestore();
    const stored = await Promise.all(
      (await s.messages()).map((m) => s.text(m.textStorageId)),
    );
    expect(stored).toEqual([undefined, BODY]);
    const notes = (await s.rows()).map((r) => r.appNote?.split(" ")[0]);
    expect(notes).toEqual([undefined, "duplicate", "Message-ID", "duplicate"]);
  });

  test("two mails that lack a file have a key each, as it may be another", async () => {
    const s = await setup({ onInbound: true });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    refuseFiles((file) => file.size === 8 && NO_ROOM);
    for (const [i, content] of ["too much", "TOO MUCH"].entries()) {
      const a = { filename: "a", contentType: "text/plain", size: 8 };
      const bytes = new TextEncoder().encode(content).buffer as ArrayBuffer;
      s.setMail(
        mail({
          attachments: [{ ...a, disposition: "attachment", content: bytes }],
        }),
      );
      await s.notify(note(`in${i}`, { recipients: [`a${i}@example.com`] }));
    }
    logged.mockRestore();
    warned.mockRestore();
    const keys = (receivedInbound as InboundForApp[]).map((m) => m.mailKey);
    expect(new Set(keys).size).toBe(2);
  });

  test("a type too long to be stored isn't cut to another", async () => {
    const s = await setup({ onInbound: true });
    const contentType = `text/html${"x".repeat(300)}`;
    const content = new ArrayBuffer(1);
    const a = { filename: "a", contentType, size: 1, content };
    s.setMail(mail({ attachments: [{ ...a, disposition: "attachment" }] }));
    await s.notify(note());
    const types = (await storedFiles(s)).map((f) => f.contentType);
    expect(types).toEqual(["text/plain", undefined]);
  });

  test("a mail's files are noted on its row before the message is stored", async () => {
    const s = await setup({ onInbound: true });
    const kinds = ["a", "b", "c"].flatMap((c) => Array(8).fill(c));
    s.setMail(
      mail({
        html: "<p>hi</p>",
        attachments: kinds.map((c, i) => ({
          filename: `${i}`,
          contentType: "text/plain",
          size: 1,
          disposition: "attachment",
          content: new TextEncoder().encode(c).buffer as ArrayBuffer,
        })),
      }),
    );
    let noted = 0;
    mutations.around = async (name, run) => {
      const result = await run();
      const [row] = await s.rows();
      if (name === "held:hold") noted = row?.heldFiles?.length ?? 0;
      return result;
    };
    await s.notify(note());
    // The text, the HTML and 24 attachments, all but the last six.
    expect(noted).toBe(20);
    const [message] = await s.messages();
    expect(await s.text(message?.textStorageId)).toBe("hi");
    expect(await s.text(message?.htmlStorageId)).toContain("hi");
    expect((await filesOf(s)).map(([, content]) => content)).toEqual(kinds);
    expect(await storedFiles(s)).toHaveLength(26);
    expect((await s.rows())[0]).not.toHaveProperty("heldFiles");
  });

  test("the same mail with it is no repeat of the one without", async () => {
    const s = await setup({ onInbound: true });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    // It isn't all there either way.
    s.setFetch(async (_creds, _n, keep) => ({
      ...(await twoFiles(false)(keep)),
      truncated: true,
    }));
    refuseFiles((file) => file.size === 8 && NO_ROOM);
    await s.notify(note("in1"));
    refuseFiles();
    await s.notify(note("in2"));
    await s.notify(note("in3"));
    logged.mockRestore();
    const counts = (receivedInbound as InboundForApp[]).map(
      (m) => m.attachments.length,
    );
    expect(counts).toEqual([1, 2]);
    expect((await s.rows()).at(-1)?.appNote).toMatch(/^duplicate/);
  });

  test.each([
    ["mime parse error: text/plain", 1],
    // Nothing says that it is the type: so at last it is stored without.
    ["it just can't", 4],
  ])(
    "one whose type Convex refuses, though it looks like one, has none (%s)",
    async (reason, count) => {
      const s = await setup({ onInbound: true });
      const logged = vi.spyOn(console, "warn").mockImplementation(() => {});
      let tries = 0;
      s.setFetch(async (_creds, _n, keep) => {
        tries += 1;
        return await twoFiles(true)(keep);
      });
      refuseFiles((file) => file.type !== "" && reason);
      await s.notify(note());
      expect(tries).toBe(count);
      expect(last().attachments.map((a) => a.contentType)).toEqual([
        "text/plain",
        "text/plain",
      ]);
      expect(last().truncated).toBeUndefined();
      const types = (await storedFiles(s)).map((f) => f.contentType);
      expect(types).toEqual([undefined, undefined, undefined]);
      // So that the next such type is found.
      expect(logged).toHaveBeenCalledTimes(3);
      logged.mockRestore();
    },
  );

  test.each([false, true])(
    "one that is refused once is there after the next try (%s)",
    async (isLarge) => {
      const s = await setup({ onInbound: true });
      let tries = 0;
      s.setFetch(async (_creds, _n, keep) => {
        tries += 1;
        return await twoFiles(isLarge)(keep);
      });
      refuseFiles((file) => tries === 1 && file.size === 8 && NO_ROOM);
      await s.notify(note());
      expect(tries).toBe(2);
      expect(last().truncated).toBeUndefined();
      expect(last().attachments).toHaveLength(2);
      expect(await storedFiles(s)).toHaveLength(3);
    },
  );

  test.each([false, true])(
    "when none can be, the mail fails, and none is left out (%s)",
    async (isLarge) => {
      const s = await setup({ onInbound: true, onInboundFailed: true });
      s.setFetch(async (_creds, _n, keep) => ({
        ...(await twoFiles(isLarge)(keep)),
        text: undefined,
      }));
      refuseFiles(() => NO_ROOM);
      await s.notify(note());
      expect(receivedInbound).toEqual([]);
      expect(receivedFailures).toMatchObject([
        { tries: 4, failure: expect.stringContaining("no room") },
      ]);
      expect(await storedFiles(s)).toEqual([]);

      refuseFiles();
      const [row] = await s.rows();
      await s.t.action(s.email.inbound.retry, { id: row?._id as string });
      await s.drain();
      expect(last().attachments).toHaveLength(2);
    },
  );
});

describe("onInboundFailed", () => {
  const failures = () => receivedFailures as InboundFailedForApp[];
  const broken = async () => {
    throw new Error("provider said no to re_secret_key");
  };
  /** Convex says that a run is over. But it may go on, to its end. */
  const over = async (
    s: Awaited<ReturnType<typeof setup>>,
    inboundId: string | undefined,
    result: object,
  ) =>
    await s.inComponent((ctx) =>
      (ctx as unknown as { runMutation: RunMutation }).runMutation(
        internal.inbound.processed,
        { workId: "w", context: { inboundId }, result },
      ),
    );
  const BUSY =
    'Documents read from or written to the "contacts" table changed while this mutation was being run and on every subsequent retry.';

  test("is told once of a mail that ends failed, and again after a retry", async () => {
    const s = await setup({ onInbound: true, onInboundFailed: true });
    s.setFetch(broken);
    await s.notifyIn(
      "acme",
      note("in1", {
        recipients: ["Support@Example.com", "a@example.com"],
        from: "bob@example.com",
        rfcMessageId: "<m1 (comment)@example.com>",
      }),
    );
    const [row] = await s.rows();
    expect(row?.state).toBe("failed");
    const told = {
      id: row?._id,
      tenant: "acme",
      provider: "resend",
      providerId: "in1",
      mailId: readMessageIds([
        { name: "Message-ID", value: "<m1 (comment)@example.com>" },
      ]).mailId,
      from: "bob@example.com",
      deliveredTo: ["support@example.com", "a@example.com"],
      receivedAt: row?._creationTime,
      tries: 4,
      failure: row?.failure,
    };
    expect(failures()).toEqual([told]);
    expect(told.failure).toContain("provider said no");
    expect(told.failure).not.toContain("re_secret_key");
    expect(receivedInbound).toEqual([]);

    await s.t.action(s.email.inbound.retry, { id: row?._id as string });
    await s.drain();
    expect(failures()).toEqual([told, { ...told, tries: 8 }]);

    s.setFetch(async () => mail());
    await s.t.action(s.email.inbound.retry, { id: row?._id as string });
    await s.drain();
    expect(failures()).toHaveLength(2);
    expect(receivedInbound).toHaveLength(1);
    // What was only kept to tell of a failure is gone: 0.2.0 doesn't know it.
    const [stored] = await s.rows();
    expect(stored).not.toHaveProperty("tries");
    expect(stored?.notification).not.toHaveProperty("rfcMessageId");
    expect(stored?.notification?.recipients).toHaveLength(2);
  });

  test("gets what is known of a raw mail", async () => {
    const s = await setup({ onInboundFailed: true });
    vi.mocked(parseMail).mockRejectedValueOnce(new Error("can't be read"));
    const id = await s.t.action(s.email.inbound.receiveRaw, {
      config: s.config,
      mime: new TextEncoder().encode("Subject: x\r\n\r\n")
        .buffer as ArrayBuffer,
      source: "router",
    });
    await s.drain();
    const [row] = await s.rows();
    expect(failures()).toEqual([
      {
        id,
        provider: "raw",
        source: "router",
        receivedAt: row?._creationTime,
        tries: 1,
        failure: "can't be read",
      },
    ]);
  });

  test("has the Message-ID of a mail that was read but not stored", async () => {
    const s = await setup({ onInboundFailed: true });
    const attachment = {
      filename: "a.txt",
      contentType: "text/plain",
      size: 1,
      // Nothing that `commit` takes.
      disposition: "other" as "attachment",
      content: new ArrayBuffer(1),
    };
    s.setMail(
      mail({ messageId: "<read@example.com>", attachments: [attachment] }),
    );
    await s.notify(note());
    expect(failures()).toMatchObject([
      { mailId: "<read@example.com>", tries: 1 },
    ]);
  });

  test("says when an address is left out", async () => {
    const s = await setup({ onInboundFailed: true });
    s.setFetch(broken);
    const recipients = Array.from({ length: 501 }, (_, i) => `u${i}@x.io`);
    await s.notify(note("in1", { recipients }));
    expect(failures()[0]?.deliveredTo).toHaveLength(500);
    expect(failures()[0]?.deliveredToCut).toBe(true);
  });

  test("a hook that throws is undone, and the mail is failed all the same", async () => {
    const s = await setup({ onInboundFailed: true });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    s.setFetch(broken);
    script.onInboundFailed = async (_mail, ctx) => {
      await ctx.scheduler.runAfter(
        0,
        makeFunctionReference<"mutation">("recorder:unsubscribed"),
        { address: "x@example.com", category: "c", at: 1 },
      );
      throw new Error("the app has a bug");
    };
    await s.notify(note());
    expect((await s.rows())[0]).toMatchObject({
      state: "failed",
      tries: 4,
      failure: expect.stringContaining("provider said no"),
    });
    expect(failures()).toHaveLength(1);
    expect(logged).toHaveBeenCalledWith(
      expect.stringContaining("the app has a bug"),
    );
    logged.mockRestore();
  });

  test("is told of a run that ended with nothing recorded, or was canceled", async () => {
    const s = await setup({ onInboundFailed: true });
    await s.notify();
    const end = async (result: object, rerun?: string) => {
      const inboundId = await s.inComponent(async (ctx) =>
        (
          ctx.db as unknown as {
            insert: (t: string, d: object) => Promise<string>;
          }
        ).insert("inbound", {
          provider: "resend",
          providerId: `in-${failures().length}`,
          notification: note(),
          state: "received",
          tries: 2,
        }),
      );
      await s.t.run(async (ctx) => {
        await ctx.runMutation(
          (s.email as unknown as { inbound: { processed: never } }).inbound
            .processed,
          {
            workId: "w",
            context: { inboundId, tries: 2, rerun },
            result,
          } as never,
        );
      });
    };
    await end({ kind: "failed", error: "timed out" }, "withoutHtml");
    await end({ kind: "canceled" });
    expect(failures()).toMatchObject([
      { tries: 2, failure: "timed out" },
      { tries: 2, failure: "processing was canceled" },
    ]);
  });

  test("a repeat that failed at first has no more on its row than another", async () => {
    const s = await setup({ onInbound: true, onInboundFailed: true });
    await s.notify(note("in1", { rfcMessageId: "<m1@example.com>" }));
    let turn = 0;
    s.setFetch(async () => {
      turn += 1;
      return turn === 1 ? await broken() : mail();
    });
    await s.notify(note("in2", { rfcMessageId: "<m1@example.com>" }));
    expect(turn).toBe(2);
    const row = (await s.rows()).at(-1);
    expect(row?.appNote).toMatch(/^duplicate/);
    // 0.2.0 knows neither.
    expect(row).not.toHaveProperty("tries");
    expect(row?.notification).not.toHaveProperty("rfcMessageId");
  });

  test("counts a run that ended with nothing recorded, and those of 0.2.0", async () => {
    const s = await setup({ onInboundFailed: true });
    let turn = 0;
    s.setFetch(async () => {
      turn += 1;
      const [row] = await s.rows();
      if (turn === 1) {
        await over(s, row?._id, { kind: "failed", error: "timed out" });
      }
      return await broken();
    });
    await s.notify(note());
    await s.drain();
    expect(failures()).toMatchObject([{ tries: 5 }]);

    const inboundId = await s.inComponent((ctx) =>
      (
        ctx.db as unknown as {
          insert: (t: string, d: object) => Promise<string>;
        }
      ).insert("inbound", {
        provider: "resend",
        state: "received",
        attempts: 2,
      }),
    );
    await over(s, inboundId, { kind: "canceled" });
    expect(failures()[1]).toMatchObject({ id: inboundId, tries: 3 });
  });

  test("has the Message-ID of a mail that was read, but could never be stored", async () => {
    const s = await setup({ onInboundFailed: true });
    s.setMail(mail({ messageId: "<read@example.com>" }));
    mutations.around = async (name, run) => {
      if (name === "inbound:commit") throw new Error(BUSY);
      return await run();
    };
    await s.notify(note());
    expect(failures()).toMatchObject([
      { mailId: "<read@example.com>", tries: 4 },
    ]);
  });

  test.each([
    ["a fetched mail", false],
    ["a raw mail", true],
  ])(
    "isn't called for %s that was stored, though Convex said it wasn't",
    async (_, isRaw) => {
      const s = await setup({ onInbound: true, onInboundFailed: true });
      mutations.around = async (name, run) => {
        const result = await run();
        if (name === "inbound:commit") throw new Error("something went wrong");
        return result;
      };
      if (isRaw) {
        await s.t.action(s.email.inbound.receiveRaw, {
          config: s.config,
          mime: new TextEncoder().encode("Subject: x\r\n\r\nhi\r\n")
            .buffer as ArrayBuffer,
          source: "router",
        });
        await s.drain();
      } else await s.notify(note());
      expect(receivedInbound).toHaveLength(1);
      expect(failures()).toEqual([]);
      const [row] = await s.rows();
      expect(row?.state).toBe("handled");
      expect(row).not.toHaveProperty("failure");
      expect(await s.text((await s.messages())[0]?.textStorageId)).toContain(
        "hi",
      );
    },
  );

  test.each([
    ["the other is still to come", false],
    ["the other has stored it", true],
  ])(
    "nor for a raw mail of two runs, of which one failed: %s",
    async (_, isStored) => {
      const s = await setup({ onInbound: true, onInboundFailed: true });
      let turn = 0;
      vi.mocked(parseMail).mockImplementation(async () => {
        turn += 1;
        if (turn > 1) return mail();
        const [row] = await s.rows();
        await over(s, row?._id, { kind: "failed", error: "timed out" });
        if (isStored) {
          await s.t.action(
            internal.inbound.process as unknown as FunctionReference<"action">,
            { inboundId: row?._id },
          );
          expect(receivedInbound).toHaveLength(0);
          expect((await s.rows())[0]?.state).toBe("fetched");
        }
        throw new Error("can't be read");
      });
      await s.t.action(s.email.inbound.receiveRaw, {
        config: s.config,
        mime: new ArrayBuffer(1),
        source: "router",
      });
      await s.drain();
      vi.mocked(parseMail).mockReset();
      expect(failures()).toEqual([]);
      expect(receivedInbound).toHaveLength(1);
      expect((await s.rows())[0]?.state).toBe("handled");
    },
  );

  test.each(["can't be read", "can't be fetched"])(
    "nor by a run that was over before it began: %s",
    async (why) => {
      const s = await setup({ onInbound: true, onInboundFailed: true });
      const isRaw = why === "can't be read";
      // Its second run is queued, and the first begins only now.
      s.setFetch(async () => {
        throw new Error(why);
      });
      await s.inComponent(async (ctx) => {
        const { db, scheduler } = ctx as unknown as {
          db: { insert: (table: string, doc: object) => Promise<string> };
          scheduler: {
            runAfter: (ms: number, f: unknown, args: object) => Promise<void>;
          };
        };
        const inboundId = await db.insert("inbound", {
          provider: isRaw ? "raw" : "resend",
          state: "received",
          tries: 2,
          ...(isRaw ? {} : { notification: note() }),
        });
        await scheduler.runAfter(0, internal.inbound.process, { inboundId });
      });
      await s.drain();
      expect(failures()).toEqual([]);
      const [row] = await s.rows();
      expect(row).toMatchObject({ state: "received", tries: 2 });
      expect(row?.attempts).toBeUndefined();
    },
  );

  test("nor does a run whose turn is over have the mail fetched again", async () => {
    const s = await setup({ onInbound: true, onInboundFailed: true });
    let turn = 0;
    s.setFetch(async () => {
      turn += 1;
      if (turn > 1) return mail();
      const [row] = await s.rows();
      await over(s, row?._id, { kind: "failed", error: "timed out" });
      throw new Error("the line went down");
    });
    await s.notify(note());
    await s.drain();
    expect(turn).toBe(2);
    expect(receivedInbound).toHaveLength(1);
  });

  describe("a run that Convex says failed, though what it recorded is there", () => {
    const LOST = "connection lost";
    /** The first run was ended for `error`, and goes on all the same. */
    const isEnded = async (
      s: Awaited<ReturnType<typeof setup>>,
      error: string | undefined,
    ) => {
      if (error === undefined) return;
      const [row] = await s.rows();
      await over(s, row?._id, { kind: "failed", error });
    };
    const sayLost = () => {
      mutations.around = async (name, run) => {
        const result = await run();
        if (name === "inbound:fetchFailed") throw new Error(LOST);
        return result;
      };
    };

    test.each([
      ["the first run", undefined, 2],
      ["one after a run that failed", "boom", 3],
      ["one without HTML", "timed out", 3],
    ])("leaves the next its turn: %s", async (_, error, count) => {
      const s = await setup({ onInbound: true, onInboundFailed: true });
      let fetches = 0;
      s.setFetch(async () => {
        fetches += 1;
        if (fetches === 1) await isEnded(s, error);
        if (fetches < count) return await broken();
        return mail();
      });
      sayLost();
      await s.notify(note());
      expect(fetches).toBe(count);
      expect(failures()).toEqual([]);
      expect(receivedInbound).toHaveLength(1);
      expect((await s.rows())[0]?.state).toBe("handled");
    });

    test.each([
      ["the first run", undefined, 4],
      ["one after a run that failed", "boom", 5],
      ["one without HTML", "timed out", 5],
    ])(
      "is followed by all the tries there are, and the mail ends: %s",
      async (_, error, count) => {
        const s = await setup({ onInbound: true, onInboundFailed: true });
        let fetches = 0;
        s.setFetch(async () => {
          fetches += 1;
          if (fetches === 1) await isEnded(s, error);
          return await broken();
        });
        sayLost();
        await s.notify(note());
        expect(fetches).toBe(count);
        expect(failures()).toMatchObject([{ tries: count }]);
        expect((await s.rows())[0]?.state).toBe("failed");
      },
    );

    /** Which of the runs are recorded: each bit is one. */
    const patterns = Array.from({ length: 16 }, (_, i) => i);

    test.each(patterns)(
      "ends whichever of its runs are recorded, and a retry gets it (%i)",
      async (pattern) => {
        const s = await setup({ onInbound: true, onInboundFailed: true });
        s.setFetch(broken);
        let run = 0;
        mutations.around = async (name, record) => {
          if (name !== "inbound:fetchFailed") return await record();
          if ((pattern >> run++) & 1) await record();
          throw new Error(LOST);
        };
        await s.notify(note());
        const [row] = await s.rows();
        expect(row?.state).toBe("failed");
        expect(failures()).toHaveLength(1);
        // The first run of the retry isn't recorded, and is followed all the same.
        mutations.around = async (name, record) => {
          if (name === "inbound:fetchFailed") throw new Error(LOST);
          return await record();
        };
        let again = 0;
        s.setFetch(async () => (again++ === 0 ? await broken() : mail()));
        await s.t.action(s.email.inbound.retry, { id: row?._id as string });
        await s.drain();
        expect((await s.rows())[0]?.state).toBe("handled");
        expect(receivedInbound).toHaveLength(1);
      },
    );
  });

  test.each([
    ["inbound:fetchFailed", 4, "provider said no"],
    ["inbound:fail", 1, "can't be read"],
  ])(
    "a hook that others are too busy for is called later, with the first reason (%s)",
    async (name, tries, reason) => {
      const s = await setup({ onInbound: true, onInboundFailed: true });
      let fetches = 0;
      s.setFetch(async () => {
        fetches += 1;
        return await broken();
      });
      mutations.around = async (called, run) => {
        const [row] = await s.rows();
        const isLast = (row?.attempts ?? 0) === tries - 1;
        // Convex undoes it all, and says so to the action.
        if (called === name && isLast) throw new Error(BUSY);
        return await run();
      };
      if (tries === 1) {
        vi.mocked(parseMail).mockRejectedValueOnce(new Error("can't be read"));
        await s.t.action(s.email.inbound.receiveRaw, {
          config: s.config,
          mime: new ArrayBuffer(1),
          source: "router",
        });
        await s.drain();
      } else await s.notify(note());
      expect(failures()).toMatchObject([
        { tries, failure: expect.stringContaining(reason) },
      ]);
      expect((await s.rows())[0]).toMatchObject({
        state: "failed",
        failure: expect.stringContaining(reason),
      });
      expect(fetches).toBe(tries === 1 ? 0 : 4);
    },
  );

  test("isn't called for a mail that arrives or is left unhandled", async () => {
    const s = await setup({ onInbound: true, onInboundFailed: true });
    script.onInbound = () => {
      throw new Error("the app has a bug");
    };
    await s.notify(note());
    expect((await s.rows())[0]?.state).toBe("unhandled");
    expect(failures()).toEqual([]);
  });
});

describe("a received mail whose run was lost", () => {
  type S = Awaited<ReturnType<typeof setup>>;
  type Component = {
    runMutation: RunMutation;
    runQuery: (f: unknown, args: object) => Promise<unknown>;
    scheduler: {
      runAfter: (ms: number, f: unknown, args: object) => Promise<unknown>;
    };
    db: {
      insert: (table: string, doc: object) => Promise<string>;
      patch: (id: string, doc: object) => Promise<void>;
      query: (table: string) => { collect: () => Promise<{ _id: string }[]> };
    };
  };
  const MINUTE = 60 * 1000;
  const HOUR = 60 * MINUTE;
  const inComponent = async <R>(s: S, f: (ctx: Component) => Promise<R>) =>
    (await s.inComponent((ctx) => f(ctx as unknown as Component))) as R;
  const failures = () => receivedFailures as InboundFailedForApp[];
  const hasEnded = async (s: S) =>
    expect((await s.rows()).filter((r) => "run" in r)).toEqual([]);

  /** The job that the component has Convex run every hour. */
  const look = async (s: S) =>
    await inComponent(s, (ctx) =>
      ctx.scheduler.runAfter(0, internal.inbound.lookForLost, {}),
    );
  const later = async (s: S, ms = HOUR) => {
    vi.setSystemTime(Date.now() + ms);
    await look(s);
    await s.drain();
  };
  /** What a look would find if it were this much later. */
  const lostIn = async (s: S, ms: number) => {
    const lost: unknown[] = [];
    for (const state of ["received", "fetched"]) {
      const part = await inComponent(s, (ctx) =>
        ctx.runQuery(internal.inbound.lostRuns, {
          state,
          now: Date.now() + ms,
          after: 0,
        }),
      );
      lost.push(...(part as { lost: unknown[] }).lost);
    }
    return lost;
  };
  /** A run ends, and how it ended is never recorded. */
  const lose = (isLost: () => boolean = () => true) => {
    mutations.around = async (name, run) =>
      /^inbound:(commit|fail|fetchFailed)$/.test(name) && isLost()
        ? true
        : await run();
  };
  const setUpLost = async (count = 1) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const s = await setup({ onInbound: true, onInboundFailed: true });
    s.setFetch(async (_creds, n) => {
      s.fetches.push(n);
      return mail({ messageId: `<${n.providerId}@example.com>` });
    });
    lose();
    await s.notify(
      ...Array.from({ length: count }, (_, i) => note(`in${i + 1}`)),
    );
    expect(await s.rows()).toHaveLength(count);
    expect((await s.rows())[0]?.state).toBe("received");
    return s;
  };
  /** An outcome that is recorded late, of a run from `row` as it was then. */
  const recordLate = async (s: S, row: Doc<"inbound">, result: object) =>
    await inComponent(s, async (ctx) => {
      await ctx.runMutation(internal.inbound.processed, {
        workId: row.run?.workId ?? "w",
        context: {
          inboundId: row._id,
          tries: row.tries,
          rerun: row.run?.rerun,
        },
        result,
      });
    });

  afterEach(() => {
    vi.mocked(console.error).mockRestore?.();
    vi.mocked(console.warn).mockRestore?.();
  });

  test("is looked for every hour", () => {
    const { crons: jobs } = crons as unknown as { crons: unknown };
    expect(jobs).toEqual({
      "look for received mail whose run was lost": {
        name: "inbound:lookForLost",
        args: [{}],
        schedule: { type: "interval", hours: 1 },
      },
    });
  });

  test("is run once more", async () => {
    const s = await setUpLost();
    mutations.around = undefined;
    await later(s);
    expect(s.fetches).toHaveLength(2);
    expect(receivedInbound).toHaveLength(1);
    expect(failures()).toEqual([]);
    expect((await s.rows())[0]?.state).toBe("handled");
    await hasEnded(s);
  });

  test("is found beside one whose run Workpool can't know, and so is that", async () => {
    const s = await setUpLost(3);
    mutations.around = undefined;
    await inComponent(s, async (ctx) => {
      const [row] = await ctx.db.query("inbound").collect();
      await ctx.db.patch(row?._id as string, {
        run: { workId: "of-another-deployment" },
      });
    });
    await later(s);
    expect((await s.rows()).map((r) => r.state)).toEqual(
      Array(3).fill("handled"),
    );
    expect(receivedInbound).toHaveLength(3);
    const said = vi.mocked(console.error).mock.calls.map(([line]) => line);
    for (const row of await s.rows()) {
      expect(said).toContain(
        `[convex-email] inbound mail ${row._id}: its run was lost`,
      );
    }
    await hasEnded(s);
  });

  test("isn't taken for lost when Workpool can't be asked", async () => {
    const s = await setUpLost();
    mutations.around = undefined;
    const asked = vi
      .spyOn(Workpool.prototype, "statusBatch")
      .mockRejectedValue(new Error("Too many bytes read"));
    try {
      await later(s);
      expect(asked).toHaveBeenCalled();
      expect((await s.rows())[0]?.state).toBe("received");
    } finally {
      asked.mockRestore();
    }
    await later(s);
    expect((await s.rows())[0]?.state).toBe("handled");
  });

  test("ends failed when every run is lost, and the app is told once", async () => {
    const s = await setUpLost();
    for (let i = 0; i < 6; i++) await later(s);
    expect(s.fetches).toHaveLength(3);
    const [row] = await s.rows();
    expect(row).toMatchObject({
      state: "failed",
      failure: expect.stringContaining("was never recorded"),
    });
    expect(failures()).toMatchObject([
      { id: row?._id, tries: 3, failure: row?.failure },
    ]);
    await hasEnded(s);

    // And a retry by the app starts from the beginning.
    await s.t.action(s.email.inbound.retry, { id: row?._id as string });
    await s.drain();
    for (let i = 0; i < 6; i++) await later(s);
    expect(s.fetches).toHaveLength(6);
    expect(failures()).toMatchObject([{ tries: 3 }, { tries: 6 }]);
  });

  test("ends failed when its last fetch fails, without a wait for more", async () => {
    const s = await setUpLost();
    mutations.around = undefined;
    await inComponent(s, async (ctx) => {
      const [row] = await ctx.db.query("inbound").collect();
      await ctx.db.patch(row?._id as string, { attempts: 3, tries: 4 });
    });
    s.setFetch(async () => {
      throw new Error("provider said no");
    });
    await later(s);
    expect(failures()).toMatchObject([
      { tries: 5, failure: expect.stringContaining("provider said no") },
    ]);
  });

  test("isn't one that is going on, waits in a full queue or between two tries", async () => {
    const s = await setup({ onInbound: true, onInboundFailed: true });
    const going: (() => void)[] = [];
    let isDown = true;
    s.setFetch(async (_creds, n) => {
      s.fetches.push(n);
      await new Promise<void>((resolve) => going.push(resolve));
      if (isDown) throw new Error("provider said no");
      return mail({ messageId: `<${n.providerId}@example.com>` });
    });
    await s.ingest("resend", ...[1, 2, 3, 4, 5, 6, 7].map((i) => note(`${i}`)));
    await vi.advanceTimersByTimeAsync(20_000);

    // Five go on, and two wait for them.
    expect(going).toHaveLength(5);
    expect(await lostIn(s, 100 * HOUR)).toEqual([]);

    for (const end of going.splice(0)) end();
    await vi.advanceTimersByTimeAsync(5000);
    // Two go on, and five wait for their next try.
    expect(going).toHaveLength(2);
    expect((await s.rows()).filter((r) => r.attempts === 1)).toHaveLength(5);
    expect(await lostIn(s, 100 * HOUR)).toEqual([]);

    isDown = false;
    const drained = s.drain();
    while ((await s.rows()).some((r) => r.state !== "handled")) {
      for (const end of going.splice(0)) end();
      await vi.advanceTimersByTimeAsync(1000);
    }
    await drained;
    expect(s.fetches).toHaveLength(12);
    expect(receivedInbound).toHaveLength(7);
    expect(failures()).toEqual([]);
  });

  test("isn't one whose end is recorded between the two looks", async () => {
    const s = await setUpLost();
    const [row] = (await s.rows()) as [Doc<"inbound">];
    mutations.around = undefined;
    vi.setSystemTime(Date.now() + HOUR);
    await look(s);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(s.fetches).toHaveLength(1);
    await recordLate(s, row, { kind: "failed", error: "boom" });
    await s.drain();
    expect(s.fetches).toHaveLength(2);
    expect(receivedInbound).toHaveLength(1);
  });

  test.each([
    ["ran again", 1],
    ["ended failed", 3],
  ])(
    "stays as it is when the end of its run is recorded after it %s",
    async (_, looks) => {
      const s = await setUpLost();
      let row = (await s.rows())[0] as Doc<"inbound">;
      for (let i = 1; i < looks; i++) {
        await later(s);
        row = (await s.rows())[0] as Doc<"inbound">;
      }
      if (looks === 1) mutations.around = undefined;
      await later(s);
      const before = await s.rows();
      expect(before[0]?.state).toBe(looks === 1 ? "handled" : "failed");
      await recordLate(s, row, { kind: "failed", error: "boom" });
      await recordLate(s, row, { kind: "canceled" });
      await later(s);
      expect(await s.rows()).toEqual(before);
      expect(s.fetches).toHaveLength(looks === 1 ? 2 : 3);
      expect(receivedInbound).toHaveLength(looks === 1 ? 1 : 0);
      expect(failures()).toHaveLength(looks === 1 ? 0 : 1);
    },
  );

  test("is found however many wait", async () => {
    const s = await setUpLost(3);
    const [row] = await s.rows();
    // Of an earlier version, and each is run again.
    await inComponent(s, async (ctx) => {
      for (let i = 0; i < 240; i++) {
        const { _id, _creationTime, run, ...others } = row as Doc<"inbound">;
        await ctx.db.insert("inbound", {
          ...others,
          providerId: `old${i}`,
          notification: note(`old${i}`),
        });
      }
    });
    mutations.around = undefined;
    const parts = await inComponent(s, async (ctx) => {
      const sizes: number[] = [];
      let after: number | undefined = 0;
      while (after !== undefined) {
        const part = (await ctx.runQuery(internal.inbound.lostRuns, {
          state: "received",
          now: Date.now() + 25 * HOUR,
          after,
        })) as { lost: unknown[]; next?: number };
        sizes.push(part.lost.length);
        after = part.next;
      }
      return sizes;
    });
    expect(parts.reduce((a, b) => a + b)).toBe(243);
    expect(parts.length).toBeGreaterThan(1);
  });

  test("of an earlier version, which kept no note of it, is given a day", async () => {
    const s = await setUpLost();
    await inComponent(s, async (ctx) => {
      const [row] = await ctx.db.query("inbound").collect();
      await ctx.db.patch(row?._id as string, { run: undefined });
    });
    mutations.around = undefined;
    await later(s, 23 * HOUR);
    expect(s.fetches).toHaveLength(1);
    await later(s, 2 * HOUR);
    expect(s.fetches).toHaveLength(2);
    expect(receivedInbound).toHaveLength(1);
    expect(failures()).toEqual([]);
  });

  test("of an earlier version, whose run was only waiting, is taken in once", async () => {
    const s = await setUpLost();
    const inboundId = await inComponent(s, async (ctx) => {
      const [row] = await ctx.db.query("inbound").collect();
      await ctx.db.patch(row?._id as string, { run: undefined });
      return row?._id;
    });
    mutations.around = undefined;
    vi.setSystemTime(Date.now() + 25 * HOUR);
    await look(s);
    // It begins when the mail is already queued once more.
    await inComponent(s, (ctx) =>
      ctx.scheduler.runAfter(5 * MINUTE + 1, internal.inbound.process, {
        inboundId,
      }),
    );
    await s.drain();
    expect(receivedInbound).toHaveLength(1);
    expect(failures()).toEqual([]);
    await hasEnded(s);
  });

  test("is one that Workpool gave up on", async () => {
    const s = await setup({ onInbound: true });
    await s.ingest("resend", note());
    expect(await lostIn(s, 2 * HOUR)).toEqual([]);
    const [row] = (await s.rows()) as [Doc<"inbound">];
    await (
      s.t as unknown as {
        runInComponent: (
          path: string,
          f: (ctx: Component) => Promise<unknown>,
        ) => Promise<unknown>;
      }
    ).runInComponent("email/callbacks", (ctx) =>
      ctx.db.insert("deadLetter", {
        workId: row.run?.workId,
        attempt: 0,
        error: "too many system operations",
      }),
    );
    expect(await lostIn(s, 2 * HOUR)).toEqual([
      { inboundId: row._id, workId: row.run?.workId },
    ]);
    await s.drain();
  });

  describe("once it is stored", () => {
    const LOST_NOTE =
      "how the onInbound call ended was never recorded: it may have done its work";
    /** `onInbound` was called for a mail, and how that ended isn't recorded. */
    const setUpLostEnd = async (
      answer: () => unknown = () => ({ handled: true }),
    ) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const s = await setup({ onInbound: true, onInboundFailed: true });
      script.onInbound = answer as typeof script.onInbound;
      const ends: HandlerEnd[] = [];
      mutations.atHandlerEnd = (end) => {
        ends.push(end);
        return null;
      };
      await s.notify(note());
      expect(receivedInbound).toHaveLength(1);
      expect((await s.rows())[0]?.state).toBe("fetched");
      return { ...s, ends };
    };
    const recordEnd = async (s: S, end: HandlerEnd | undefined, over = {}) => {
      mutations.atHandlerEnd = undefined;
      await inComponent(s, async (ctx) => {
        await ctx.runMutation(internal.inbound.handlerDone, {
          ...(end as HandlerEnd),
          ...over,
        });
      });
    };
    const retry = async (s: S) => {
      const [row] = await s.rows();
      return await s.t.action(s.email.inbound.retry, {
        id: row?._id as string,
      });
    };
    const listed = async (s: S) =>
      await s.t.query(s.email.inbound.listUnhandled, { limit: 10 });
    /** As 0.2.0 left it, which kept no note of the call. */
    const forgetRun = async (s: S) =>
      await inComponent(s, async (ctx) => {
        const [row] = await ctx.db.query("inbound").collect();
        await ctx.db.patch(row?._id as string, { run: undefined });
      });

    test("is unhandled, and the app's handler is called again only by a retry", async () => {
      const s = await setUpLostEnd();
      expect(await retry(s)).toEqual({ acted: false, state: "fetched" });
      for (let i = 0; i < 3; i++) await later(s);
      const [row] = await s.rows();
      expect(await listed(s)).toMatchObject([
        { id: row?._id, state: "unhandled", appNote: LOST_NOTE },
      ]);
      expect(receivedInbound).toHaveLength(1);
      expect(failures()).toEqual([]);
      await hasEnded(s);

      // The call after a retry can be lost as well.
      expect(await retry(s)).toEqual({ acted: true, state: "unhandled" });
      await s.drain();
      expect((await s.rows())[0]?.state).toBe("fetched");
      await later(s);
      expect(await listed(s)).toHaveLength(1);

      mutations.atHandlerEnd = undefined;
      await retry(s);
      await s.drain();
      expect(receivedInbound).toHaveLength(3);
      expect((await s.rows())[0]?.state).toBe("handled");
      expect(s.fetches).toHaveLength(1);
      await hasEnded(s);
    });

    test("isn't one whose call waits in a full queue or goes on", async () => {
      const s = await setup({ onInbound: true });
      script.onInbound = () => ({ handled: false });
      await s.notify(note("old"));
      const going: (() => void)[] = [];
      s.setFetch(async (_creds, n) => {
        await new Promise<void>((resolve) => going.push(resolve));
        return mail({ messageId: `<${n.providerId}@example.com>` });
      });
      await s.ingest("resend", ...[1, 2, 3, 4, 5].map((i) => note(`${i}`)));
      await vi.advanceTimersByTimeAsync(20_000);
      expect(going).toHaveLength(5);

      script.onInbound = () => ({ handled: true });
      await retry(s);
      await vi.advanceTimersByTimeAsync(20_000);
      expect((await s.rows())[0]?.state).toBe("fetched");
      expect(receivedInbound).toHaveLength(1);
      expect(await lostIn(s, 100 * HOUR)).toEqual([]);

      // Until the handler has run, no moment looks like the end of it.
      for (const end of going.splice(0)) end();
      while (receivedInbound.length === 1) {
        expect(await lostIn(s, 100 * HOUR)).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
      }
      await s.drain();
      expect((await s.rows())[0]?.state).toBe("handled");
    });

    test("isn't one whose end is recorded between the two looks", async () => {
      const s = await setUpLostEnd();
      vi.setSystemTime(Date.now() + HOUR);
      await look(s);
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect((await s.rows())[0]?.state).toBe("fetched");
      await recordEnd(s, s.ends[0]);
      await s.drain();
      expect((await s.rows())[0]?.state).toBe("handled");
      expect(console.error).not.toHaveBeenCalled();
      await hasEnded(s);
    });

    test.each([
      [
        "handled",
        { kind: "success", returnValue: { handled: true, note: "filed" } },
        { state: "handled", appNote: "filed" },
      ],
      [
        "not handled",
        { kind: "success", returnValue: { handled: false } },
        { state: "unhandled", appNote: undefined },
      ],
      [
        "failed",
        { kind: "failed", error: "boom" },
        { state: "unhandled", appNote: "boom" },
      ],
    ])(
      "takes an end that is recorded late for what it says: %s",
      async (_, result, expected) => {
        const s = await setUpLostEnd();
        await later(s);
        expect((await s.rows())[0]?.appNote).toBe(LOST_NOTE);
        await recordEnd(s, s.ends[0], { result });
        const [row] = await s.rows();
        expect({ state: row?.state, appNote: row?.appNote }).toEqual(expected);
        // And once only.
        await recordEnd(s, s.ends[0], { result: { kind: "canceled" } });
        expect(await s.rows()).toEqual([row]);
        await hasEnded(s);
      },
    );

    test("goes by the call after the app's retry, not by one before it", async () => {
      const s = await setUpLostEnd();
      await later(s);
      await retry(s);
      // The retry's own call is still to come.
      await recordEnd(s, s.ends[0], { result: { kind: "failed", error: "x" } });
      expect((await s.rows())[0]?.state).toBe("fetched");
      await recordEnd(s, s.ends[0]);
      expect((await s.rows())[0]?.state).toBe("fetched");

      script.onInbound = () => ({ handled: false, note: "for a person" });
      await s.drain();
      const [row] = await s.rows();
      expect(row).toMatchObject({
        state: "unhandled",
        appNote: "for a person",
      });
      await recordEnd(s, s.ends[0]);
      expect(await s.rows()).toEqual([row]);
      expect(receivedInbound).toHaveLength(2);
    });

    test("of an earlier version, which kept no note of the call, is given a day", async () => {
      const s = await setUpLostEnd();
      await forgetRun(s);
      await later(s, 23 * HOUR);
      expect((await s.rows())[0]?.state).toBe("fetched");
      await later(s, 2 * HOUR);
      expect(await listed(s)).toMatchObject([{ appNote: LOST_NOTE }]);
      expect(receivedInbound).toHaveLength(1);
      // It was only waiting, as after a retry of an old mail before the upgrade.
      await recordEnd(s, s.ends[0]);
      expect((await s.rows())[0]?.state).toBe("handled");
    });

    test("of an earlier version, whose call ends in time, goes by it", async () => {
      const s = await setUpLostEnd();
      await forgetRun(s);
      await recordEnd(s, s.ends[0]);
      expect((await s.rows())[0]?.state).toBe("handled");
    });

    test("waits for no call when there is no onInbound", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const s = await setup();
      await s.notify(note());
      const before = await s.rows();
      expect(before[0]).toMatchObject({
        state: "unhandled",
        appNote: "no onInbound handler configured",
      });
      await hasEnded(s);
      await later(s, 25 * HOUR);
      expect(await s.rows()).toEqual(before);

      // Nor after a retry, when the option was taken out since.
      const lost = await setUpLostEnd();
      await inComponent(lost, async (ctx) => {
        const [config] = await ctx.db.query("config").collect();
        await ctx.db.patch(config?._id as string, {
          onInboundHandle: undefined,
        });
      });
      await later(lost);
      expect(await listed(lost)).toMatchObject([{ appNote: LOST_NOTE }]);
      await retry(lost);
      await lost.drain();
      expect(await listed(lost)).toMatchObject([
        { appNote: "no onInbound handler configured" },
      ]);
      await hasEnded(lost);
    });

    test("is kept by `cleanup`, and stays purged once it is", async () => {
      const s = await setUpLostEnd();
      const clean = async () =>
        await s.t.mutation(s.email.cleanup.run, {
          olderThanMs: 0,
          purge: true,
        });
      vi.setSystemTime(Date.now() + HOUR);
      await clean();
      await later(s);
      await clean();
      const [message] = await s.messages();
      expect(await s.text(message?.textStorageId)).toBe("hi");
      expect(await listed(s)).toHaveLength(1);

      await retry(s);
      await s.drain();
      vi.setSystemTime(Date.now() + HOUR);
      await look(s);
      await vi.advanceTimersByTimeAsync(MINUTE);
      const [row] = await s.rows();
      await s.t.mutation(s.email.purge.inbound, { id: row?._id as string });
      const purged = await s.rows();
      expect(purged).toMatchObject([{ state: "handled", appNote: "purged" }]);
      await s.drain();
      await recordEnd(s, s.ends[1]);
      expect(await s.rows()).toEqual(purged);
      expect(await s.messages()).toEqual([]);
      await hasEnded(s);
    });
  });

  /** Runs die, are lost or end late, as they come, and the app does its part. */
  test.each([1, 2, 3, 4])(
    "every mail is handled, unhandled or failed in the end, and each failure told once (%i)",
    async (seed) => {
      let state = seed;
      /** From 0 to below 1, and the same for one seed. */
      const random = () => {
        state = (state * 48271) % 2147483647;
        return state / 2147483647;
      };
      const isOneIn = (n: number) => random() < 1 / n;
      const oneOf = <T>(list: T[]) =>
        list[Math.floor(random() * list.length)] as T;

      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const s = await setup({ onInbound: true, onInboundFailed: true });
      const MAILS = 9;
      let isCalm = false;
      s.setFetch(async (_creds, n) => {
        s.fetches.push(n);
        if (!isCalm && isOneIn(2)) {
          await new Promise((end) => setTimeout(end, random() * 9 * MINUTE));
        }
        // One that never comes, and others that don't at the moment.
        if (n.providerId === "in1" || (!isCalm && isOneIn(3))) {
          throw new Error("provider said no");
        }
        return mail({
          messageId: `<${n.providerId}@example.com>`,
          subject: n.providerId,
        });
      });
      /** Runs that somebody may still record, or that go on, when all is over. */
      const old: Doc<"inbound">[] = [];
      mutations.around = async (name, run) => {
        if (isCalm || !/^inbound:(commit|fail|fetchFailed)$/.test(name)) {
          return await run();
        }
        old.push(...(await s.rows()).filter((r) => r.state === "received"));
        const how = oneOf(["ends", "ends", "is lost", "dies", "dies late"]);
        if (how === "is lost") return true;
        if (how === "dies") throw new Error("connection lost");
        const result = await run();
        if (how === "dies late") throw new Error("connection lost");
        return result;
      };

      /** What the app's handler said to each call, by message. */
      const answers = new Map<string, string[]>();
      script.onInbound = ((m: InboundForApp) => {
        const answer = isCalm
          ? "handled"
          : oneOf(["handled", "handled", "not handled", "throws"]);
        answers.set(m.messageId, [...(answers.get(m.messageId) ?? []), answer]);
        if (answer === "throws") throw new Error(answer);
        return { handled: answer === "handled", note: answer };
      }) as typeof script.onInbound;
      const lostEnds: HandlerEnd[] = [];
      mutations.atHandlerEnd = (end, record) => {
        if (isCalm || !isOneIn(2)) return record();
        lostEnds.push(end);
        return null;
      };

      let nextLook = Date.now() + HOUR;
      const pass = async (ms: number) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          const isLook = nextLook <= end;
          const until = isLook ? nextLook : end;
          await vi.advanceTimersByTimeAsync(Math.max(0, until - Date.now()));
          if (isLook) {
            await look(s);
            nextLook += HOUR;
          }
        }
      };
      /** How often each has ended `failed`, and was retried or purged since. */
      const ended = new Map<string, number>();
      const count = (id: string) => ended.set(id, (ended.get(id) ?? 0) + 1);
      const purged = new Set<string>();
      /** How often the app had its handler called again for each row. */
      const handedOver = new Map<string, number>();
      let replays = 0;
      const steps: (() => Promise<unknown>)[] = [
        async () => {
          const failed = (await s.rows()).filter((r) => r.state === "failed");
          if (failed.length === 0) return;
          const { _id } = oneOf(failed);
          count(_id);
          await s.t.action(s.email.inbound.retry, { id: _id });
        },
        async () => {
          const rows = (await s.rows()).filter((r) => r.state === "unhandled");
          if (rows.length === 0) return;
          const { _id } = oneOf(rows);
          handedOver.set(_id, (handedOver.get(_id) ?? 0) + 1);
          await s.t.action(s.email.inbound.retry, { id: _id });
        },
        async () => {
          if (lostEnds.length === 0) return;
          const end = oneOf(lostEnds);
          const { atHandlerEnd } = mutations;
          mutations.atHandlerEnd = undefined;
          await inComponent(s, async (ctx) => {
            await ctx.runMutation(internal.inbound.handlerDone, end);
          });
          mutations.atHandlerEnd = atHandlerEnd;
        },
        async () => {
          if (old.length === 0) return;
          await recordLate(
            s,
            oneOf(old),
            oneOf([
              { kind: "failed", error: "timed out" },
              { kind: "failed", error: "boom" },
              { kind: "canceled" },
              { kind: "success", returnValue: null },
            ]),
          );
        },
        async () => {
          if (old.length === 0) return;
          const { _id, tries, run } = oneOf(old);
          replays += 1;
          await inComponent(s, (ctx) =>
            ctx.scheduler.runAfter(0, internal.inbound.process, {
              inboundId: _id,
              tries,
              rerun: run?.rerun,
            }),
          );
        },
        async () =>
          await s.t.mutation(s.email.cleanup.run, {
            olderThanMs: 0,
            purge: isOneIn(2),
          }),
        async () => {
          // As an earlier version left it, whether or not its run is still due.
          const [row] = (await s.rows()).filter((r) => r.run);
          if (!row) return;
          await inComponent(s, (ctx) =>
            ctx.db.patch(row._id, { run: undefined }),
          );
        },
        async () => {
          if (!isOneIn(6)) return;
          const row = oneOf(await s.rows());
          if (!row || row.state === "handled") return;
          if (row.state === "failed") count(row._id);
          purged.add(row.providerId as string);
          await s.t.mutation(s.email.purge.inbound, { id: row._id });
        },
      ];

      const ids = Array.from({ length: MAILS }, (_, i) => `in${i + 1}`);
      await s.ingest("resend", ...ids.map((id) => note(id)));
      for (let i = 0; i < 40; i++) {
        await pass(random() * 45 * MINUTE);
        await oneOf(steps)();
      }
      isCalm = true;
      await pass(32 * HOUR);
      await s.drain();

      const rows = await s.rows();
      expect(
        rows.filter((r) => r.state === "received" || r.state === "fetched"),
      ).toEqual([]);
      await hasEnded(s);
      const calls = receivedInbound as InboundForApp[];
      const arrived = calls.map((m) => m.subject);
      // Each mail is stored once, and handed over again only by the app.
      const stored = new Set(calls.map((m) => m.messageId));
      expect(new Set(arrived).size).toBe(stored.size);
      for (const r of rows) {
        const said = answers.get(r.messageId ?? "");
        if (!said) continue;
        expect(said.length).toBeLessThanOrEqual(
          1 + (handedOver.get(r._id) ?? 0),
        );
        if (r.state === "handled") expect(said).toContain("handled");
        // It is known why, or else that nobody knows.
        else if (!r.appNote?.startsWith("how the onInbound call ended")) {
          expect(said).toContain(r.appNote);
          expect(r.appNote).not.toBe("handled");
        }
      }
      for (const id of ids) {
        // Once it was taken in, `cleanup` may have removed its row.
        const isFailed = rows.some(
          (r) => r.providerId === id && r.state === "failed",
        );
        if (!purged.has(id)) {
          expect(arrived.includes(id)).toBe(!isFailed);
        }
      }
      const told = new Map<string, number>();
      for (const { id } of failures()) told.set(id, (told.get(id) ?? 0) + 1);
      for (const r of rows) if (r.state === "failed") count(r._id);
      expect(told).toEqual(ended);
      const perTry = failures().map((f) => `${f.id} ${f.tries}`);
      expect(new Set(perTry).size).toBe(perTry.length);
      // Four tries of a fetch, and two runs after ones that were lost.
      expect(s.fetches.length).toBeLessThanOrEqual(
        6 * (MAILS + failures().length) + replays,
      );
    },
  );
});
