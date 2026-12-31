/// <reference types="vite/client" />
import { createFunctionHandle, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import appSchema from "../../test/app/schema.js";
import {
  type CredentialsCall,
  resetScript,
  script,
} from "../../test/app/script.js";
import { createFakeAdapter } from "../adapters/fake.js";
import {
  resetAdaptersForTesting,
  setAdapterForTesting,
} from "../adapters/registry.js";
import type { RuntimeConfig, SendResult } from "../shared/types.js";
import { verifyUnsubToken } from "../shared/unsubToken.js";
import { register } from "../test.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import { MAX_DERIVE_HTML_BYTES, RECORD_FAILED, STUCK } from "./deliver.js";

const appModules = import.meta.glob("../../test/app/**/*.*s");

const RESEND = {
  provider: "resend",
  apiKey: "re_secret_key",
  webhookSecret: "whsec",
};
const SECRET = "unsub-secret-for-tests";

const respondOk = (call: CredentialsCall) =>
  call.purpose === "unsubscribe" ? { unsubscribeSecret: SECRET } : RESEND;

async function setup(sendResults: SendResult[] = []) {
  vi.useFakeTimers();
  resetScript();
  script.respond = respondOk;
  const fake = createFakeAdapter({ sendResults });
  setAdapterForTesting("resend", fake);
  const t = convexTest(appSchema, appModules);
  const email = register(t);
  const handle = await t.run(
    async () =>
      await createFunctionHandle(
        makeFunctionReference<"action">("credentials:get"),
      ),
  );
  const config: RuntimeConfig = {
    providers: ["resend"],
    sendVia: "resend",
    credentialsHandle: handle,
    testMode: false,
    testAllowlist: [],
    adapterOptions: {},
    keepRawMime: false,
    unsubscribe: { url: "https://app.example/email/unsubscribe" },
  };
  type Message = Record<string, unknown>;
  const send = async (message: Message = {}, cfg: RuntimeConfig = config) =>
    await t.run(async (ctx) => {
      const r = await ctx.runMutation(email.send.enqueue, {
        config: cfg,
        message: {
          from: "Example <support@example.com>",
          to: "a@x.io",
          subject: "s",
          text: "t",
          ...message,
        },
      } as never);
      return {
        messageId: r.messageId as unknown as Id<"messages">,
        status: r.status,
      };
    });
  const get = async (id: Id<"messages">) => {
    const m = await (
      t as unknown as {
        runInComponent: (
          path: string,
          fn: (ctx: {
            db: {
              get: (id: Id<"messages">) => Promise<Doc<"messages"> | null>;
            };
          }) => Promise<Doc<"messages"> | null>,
        ) => Promise<Doc<"messages"> | null>;
      }
    ).runInComponent("email", (ctx) => ctx.db.get(id));
    if (!m) throw new Error("no such message");
    return m;
  };
  const drain = () => t.finishAllScheduledFunctions(vi.runAllTimers);
  const inComponent = async <R>(
    fn: (ctx: {
      db: {
        query: (table: "config") => {
          first: () => Promise<{ _id: never } | null>;
        };
        delete: (id: never) => Promise<void>;
      };
    }) => Promise<R>,
  ): Promise<R> =>
    await (
      t as unknown as {
        runInComponent: (path: string, f: typeof fn) => Promise<R>;
      }
    ).runInComponent("email", fn);
  return { t, email, fake, config, send, get, drain, inComponent };
}

type PatchDb = {
  query: (table: "config") => {
    first: () => Promise<{ _id: Id<"config"> } | null>;
  };
  patch: (id: Id<"config"> | Id<"messages">, v: object) => Promise<void>;
};
async function patchComponent(
  t: { run: unknown },
  fn: (db: PatchDb) => Promise<void>,
): Promise<void> {
  await (
    t as unknown as {
      runInComponent: (
        path: string,
        f: (ctx: { db: PatchDb }) => Promise<void>,
      ) => Promise<void>;
    }
  ).runInComponent("email", (ctx) => fn(ctx.db));
}

afterEach(() => {
  vi.useRealTimers();
  resetAdaptersForTesting();
  resetScript();
});

describe("deliver.run", () => {
  test("sends through the adapter and records the provider id", async () => {
    const { fake, send, get, drain } = await setup([
      { ok: true, providerId: "p1" },
    ]);
    const r = await send();
    expect(r.status).toBe("queued");
    await drain();
    const m = await get(r.messageId);
    expect(m.status).toBe("sent");
    expect(m.providerId).toBe("p1");
    expect(fake.sent).toHaveLength(1);
    const payload = fake.sent[0];
    expect(payload?.headers).toContainEqual({
      name: "Message-ID",
      value: m.rfcMessageId,
    });
    expect(payload?.text).toBe("t");
    expect(payload?.to).toEqual(["a@x.io"]);
    expect(payload?.tags.cx_message).toBe(r.messageId);
    expect(script.calls).toEqual([
      { provider: "resend", tenant: null, purpose: "send" },
    ]);
  });

  test("adds In-Reply-To and References from the stored fields", async () => {
    const { fake, send, drain } = await setup();
    await send({ inReplyTo: "<parent@x.io>" });
    await drain();
    const headers = fake.sent[0]?.headers ?? [];
    expect(headers).toContainEqual({
      name: "In-Reply-To",
      value: "<parent@x.io>",
    });
    expect(headers).toContainEqual({
      name: "References",
      value: "<parent@x.io>",
    });
  });

  test("provider-chosen Message-ID replaces ours", async () => {
    const { send, get, drain } = await setup([
      { ok: true, providerId: "p1", rfcMessageId: "<p1@email.amazonses.com>" },
    ]);
    const r = await send();
    await drain();
    const m = await get(r.messageId);
    expect(m.status).toBe("sent");
    expect(m.rfcMessageId).toBe("<p1@email.amazonses.com>");
  });

  test("retryable failure retries then succeeds", async () => {
    const { fake, send, get, drain } = await setup([
      { ok: false, retryable: true, error: "429 slow down" },
      { ok: true, providerId: "p2" },
    ]);
    const r = await send();
    await drain();
    const m = await get(r.messageId);
    expect(m.status).toBe("sent");
    expect(m.providerId).toBe("p2");
    expect(fake.sent).toHaveLength(2);
  });

  test("retryable failure on the last attempt records failed", async () => {
    const { fake, send, get, drain } = await setup(
      Array.from({ length: 8 }, () => ({
        ok: false as const,
        retryable: true,
        error: "503 down",
      })),
    );
    const at: number[] = [];
    const inner = fake.send;
    fake.send = async (creds, msg) => {
      at.push(Date.now());
      return await inner(creds, msg);
    };
    const r = await send();
    await drain();
    const m = await get(r.messageId);
    expect(m.status).toBe("failed");
    expect(m.error).toContain("503 down");
    // Eight attempts, backing off from 5 s: an outage of minutes, not seconds.
    expect(fake.sent).toHaveLength(8);
    expect((at.at(-1) ?? 0) - (at[0] ?? 0)).toBeGreaterThan(5 * 60_000);
  });

  test("a seventh transient failure is still followed by an attempt", async () => {
    const { fake, send, get, drain } = await setup([
      ...Array.from({ length: 7 }, () => ({
        ok: false as const,
        retryable: true,
        error: "503 down",
      })),
      { ok: true, providerId: "p8" },
    ]);
    const r = await send();
    await drain();
    expect((await get(r.messageId)).status).toBe("sent");
    expect(fake.sent).toHaveLength(8);
  });

  test("permanent failure fails once", async () => {
    const { fake, send, get, drain } = await setup([
      { ok: false, retryable: false, error: "invalid from" },
    ]);
    const r = await send();
    await drain();
    const m = await get(r.messageId);
    expect(m.status).toBe("failed");
    expect(m.error).toBe("invalid from");
    expect(fake.sent).toHaveLength(1);
  });

  test("credentials failure is recorded without secrets", async () => {
    const { fake, send, get, drain } = await setup();
    script.respond = () => {
      throw new Error("boom sk_live_123");
    };
    const r = await send();
    await drain();
    const m = await get(r.messageId);
    expect(m.status).toBe("failed");
    expect(m.error).toBe("credentials callback failed");
    expect(JSON.stringify(m)).not.toContain("sk_live_123");
    expect(fake.sent).toHaveLength(0);
    // Retryable: the callback was tried on every attempt.
    expect(script.calls).toHaveLength(8);
  });

  test("wrong provider credentials are refused without retrying", async () => {
    const { fake, send, get, drain } = await setup();
    script.respond = () => ({
      provider: "ses",
      region: "eu-west-2",
      accessKeyId: "AKIA",
      secretAccessKey: "secret",
      configurationSets: { transactional: "tx" },
      trustedTopicArns: [],
    });
    const r = await send();
    await drain();
    const m = await get(r.messageId);
    expect(m.status).toBe("failed");
    expect(m.error).toBe("credentials provider mismatch: expected resend");
    expect(script.calls).toHaveLength(1);
    expect(fake.sent).toHaveLength(0);
  });

  test("unsubscribe header carries a verifiable token", async () => {
    const { fake, send, drain } = await setup();
    await send({ category: "news", tenant: "acme" });
    await drain();
    const headers = fake.sent[0]?.headers ?? [];
    const lu = headers.find((h) => h.name === "List-Unsubscribe");
    expect(lu?.value).toMatch(
      /^<https:\/\/app\.example\/email\/unsubscribe\?t=[^>]+>$/,
    );
    expect(headers).toContainEqual({
      name: "List-Unsubscribe-Post",
      value: "List-Unsubscribe=One-Click",
    });
    const token = new URL(lu?.value.slice(1, -1) ?? "").searchParams.get("t");
    expect(await verifyUnsubToken(SECRET, token ?? "")).toEqual({
      tenant: "acme",
      address: "a@x.io",
      category: "news",
    });
    expect(script.calls.map((c) => c.purpose).sort()).toEqual([
      "send",
      "unsubscribe",
    ]);
    expect(script.calls[0]?.tenant).toBe("acme");
    // The unsubscribe secret belongs to no provider.
    expect(script.calls).toContainEqual({
      provider: null,
      tenant: "acme",
      purpose: "unsubscribe",
    });
  });

  test("unsubscribe header adds the mailto when configured", async () => {
    const { fake, config, send, drain } = await setup();
    await send(
      { category: "news" },
      {
        ...config,
        unsubscribe: { url: "https://app.example/u", mailto: "u@app.example" },
      },
    );
    await drain();
    const lu = fake.sent[0]?.headers.find((h) => h.name === "List-Unsubscribe");
    expect(lu?.value).toMatch(
      /^<https:\/\/app\.example\/u\?t=[^>]+>, <mailto:u@app\.example>$/,
    );
  });

  test("the unsubscribe settings are those of send time", async () => {
    const { t, fake, config, send, drain } = await setup();
    await send(
      { category: "news" },
      {
        ...config,
        unsubscribe: { url: "https://old.example/u", mailto: "u@old.example" },
      },
    );
    // Another Email instance (or a redeploy) rewrites the config singleton.
    await patchComponent(t, async (db) => {
      const c = await db.query("config").first();
      if (c) {
        await db.patch(c._id, {
          unsubscribe: { url: "https://new.example/u" },
        });
      }
    });
    await drain();
    const lu = fake.sent[0]?.headers.find((h) => h.name === "List-Unsubscribe");
    expect(lu?.value).toMatch(
      /^<https:\/\/old\.example\/u\?t=[^>]+>, <mailto:u@old\.example>$/,
    );
  });

  // An earlier version could queue such a message again.
  test.each([
    ["wholly", { bodiesPurgedAt: 1, textStorageId: undefined }],
    ["partly", { bodiesPurging: true }],
  ])(
    "a queued message that was %s cleaned fails, and is never sent",
    async (_, cleaned) => {
      const { t, fake, send, get, drain } = await setup();
      const r = await send();
      await patchComponent(t, (db) => db.patch(r.messageId, cleaned));
      await drain();
      expect(await get(r.messageId)).toMatchObject({
        status: "failed",
        error: "the message's body was removed by cleanup",
      });
      expect(fake.sent).toEqual([]);
    },
  );

  test("a List-Unsubscribe message with no stored settings fails permanently", async () => {
    const { t, fake, send, get, drain } = await setup();
    const r = await send({ category: "news" });
    await patchComponent(t, async (db) => {
      await db.patch(r.messageId, { unsubscribe: undefined });
    });
    await drain();
    const m = await get(r.messageId);
    expect(m.status).toBe("failed");
    expect(m.error).toBe(
      "unsubscribe settings missing for a message that needs List-Unsubscribe",
    );
    expect(fake.sent).toHaveLength(0);
  });

  test("a message without a category gets no unsubscribe headers", async () => {
    const { fake, send, drain } = await setup();
    await send();
    await drain();
    const names = (fake.sent[0]?.headers ?? []).map((h) => h.name);
    expect(names).not.toContain("List-Unsubscribe");
    expect(script.calls.map((c) => c.purpose)).toEqual(["send"]);
  });

  test("test and suppressed messages are never delivered", async () => {
    const { fake, config, send, drain } = await setup();
    const r = await send({}, { ...config, testMode: true });
    expect(r.status).toBe("test");
    await drain();
    expect(fake.sent).toHaveLength(0);
    expect(script.calls).toHaveLength(0);
  });

  test("attachments are loaded from storage into the payload", async () => {
    const { t, email, fake, send, drain } = await setup();
    const bytes = new TextEncoder().encode("hello").buffer;
    const attachment = await t.run(
      async (ctx) =>
        await ctx.runMutation(email.attachments.store, {
          bytes,
          filename: "a.txt",
          contentType: "text/plain",
        }),
    );
    await send({ attachments: [attachment], html: "<p>h</p>" });
    await drain();
    const sent = fake.sent[0];
    expect(sent?.html).toBe("<p>h</p>");
    expect(sent?.attachments).toHaveLength(1);
    expect(sent?.attachments[0]).toMatchObject({
      filename: "a.txt",
      contentType: "text/plain",
      disposition: "attachment",
    });
    expect(new TextDecoder().decode(sent?.attachments[0]?.content)).toBe(
      "hello",
    );
  });

  test("bulk uses the bulk pool", async () => {
    const { t, send, drain } = await setup();
    await send({ stream: "bulk" });
    const inPool = async (pool: string) =>
      await (
        t as unknown as {
          runInComponent: (
            path: string,
            fn: (ctx: {
              db: {
                query: (table: string) => { collect: () => Promise<unknown[]> };
              };
            }) => Promise<unknown[]>,
          ) => Promise<unknown[]>;
        }
      ).runInComponent(`email/${pool}`, (ctx) =>
        ctx.db.query("work").collect(),
      );
    expect((await inPool("bulk")).length).toBe(1);
    expect((await inPool("transactional")).length).toBe(0);
    await drain();
  });
});

describe("hardening", () => {
  test("adapter exception text is redacted, stored and thrown", async () => {
    const { fake, send, get, drain } = await setup();
    setAdapterForTesting("resend", {
      ...fake,
      send: async () => {
        throw new Error("401 for key re_secret_key");
      },
    });
    const r = await send();
    await drain();
    const m = await get(r.messageId);
    expect(m.status).toBe("failed");
    expect(m.error).toContain("[redacted]");
    expect(m.error).not.toContain("re_secret_key");
  });

  test("adapter failure result text is redacted", async () => {
    const { send, get, drain } = await setup([
      { ok: false, retryable: false, error: "bad key re_secret_key" },
    ]);
    const r = await send();
    await drain();
    const m = await get(r.messageId);
    expect(m.error).toBe("bad key [redacted]");
  });

  test("a failing record after a successful send does not resend", async () => {
    const { fake, send, get, drain } = await setup();
    let reads = 0;
    let providerCalls = 0;
    // The first read of providerId is invalid, so the first `record` call
    // fails argument validation; later reads are fine.
    const flaky = {
      ok: true as const,
      get providerId(): string {
        reads += 1;
        return (reads === 1 ? 42 : "p-once") as unknown as string;
      },
    };
    setAdapterForTesting("resend", {
      ...fake,
      send: async () => {
        providerCalls += 1;
        return flaky;
      },
    });
    const r = await send();
    await drain();
    const m = await get(r.messageId);
    expect(m.status).toBe("sent");
    expect(m.providerId).toBe("p-once");
    expect(providerCalls).toBe(1);
  });

  test("finish never overwrites a message that has a providerId", async () => {
    const { t, email, send, get, drain } = await setup();
    const r = await send();
    await drain();
    expect((await get(r.messageId)).status).toBe("sent");
    // Simulate the late terminal callback of a job that reported failure.
    await t.run(async (ctx) => {
      await ctx.runMutation(
        (email as unknown as { deliver: { finish: never } }).deliver.finish,
        {
          workId: "w",
          context: { messageId: r.messageId },
          result: { kind: "failed", error: "late" },
        } as never,
      );
    });
    expect((await get(r.messageId)).status).toBe("sent");
  });

  test("a late successful record upgrades a failed message that has no provider id", async () => {
    const { t, email, send, get, drain } = await setup([
      { ok: false, retryable: false, error: "x" },
    ]);
    const r = await send();
    await drain();
    expect((await get(r.messageId)).status).toBe("failed");
    await patchComponent(t, (db) =>
      db.patch(r.messageId, { deliveryAmbiguous: true }),
    );
    await t.run(async (ctx) => {
      await ctx.runMutation(
        (email as unknown as { deliver: { record: never } }).deliver.record,
        {
          messageId: r.messageId,
          result: { ok: true, providerId: "p-late" },
        } as never,
      );
    });
    const m = await get(r.messageId);
    expect(m.status).toBe("sent");
    expect(m.providerId).toBe("p-late");
    expect(m.error).toBeUndefined();
    expect(m.deliveryAmbiguous).toBeUndefined();
  });

  test("a late record never touches a failed message that has a provider id", async () => {
    const { t, email, send, get, drain } = await setup();
    const r = await send();
    await drain();
    const sent = await get(r.messageId);
    expect(sent.status).toBe("sent");
    await patchComponent(t, (db) =>
      db.patch(r.messageId, { status: "failed" }),
    );
    await t.run(async (ctx) => {
      await ctx.runMutation(
        (email as unknown as { deliver: { record: never } }).deliver.record,
        {
          messageId: r.messageId,
          result: { ok: true, providerId: "p2" },
        } as never,
      );
    });
    const m = await get(r.messageId);
    expect(m.status).toBe("failed");
    expect(m.providerId).toBe(sent.providerId);
  });

  test("finish records a success the run could not record", async () => {
    const { t, email, send, get } = await setup();
    const r = await send();
    await patchComponent(t, (db) =>
      db.patch(r.messageId, { status: "sending" }),
    );
    await t.run(async (ctx) => {
      await ctx.runMutation(
        (email as unknown as { deliver: { finish: never } }).deliver.finish,
        {
          workId: "w",
          context: { messageId: r.messageId },
          result: { kind: "success", returnValue: { providerId: "p-late" } },
        } as never,
      );
    });
    const m = await get(r.messageId);
    expect(m.status).toBe("sent");
    expect(m.providerId).toBe("p-late");
  });

  test("finish with a null result leaves a requeued message queued", async () => {
    const { t, email, send, get, drain } = await setup([
      { ok: false, retryable: false, error: "x" },
      { ok: true, providerId: "p2" },
    ]);
    const r = await send();
    await drain();
    expect((await get(r.messageId)).status).toBe("failed");
    await t.mutation(email.send.retry, { messageId: r.messageId as never });
    expect((await get(r.messageId)).status).toBe("queued");
    await t.run(async (ctx) => {
      await ctx.runMutation(
        (email as unknown as { deliver: { finish: never } }).deliver.finish,
        {
          workId: "w",
          context: { messageId: r.messageId },
          result: { kind: "success", returnValue: null },
        } as never,
      );
    });
    expect((await get(r.messageId)).status).toBe("queued");
    await drain();
    expect(await get(r.messageId)).toMatchObject({
      status: "sent",
      providerId: "p2",
    });
  });

  test("a run that ends with no recordable result leaves the message failed and ambiguous, never sending", async () => {
    // A number, so every `record` call fails argument validation.
    const { t, email, fake, send, get, drain } = await setup([
      { ok: true, providerId: 42 as unknown as string },
    ]);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const r = await send();
      await drain();
      const m = await get(r.messageId);
      expect(m.status).toBe("failed");
      expect(m.deliveryAmbiguous).toBe(true);
      expect(m.error).toBe(RECORD_FAILED);
      expect(fake.sent).toHaveLength(1);
      const args = logged.mock.calls.flat();
      expect(JSON.stringify(args)).toContain(r.messageId);
      expect(JSON.stringify(args)).not.toContain("re_secret_key");
      await expect(
        t.mutation(email.send.retry, { messageId: r.messageId as never }),
      ).rejects.toThrow(/may already have been delivered/);
    } finally {
      logged.mockRestore();
    }
  });

  test("missing delivery config is recorded as failed", async () => {
    const { send, get, drain, inComponent } = await setup();
    const r = await send();
    await inComponent(async (ctx) => {
      const c = await ctx.db.query("config").first();
      if (c) await ctx.db.delete(c._id);
    });
    await drain();
    const m = await get(r.messageId);
    expect(m.status).toBe("failed");
    expect(m.error).toBe("delivery config missing");
  });

  test("unsubscribe credentials without a secret fail permanently", async () => {
    const { fake, send, get, drain } = await setup();
    script.respond = (call) =>
      call.purpose === "unsubscribe" ? { nope: true } : RESEND;
    const r = await send({ category: "news" });
    await drain();
    const m = await get(r.messageId);
    expect(m.status).toBe("failed");
    expect(m.error).toBe("unsubscribe credentials missing unsubscribeSecret");
    expect(fake.sent).toHaveLength(0);
    expect(
      script.calls.filter((c) => c.purpose === "unsubscribe"),
    ).toHaveLength(1);
  });
});

describe("error text", () => {
  test("a permanent failure stores one line with no signed url, still capped", async () => {
    const { send, get, drain } = await setup([
      {
        ok: false,
        retryable: false,
        error: `${"z".repeat(3000)} GET https://cdn.example/a?X-Amz-Signature=s3cr3t\n    at handler (src/x.ts:1:1)`,
      },
    ]);
    const r = await send();
    await drain();
    const e = (await get(r.messageId)).error ?? "";
    expect(e).not.toContain("\n");
    expect(e).not.toContain("s3cr3t");
    expect(e.length).toBeLessThanOrEqual(1000);
  });

  test("a permanent failure's signed url becomes [url]", async () => {
    const { send, get, drain } = await setup([
      {
        ok: false,
        retryable: false,
        error: "GET https://cdn.example/a?X-Amz-Signature=s3cr3t\n    at x",
      },
    ]);
    const r = await send();
    await drain();
    expect((await get(r.messageId)).error).toBe("GET [url]");
  });

  test("a thrown error's stack frames are not stored", async () => {
    const { fake, send, get, drain } = await setup();
    fake.send = async () => {
      throw new Error("boom\n    at handler (src/x.ts:1:1)");
    };
    const r = await send();
    await drain();
    expect((await get(r.messageId)).error).toBe("boom");
  });

  test("a long thrown error is stored cut to 1000 characters", async () => {
    const { fake, send, get, drain } = await setup();
    fake.send = async () => {
      throw new Error("x".repeat(5000));
    };
    const r = await send();
    await drain();
    const m = await get(r.messageId);
    expect(m.status).toBe("failed");
    expect(m.error?.length).toBeLessThanOrEqual(1000);
    expect(m.error?.startsWith("x")).toBe(true);
  });

  test("a long permanent failure is stored cut to 1000 characters", async () => {
    const { send, get, drain } = await setup([
      { ok: false, retryable: false, error: "y".repeat(5000) },
    ]);
    const r = await send();
    await drain();
    expect((await get(r.messageId)).error?.length).toBeLessThanOrEqual(1000);
  });
});

describe("retrySend", () => {
  test("re-queues a failed message, clears the error and sends it", async () => {
    const { t, email, fake, send, get, drain } = await setup([
      { ok: false, retryable: false, error: "invalid from" },
      { ok: true, providerId: "p2" },
    ]);
    const r = await send({ stream: "bulk" });
    await drain();
    const failed = await get(r.messageId);
    expect(failed.status).toBe("failed");
    // An explicit provider rejection: nothing was delivered.
    expect(failed.deliveryAmbiguous).toBeUndefined();
    expect(
      await t.mutation(email.send.retry, { messageId: r.messageId as never }),
    ).toBe("queued");
    const queued = await get(r.messageId);
    expect(queued.status).toBe("queued");
    expect(queued.error).toBeUndefined();
    await drain();
    const m = await get(r.messageId);
    expect(m).toMatchObject({ status: "sent", providerId: "p2" });
    expect(fake.sent).toHaveLength(2);
    expect(fake.sent[1]?.stream).toBe("bulk");
  });

  test("retry drops a recipient suppressed since, and suppresses a message left with no To", async () => {
    const { t, email, fake, send, get, drain } = await setup([
      { ok: false, retryable: false, error: "invalid" },
    ]);
    const r = await send();
    await drain();
    expect((await get(r.messageId)).status).toBe("failed");
    await t.mutation(email.suppression.add, {
      address: "a@x.io",
      reason: "manual",
    });
    await t.mutation(email.send.retry, { messageId: r.messageId as never });
    await drain();
    const m = await get(r.messageId);
    expect(m.status).toBe("suppressed");
    expect(m.suppressedRecipients).toEqual(["a@x.io"]);
    expect(fake.sent).toHaveLength(1);
  });

  test("retry sends only to the recipients still subscribed to the category", async () => {
    const { t, email, fake, config, send, get, drain } = await setup([
      { ok: false, retryable: false, error: "invalid" },
    ]);
    // Two To recipients, so no unsubscribe header (that needs exactly one).
    const r = await send(
      { to: ["a@x.io", "b@x.io"], category: "news" },
      {
        ...config,
        unsubscribe: undefined,
      },
    );
    await drain();
    expect((await get(r.messageId)).status).toBe("failed");
    await t.mutation(email.unsubscribe.set, {
      address: "a@x.io",
      category: "news",
      unsubscribed: true,
    });
    const status = await t.mutation(email.send.retry, {
      messageId: r.messageId as never,
    });
    expect(status).toBe("queued");
    await drain();
    const m = await get(r.messageId);
    expect(m.status).toBe("sent");
    expect(m.to).toEqual(["b@x.io"]);
    expect(m.suppressedRecipients).toEqual(["a@x.io"]);
    expect(fake.sent).toHaveLength(2);
    expect(fake.sent[1]?.to).toEqual(["b@x.io"]);
  });

  test("refuses any status but failed", async () => {
    const { t, email, send, get, drain } = await setup();
    const r = await send();
    await expect(
      t.mutation(email.send.retry, { messageId: r.messageId as never }),
    ).rejects.toThrow(/only a failed message/);
    await drain();
    expect((await get(r.messageId)).status).toBe("sent");
    await expect(
      t.mutation(email.send.retry, { messageId: r.messageId as never }),
    ).rejects.toThrow(/only a failed message/);
  });

  test("refuses a failure the provider reported after accepting it", async () => {
    const { t, email, send, get, drain } = await setup();
    const r = await send();
    await drain();
    await (
      t as unknown as {
        runInComponent: (
          path: string,
          fn: (ctx: {
            db: { patch: (id: never, v: unknown) => Promise<void> };
          }) => Promise<void>,
        ) => Promise<void>;
      }
    ).runInComponent("email", (ctx) =>
      ctx.db.patch(r.messageId as never, { status: "failed" }),
    );
    await expect(
      t.mutation(email.send.retry, { messageId: r.messageId as never }),
    ).rejects.toThrow(/provider accepted/);
    expect((await get(r.messageId)).status).toBe("failed");
  });

  test("refuses a message whose body cleanup removed, whatever force says", async () => {
    const { t, email, fake, send, get, drain } = await setup([
      { ok: false, retryable: false, error: "invalid" },
    ]);
    const r = await send();
    await drain();
    vi.setSystemTime(Date.now() + 1000);
    await t.mutation(email.cleanup.run, { olderThanMs: 0 });
    // An earlier attempt with no answer doesn't hide the reason.
    await patchComponent(t, (db) =>
      db.patch(r.messageId, { deliveryAmbiguous: true }),
    );
    const before = await get(r.messageId);
    expect(before).toMatchObject({
      status: "failed",
      bodiesPurgedAt: expect.any(Number),
    });
    for (const force of [undefined, true]) {
      await expect(
        t.mutation(email.send.retry, {
          messageId: r.messageId as never,
          ...(force ? { force } : {}),
        }),
      ).rejects.toThrow("retrySend: the message's body was removed by cleanup");
    }
    await drain();
    expect(await get(r.messageId)).toEqual(before);
    expect(fake.sent).toHaveLength(1);
  });

  test("an attempt with no provider answer needs force", async () => {
    const timeout = {
      ok: false as const,
      retryable: true,
      ambiguous: true,
      error: "Resend request failed",
    };
    const { t, email, fake, send, get, drain } = await setup([
      timeout,
      ...Array.from({ length: 7 }, () => ({
        ok: false as const,
        retryable: true,
        error: "503 down",
      })),
      { ok: true, providerId: "p9" },
    ]);
    const r = await send();
    await drain();
    const failed = await get(r.messageId);
    expect(failed).toMatchObject({ status: "failed", deliveryAmbiguous: true });
    await expect(
      t.mutation(email.send.retry, { messageId: r.messageId as never }),
    ).rejects.toThrow(/may already have been delivered/);
    expect((await get(r.messageId)).status).toBe("failed");
    await t.mutation(email.send.retry, {
      messageId: r.messageId as never,
      force: true,
    });
    await drain();
    expect((await get(r.messageId)).status).toBe("sent");
    expect(fake.sent).toHaveLength(9);
  });

  test("a forced retry of an ambiguous message under test mode becomes test and stays ambiguous", async () => {
    const { t, email, fake, send, get, drain } = await setup([
      {
        ok: false,
        retryable: true,
        ambiguous: true,
        error: "Resend request failed",
      },
      ...Array.from({ length: 7 }, () => ({
        ok: false as const,
        retryable: true,
        error: "503 down",
      })),
    ]);
    const r = await send();
    await drain();
    const messageId = r.messageId as never;
    expect(await get(messageId)).toMatchObject({
      status: "failed",
      deliveryAmbiguous: true,
    });
    await patchComponent(t, async (db) => {
      const row = await db.query("config").first();
      if (!row) throw new Error("no config");
      await db.patch(row._id, { testMode: true, testAllowlist: [] });
    });
    expect(await t.mutation(email.send.retry, { messageId, force: true })).toBe(
      "test",
    );
    expect(await get(messageId)).toMatchObject({
      status: "test",
      deliveryAmbiguous: true,
    });
    await drain();
    expect(fake.sent).toHaveLength(8);
  });

  test("a forced retry clears deliveryAmbiguous, so a later definite failure retries without force", async () => {
    const { t, email, send, get, drain } = await setup([
      {
        ok: false,
        retryable: true,
        ambiguous: true,
        error: "timeout",
      },
      ...Array.from({ length: 7 }, () => ({
        ok: false as const,
        retryable: true,
        error: "503",
      })),
      { ok: false, retryable: false, error: "invalid" },
      { ok: true, providerId: "p3" },
    ]);
    const r = await send();
    await drain();
    expect(await get(r.messageId)).toMatchObject({
      status: "failed",
      deliveryAmbiguous: true,
    });
    const first = await t.mutation(email.send.retry, {
      messageId: r.messageId as never,
      force: true,
    });
    expect(first).toBe("queued");
    expect((await get(r.messageId)).deliveryAmbiguous).toBeUndefined();
    await drain();
    const failed = await get(r.messageId);
    expect(failed.status).toBe("failed");
    expect(failed.deliveryAmbiguous).toBeUndefined();
    const second = await t.mutation(email.send.retry, {
      messageId: r.messageId as never,
    });
    expect(second).toBe("queued");
    await drain();
    expect(await get(r.messageId)).toMatchObject({
      status: "sent",
      providerId: "p3",
    });
  });

  test("retry sends nothing when test mode is on and a recipient is not allowlisted", async () => {
    const { t, email, fake, send, get, drain } = await setup([
      { ok: false, retryable: false, error: "invalid" },
    ]);
    const r = await send();
    await drain();
    expect((await get(r.messageId)).status).toBe("failed");
    await patchComponent(t, async (db) => {
      const row = await db.query("config").first();
      if (!row) throw new Error("no config");
      await db.patch(row._id, { testMode: true, testAllowlist: [] });
    });
    const status = await t.mutation(email.send.retry, {
      messageId: r.messageId as never,
    });
    expect(status).toBe("test");
    expect((await get(r.messageId)).status).toBe("test");
    await drain();
    expect(fake.sent).toHaveLength(1);
  });

  test("retry queues when test mode is on and every recipient is allowlisted", async () => {
    const { t, email, fake, send, get, drain } = await setup([
      { ok: false, retryable: false, error: "invalid" },
    ]);
    const r = await send();
    await drain();
    await patchComponent(t, async (db) => {
      const row = await db.query("config").first();
      if (!row) throw new Error("no config");
      await db.patch(row._id, { testMode: true, testAllowlist: [" A@X.io "] });
    });
    const status = await t.mutation(email.send.retry, {
      messageId: r.messageId as never,
    });
    expect(status).toBe("queued");
    await drain();
    expect((await get(r.messageId)).status).toBe("sent");
    expect(fake.sent).toHaveLength(2);
  });

  test("retry with test mode on and the only To suppressed is suppressed, not test", async () => {
    const { t, email, send, get, drain } = await setup([
      { ok: false, retryable: false, error: "invalid" },
    ]);
    const r = await send();
    await drain();
    await t.mutation(email.suppression.add, {
      address: "a@x.io",
      reason: "manual",
    });
    await patchComponent(t, async (db) => {
      const row = await db.query("config").first();
      if (!row) throw new Error("no config");
      await db.patch(row._id, { testMode: true, testAllowlist: [] });
    });
    const status = await t.mutation(email.send.retry, {
      messageId: r.messageId as never,
    });
    expect(status).toBe("suppressed");
    expect((await get(r.messageId)).status).toBe("suppressed");
  });

  test("an adapter that throws leaves the delivery ambiguous", async () => {
    const { fake, send, get, drain } = await setup();
    fake.send = async () => {
      throw new Error("socket hang up");
    };
    const r = await send();
    await drain();
    expect(await get(r.messageId)).toMatchObject({
      status: "failed",
      deliveryAmbiguous: true,
    });
  });
});

describe("deliver.watch", () => {
  type Watch = { deliver: { watch: never; finish: never } };
  /** Watchdog runs still due, read from the component's scheduler. */
  const pendingWatches = async (t: unknown) =>
    (
      await (
        t as {
          runInComponent: (
            path: string,
            f: (ctx: {
              db: {
                system: {
                  query: (table: "_scheduled_functions") => {
                    collect: () => Promise<
                      { name: string; state: { kind: string } }[]
                    >;
                  };
                };
              };
            }) => Promise<{ name: string; state: { kind: string } }[]>,
          ) => Promise<{ name: string; state: { kind: string } }[]>;
        }
      ).runInComponent("email", (ctx) =>
        ctx.db.system.query("_scheduled_functions").collect(),
      )
    ).filter((f) => f.name.includes("watch") && f.state.kind === "pending")
      .length;
  const watch = async (
    t: { run: <R>(f: (ctx: never) => Promise<R>) => Promise<R> },
    email: unknown,
    args: { messageId: Id<"messages">; workId: string; confirm?: true },
  ) =>
    await t.run(
      async (ctx: { runMutation: (f: never, a: never) => unknown }) => {
        await ctx.runMutation((email as Watch).deliver.watch, args as never);
      },
    );

  test("send stores the delivery job's id, and a retry stores a new one", async () => {
    const { t, email, send, get, drain } = await setup([
      { ok: false, retryable: false, error: "x" },
      { ok: true, providerId: "p2" },
    ]);
    const r = await send();
    const first = (await get(r.messageId)).deliveryWorkId;
    expect(typeof first).toBe("string");
    await drain();
    await t.mutation(email.send.retry, { messageId: r.messageId as never });
    const second = (await get(r.messageId)).deliveryWorkId;
    expect(typeof second).toBe("string");
    expect(second).not.toBe(first);
  });

  test("leaves a settled message alone", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { send, get, drain } = await setup([{ ok: true, providerId: "p1" }]);
    const r = await send();
    await drain();
    const m = await get(r.messageId);
    expect(m).toMatchObject({ status: "sent", providerId: "p1" });
    expect(m.error).toBeUndefined();
    expect(logged).not.toHaveBeenCalled();
  });

  test("fails a message whose job finished without settling it, after a confirming look", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { t, email, send, get, drain } = await setup([
      { ok: true, providerId: "p1" },
    ]);
    const r = await send();
    await drain();
    const workId = (await get(r.messageId)).deliveryWorkId as string;
    // As if `finish` had thrown both times: the job is over, the row is not.
    await patchComponent(t, (db) =>
      db.patch(r.messageId, { status: "sending", providerId: undefined }),
    );
    await watch(t as never, email, { messageId: r.messageId, workId });
    expect((await get(r.messageId)).status).toBe("sending");
    await drain();
    expect(await get(r.messageId)).toMatchObject({
      status: "failed",
      deliveryAmbiguous: true,
      error: STUCK,
    });
    expect(logged).toHaveBeenCalledTimes(1);
  });

  test("reschedules while the job is still pending", async () => {
    const { t, email, send, get, drain } = await setup([
      { ok: true, providerId: "p1" },
    ]);
    const r = await send();
    const workId = (await get(r.messageId)).deliveryWorkId as string;
    const before = await pendingWatches(t);
    await watch(t as never, email, { messageId: r.messageId, workId });
    expect((await get(r.messageId)).status).toBe("queued");
    // One more watchdog is due: the look rescheduled itself.
    expect(await pendingWatches(t)).toBe(before + 1);
    await drain();
    expect(await get(r.messageId)).toMatchObject({
      status: "sent",
      providerId: "p1",
    });
    expect(await pendingWatches(t)).toBe(0);
  });

  test("stands down for a failed message, even one with no provider id", async () => {
    const { t, email, send, get, drain } = await setup([
      { ok: false, retryable: false, error: "x" },
    ]);
    const r = await send();
    await drain();
    const m = await get(r.messageId);
    expect(m).toMatchObject({ status: "failed", error: "x" });
    expect(m.providerId).toBeUndefined();
    await watch(t as never, email, {
      messageId: r.messageId,
      workId: m.deliveryWorkId as string,
      confirm: true,
    });
    expect(await get(r.messageId)).toMatchObject({
      status: "failed",
      error: "x",
    });
    expect((await get(r.messageId)).deliveryAmbiguous).toBeUndefined();
  });

  test("stands down for a message in flight that carries a provider id", async () => {
    const { t, email, send, get, drain } = await setup([
      { ok: true, providerId: "p1" },
    ]);
    const r = await send();
    await drain();
    const workId = (await get(r.messageId)).deliveryWorkId as string;
    await patchComponent(t, (db) =>
      db.patch(r.messageId, { status: "sending" }),
    );
    await watch(t as never, email, {
      messageId: r.messageId,
      workId,
      confirm: true,
    });
    expect(await get(r.messageId)).toMatchObject({
      status: "sending",
      providerId: "p1",
    });
  });

  test("a confirming look on a job that is not finished does not fail the message", async () => {
    const { t, email, send, get, drain } = await setup([
      { ok: true, providerId: "p1" },
    ]);
    const r = await send();
    const workId = (await get(r.messageId)).deliveryWorkId as string;
    await watch(t as never, email, {
      messageId: r.messageId,
      workId,
      confirm: true,
    });
    expect((await get(r.messageId)).status).toBe("queued");
    await drain();
    expect((await get(r.messageId)).status).toBe("sent");
  });

  test("an earlier job's watchdog never touches a retried message", async () => {
    const { t, email, send, get, drain } = await setup([
      { ok: false, retryable: false, error: "x" },
      { ok: true, providerId: "p2" },
    ]);
    const r = await send();
    const oldWorkId = (await get(r.messageId)).deliveryWorkId as string;
    await drain();
    expect((await get(r.messageId)).status).toBe("failed");
    await t.mutation(email.send.retry, { messageId: r.messageId as never });
    await watch(t as never, email, {
      messageId: r.messageId,
      workId: oldWorkId,
      confirm: true,
    });
    expect((await get(r.messageId)).status).toBe("queued");
    await drain();
    expect(await get(r.messageId)).toMatchObject({
      status: "sent",
      providerId: "p2",
    });
  });

  test("a late successful finish upgrades a message the watchdog failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { t, email, send, get, drain } = await setup([
      { ok: true, providerId: "p1" },
    ]);
    const r = await send();
    await drain();
    const workId = (await get(r.messageId)).deliveryWorkId as string;
    await patchComponent(t, (db) =>
      db.patch(r.messageId, { status: "sending", providerId: undefined }),
    );
    await watch(t as never, email, {
      messageId: r.messageId,
      workId,
      confirm: true,
    });
    expect((await get(r.messageId)).status).toBe("failed");
    await t.run(async (ctx) => {
      await ctx.runMutation((email as unknown as Watch).deliver.finish, {
        workId,
        context: { messageId: r.messageId },
        result: { kind: "success", returnValue: { providerId: "p-late" } },
      } as never);
    });
    const m = await get(r.messageId);
    expect(m).toMatchObject({ status: "sent", providerId: "p-late" });
    expect(m.error).toBeUndefined();
    expect(m.deliveryAmbiguous).toBeUndefined();
  });

  test("the message view does not show the delivery job's id", async () => {
    const { t, email, send } = await setup();
    const r = await send();
    const view = await t.query(email.queries.get, {
      messageId: r.messageId as never,
    });
    expect(view).not.toBeNull();
    expect(Object.keys(view as object)).not.toContain("deliveryWorkId");
  });
});

describe("derived text", () => {
  const HTML =
    '<p>Hello <b>Ada</b>,</p><p><a href="https://app.example/verify">Verify your email</a></p>';
  const DERIVED =
    "Hello Ada,\n\nVerify your email [https://app.example/verify]";

  const readStored = async (t: unknown, id: Id<"_storage"> | undefined) =>
    id === undefined
      ? undefined
      : await (
          t as {
            runInComponent: (
              path: string,
              f: (ctx: {
                storage: { get: (id: Id<"_storage">) => Promise<Blob | null> };
              }) => Promise<string | undefined>,
            ) => Promise<string | undefined>;
          }
        ).runInComponent(
          "email",
          async (ctx) => await (await ctx.storage.get(id))?.text(),
        );

  test("an HTML-only send goes out with text derived from the HTML, stored on the row", async () => {
    const { t, fake, send, get, drain } = await setup();
    const r = await send({ html: HTML, text: undefined });
    expect((await get(r.messageId)).textStorageId).toBeUndefined();
    await drain();
    expect(fake.sent[0]?.html).toBe(HTML);
    expect(fake.sent[0]?.text).toBe(DERIVED);
    const m = await get(r.messageId);
    expect(m.status).toBe("sent");
    expect(await readStored(t, m.textStorageId)).toBe(DERIVED);
  });

  test("the app's own text wins over the HTML", async () => {
    const { t, fake, send, get, drain } = await setup();
    const r = await send({ html: HTML, text: "the app's text" });
    await drain();
    expect(fake.sent[0]?.text).toBe("the app's text");
    const m = await get(r.messageId);
    expect(await readStored(t, m.textStorageId)).toBe("the app's text");
  });

  test("a retry sends the text the first attempt stored", async () => {
    const { t, fake, send, get, drain } = await setup([
      { ok: false, retryable: true, error: "429 slow down" },
      { ok: true, providerId: "p2" },
    ]);
    const r = await send({ html: HTML, text: undefined });
    await drain();
    expect(fake.sent.map((p) => p.text)).toEqual([DERIVED, DERIVED]);
    const m = await get(r.messageId);
    expect(m.status).toBe("sent");
    expect(await readStored(t, m.textStorageId)).toBe(DERIVED);
  });

  test("HTML with no text goes out alone", async () => {
    const { fake, send, get, drain } = await setup();
    const r = await send({
      html: '<img src="https://app.example/logo.png" alt="Logo">',
      text: undefined,
    });
    await drain();
    expect(fake.sent[0]?.text).toBeUndefined();
    expect((await get(r.messageId)).textStorageId).toBeUndefined();
  });

  test("HTML over the derive limit goes out alone", async () => {
    const { fake, send, get, drain } = await setup();
    const html = `<p>${"a".repeat(MAX_DERIVE_HTML_BYTES)}</p>`;
    const r = await send({ html, text: undefined });
    await drain();
    expect(fake.sent[0]?.html).toBe(html);
    expect(fake.sent[0]?.text).toBeUndefined();
    expect((await get(r.messageId)).textStorageId).toBeUndefined();
  });

  test("no text is derived when it would take the message over the provider's limit", async () => {
    const { fake, send, get, drain } = await setup();
    // 1000 bytes allowed: the HTML fits, HTML plus its text does not.
    const small = createFakeAdapter({
      capabilities: { maxMessageBytes: 1000 },
    });
    setAdapterForTesting("resend", small);
    const html = `<p>${"a".repeat(600)}</p>`;
    const r = await send({ html, text: undefined });
    await drain();
    expect(fake.sent).toHaveLength(0);
    expect(small.sent[0]?.text).toBeUndefined();
    expect((await get(r.messageId)).textStorageId).toBeUndefined();
  });

  test("a message in test mode is never derived", async () => {
    const { config, send, get, drain } = await setup();
    const r = await send(
      { html: HTML, text: undefined },
      { ...config, testMode: true },
    );
    await drain();
    expect((await get(r.messageId)).textStorageId).toBeUndefined();
  });
});

describe("derived text through the real adapters", () => {
  const HTML = "<h1>Welcome</h1><p>Thanks for signing up.</p>";
  const DERIVED = "Welcome\n\nThanks for signing up.";
  const SES = {
    provider: "ses",
    region: "eu-west-1",
    accessKeyId: "AKIATESTACCESSKEY1234",
    secretAccessKey: "test/secret+access/key/value0123456789abcdef",
    configurationSets: {},
    trustedTopicArns: [],
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("SES gets both an Html and a Text body for an HTML-only send", async () => {
    const { send, get, drain, config } = await setup();
    resetAdaptersForTesting();
    script.respond = (call) =>
      call.purpose === "unsubscribe" ? { unsubscribeSecret: SECRET } : SES;
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ MessageId: "0100abc-000000" }), {
          status: 200,
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const r = await send(
      { html: HTML, text: undefined },
      { ...config, providers: ["ses"], sendVia: "ses" },
    );
    await drain();
    expect((await get(r.messageId)).status).toBe("sent");
    const req = (fetchMock.mock.calls.at(-1) as unknown as [Request])[0];
    const body = JSON.parse(await req.clone().text());
    expect(body.Content.Simple.Body).toEqual({
      Html: { Data: HTML, Charset: "UTF-8" },
      Text: { Data: DERIVED, Charset: "UTF-8" },
    });
  });

  test("Resend gets both html and text for an HTML-only send", async () => {
    const { send, get, drain } = await setup();
    resetAdaptersForTesting();
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ id: "re_1" }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const r = await send({ html: HTML, text: undefined });
    await drain();
    expect((await get(r.messageId)).status).toBe("sent");
    const [, init] = fetchMock.mock.calls.at(-1) as unknown as [
      string,
      RequestInit,
    ];
    const body = JSON.parse(init.body as string);
    expect(body.html).toBe(HTML);
    expect(body.text).toBe(DERIVED);
  });
});
