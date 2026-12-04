/// <reference types="vite/client" />
import { createFunctionHandle, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import appSchema from "../../test/app/schema.js";
import {
  receivedUnsubscribe,
  resetScript,
  script,
} from "../../test/app/script.js";
import { createFakeAdapter } from "../adapters/fake.js";
import {
  resetAdaptersForTesting,
  setAdapterForTesting,
} from "../adapters/registry.js";
import type { RuntimeConfig } from "../shared/types.js";
import { signUnsubToken } from "../shared/unsubToken.js";
import { register } from "../test.js";
import type { Doc } from "./_generated/dataModel.js";

const appModules = import.meta.glob("../../test/app/**/*.*s");

const SECRET = "unsub_secret_value";

type Db = { query: (table: string) => { collect: () => Promise<unknown[]> } };

async function setup(opts: { onUnsubscribe?: boolean } = {}) {
  vi.useFakeTimers();
  resetScript();
  script.respond = () => ({ unsubscribeSecret: SECRET });
  setAdapterForTesting("resend", createFakeAdapter());

  const t = convexTest(appSchema, appModules);
  const email = register(t);
  const handle = await t.run(
    async () =>
      await createFunctionHandle(
        makeFunctionReference<"action">("credentials:get"),
      ),
  );
  const onUnsubscribeHandle = opts.onUnsubscribe
    ? await t.run(
        async () =>
          await createFunctionHandle(
            makeFunctionReference<"mutation">("recorder:unsubscribed"),
          ),
      )
    : undefined;
  const config: RuntimeConfig = {
    providers: ["resend"],
    sendVia: "resend",
    credentialsHandle: handle,
    onUnsubscribeHandle,
    testMode: false,
    testAllowlist: [],
    adapterOptions: {},
    keepRawMime: false,
    unsubscribe: { url: "https://app.io/unsub" },
  };
  const all = async <T>(table: string) =>
    (await (
      t as unknown as {
        runInComponent: (
          path: string,
          f: (ctx: { db: Db }) => Promise<unknown[]>,
        ) => Promise<unknown[]>;
      }
    ).runInComponent("email", (ctx) => ctx.db.query(table).collect())) as T[];
  const handleToken = async (
    method: "GET" | "POST",
    token: string,
  ): Promise<{ ok: boolean; address?: string; category?: string }> =>
    await t.action(email.unsubscribe.handle, { config, method, token });
  const send = async (message: Record<string, unknown> = {}) =>
    await t.run(async (ctx) =>
      ctx.runMutation(email.send.enqueue, {
        config,
        message: {
          from: "Example <support@example.com>",
          to: "a@x.io",
          subject: "s",
          text: "t",
          category: "news",
          ...message,
        },
      } as never),
    );
  const drain = () => t.finishAllScheduledFunctions(vi.runAllTimers);
  return { t, email, config, all, handleToken, send, drain };
}

afterEach(() => {
  vi.useRealTimers();
  resetAdaptersForTesting();
  resetScript();
});

const sign = (
  address = "a@x.io",
  category = "news",
  tenant?: string,
  secret = SECRET,
) => signUnsubToken(secret, { tenant, address, category });

describe("unsubscribe.handle", () => {
  test("POST with a valid token records the unsubscribe and later sends are suppressed", async () => {
    const { handleToken, all, send } = await setup();
    const r = await handleToken("POST", await sign());
    expect(r).toEqual({ ok: true, address: "a@x.io", category: "news" });
    const rows = await all<Doc<"unsubscribes">>("unsubscribes");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ address: "a@x.io", category: "news" });
    expect((await send()).status).toBe("suppressed");
    expect((await send({ category: "other" })).status).toBe("queued");
  });

  test("POST twice leaves one row", async () => {
    const { handleToken, all } = await setup();
    const token = await sign();
    await handleToken("POST", token);
    expect((await handleToken("POST", token)).ok).toBe(true);
    expect(await all("unsubscribes")).toHaveLength(1);
  });

  test("GET verifies but records nothing", async () => {
    const { handleToken, all } = await setup();
    const r = await handleToken("GET", await sign());
    expect(r).toEqual({ ok: true, address: "a@x.io", category: "news" });
    expect(await all("unsubscribes")).toHaveLength(0);
  });

  test("a tampered token is rejected and nothing is stored", async () => {
    const { handleToken, all } = await setup();
    const token = await sign();
    const forged = await sign("victim@x.io", "news", undefined, "other");
    const swapped = `${(forged as string).split(".")[0]}.${(token as string).split(".")[1]}`;
    for (const bad of [swapped, forged, `${token}x`]) {
      expect(await handleToken("POST", bad)).toEqual({ ok: false });
    }
    expect(await all("unsubscribes")).toHaveLength(0);
  });

  test("a malformed or forged token writes nothing", async () => {
    const { handleToken, all } = await setup();
    expect(await handleToken("POST", "garbage")).toEqual({ ok: false });
    const forged = await sign("victim@x.io", "news", undefined, "other");
    expect(await handleToken("POST", forged)).toEqual({ ok: false });
    expect(await all("config")).toHaveLength(0);
  });

  test("a valid token stores the config", async () => {
    const { handleToken, all } = await setup();
    expect((await handleToken("GET", await sign())).ok).toBe(true);
    expect(await all("config")).toHaveLength(1);
  });

  test("a malformed token is rejected without calling credentials", async () => {
    const { handleToken, all } = await setup();
    for (const bad of ["", "nodot", "a.b.c", "!!!.???"]) {
      expect(await handleToken("POST", bad)).toEqual({ ok: false });
    }
    expect(script.calls).toHaveLength(0);
    expect(await all("unsubscribes")).toHaveLength(0);
  });

  test("the secret comes from the token's tenant", async () => {
    const { handleToken, all } = await setup();
    script.respond = (c) => ({
      unsubscribeSecret: c.tenant === "acme" ? "acme_secret" : SECRET,
    });
    const good = await sign("a@x.io", "news", "acme", "acme_secret");
    expect(await handleToken("POST", good)).toEqual({
      ok: true,
      address: "a@x.io",
      category: "news",
    });
    // The secret is not a provider's: links survive a provider cutover.
    expect(script.calls.at(-1)).toEqual({
      provider: null,
      tenant: "acme",
      purpose: "unsubscribe",
    });
    // A token claiming another tenant is checked against that tenant's secret.
    const wrong = await sign("a@x.io", "news", "other", "acme_secret");
    expect(await handleToken("POST", wrong)).toEqual({ ok: false });
    const rows = await all<Doc<"unsubscribes">>("unsubscribes");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.tenant).toBe("acme");
  });

  test("credentials failure, a missing or empty secret all yield ok false with no leak", async () => {
    const { handleToken, all } = await setup();
    const token = await sign();
    script.respond = () => {
      throw new Error("boom sk_live_leak");
    };
    expect(await handleToken("POST", token)).toEqual({ ok: false });
    for (const creds of [{}, { unsubscribeSecret: "" }, null, "x"]) {
      script.respond = () => creds;
      expect(await handleToken("POST", token)).toEqual({ ok: false });
    }
    expect(await all("unsubscribes")).toHaveLength(0);
    expect(await all("config")).toHaveLength(0);
  });

  test("the token's address is normalised when recorded", async () => {
    const { handleToken, all } = await setup();
    await handleToken("POST", await sign("Ann <A@X.io>"));
    const rows = await all<Doc<"unsubscribes">>("unsubscribes");
    expect(rows[0]?.address).toBe("a@x.io");
  });
});

describe("onUnsubscribe", () => {
  test("one-click unsubscribe calls onUnsubscribe with the stored opt-out", async () => {
    const { handleToken, all, drain } = await setup({ onUnsubscribe: true });
    await handleToken("POST", await sign("Alice@Example.com"));
    expect(receivedUnsubscribe).toHaveLength(0);
    await drain();
    expect(receivedUnsubscribe).toEqual([
      {
        address: "alice@example.com",
        category: "news",
        at: expect.any(Number),
      },
    ]);
    expect(receivedUnsubscribe[0]).not.toHaveProperty("tenant");
    const rows = await all<Doc<"unsubscribes">>("unsubscribes");
    expect(rows).toHaveLength(1);
    expect((receivedUnsubscribe[0] as { at: number }).at).toBe(
      rows[0]?.createdAt,
    );
  });

  test("a tenant's one-click unsubscribe passes the verified tenant", async () => {
    const { handleToken, drain } = await setup({ onUnsubscribe: true });
    script.respond = (c) => ({
      unsubscribeSecret: c.tenant === "acme" ? "acme_secret" : SECRET,
    });
    await handleToken(
      "POST",
      await sign("a@x.io", "news", "acme", "acme_secret"),
    );
    // A token claiming another tenant fails verification and calls nothing.
    await handleToken(
      "POST",
      await sign("b@x.io", "news", "other", "acme_secret"),
    );
    await drain();
    expect(receivedUnsubscribe).toEqual([
      {
        tenant: "acme",
        address: "a@x.io",
        category: "news",
        at: expect.any(Number),
      },
    ]);
  });

  test("a second POST for the same address and category calls the hook once", async () => {
    const { handleToken, drain } = await setup({ onUnsubscribe: true });
    const token = await sign();
    await handleToken("POST", token);
    await handleToken("POST", token);
    await drain();
    expect(receivedUnsubscribe).toHaveLength(1);
    // Another category is a new opt-out.
    await handleToken("POST", await sign("a@x.io", "digest"));
    await drain();
    expect(receivedUnsubscribe).toHaveLength(2);
  });

  test("unsubscribes.set never calls the hook", async () => {
    const { t, email, handleToken, drain } = await setup({
      onUnsubscribe: true,
    });
    // Stored config, so a hook handle is known to the component.
    await handleToken("GET", await sign());
    for (const unsubscribed of [true, false, true]) {
      await t.mutation(email.unsubscribe.set, {
        address: "a@x.io",
        category: "news",
        unsubscribed,
      });
    }
    await drain();
    expect(receivedUnsubscribe).toHaveLength(0);
  });

  test("GET and an invalid token call nothing", async () => {
    const { handleToken, drain } = await setup({ onUnsubscribe: true });
    await handleToken("GET", await sign());
    await handleToken("POST", await sign("v@x.io", "news", undefined, "other"));
    await handleToken("POST", "garbage");
    await handleToken("POST", `${await sign()}x`);
    await drain();
    expect(receivedUnsubscribe).toHaveLength(0);
  });

  test("without onUnsubscribe nothing is enqueued", async () => {
    const { handleToken, all, drain } = await setup();
    await handleToken("POST", await sign());
    await drain();
    expect(receivedUnsubscribe).toHaveLength(0);
    const [stored] = await all<Doc<"config">>("config");
    expect(stored).toBeDefined();
    expect(stored).not.toHaveProperty("onUnsubscribeHandle");
  });

  test("a hook that throws leaves the opt-out stored", async () => {
    const { handleToken, all, drain } = await setup({ onUnsubscribe: true });
    script.onUnsubscribe = () => {
      throw new Error("app hook failed");
    };
    expect((await handleToken("POST", await sign())).ok).toBe(true);
    await drain();
    expect(receivedUnsubscribe).toHaveLength(1);
    expect(await all("unsubscribes")).toHaveLength(1);
  });
});

describe("suppression and unsubscribe API", () => {
  test("remove lifts a suppression and the next send queues", async () => {
    const { t, email, send } = await setup();
    await t.mutation(email.suppression.add, {
      address: "A@x.io",
      reason: "manual",
    });
    expect((await send({ category: undefined })).status).toBe("suppressed");
    await t.mutation(email.suppression.remove, { address: "a@x.io" });
    expect((await send({ category: undefined })).status).toBe("queued");
  });

  test("add is idempotent and keeps a stronger existing reason", async () => {
    const { t, email, all } = await setup();
    await (
      t as unknown as {
        runInComponent: (
          path: string,
          f: (ctx: {
            db: { insert: (table: string, doc: object) => Promise<unknown> };
          }) => Promise<unknown>,
        ) => Promise<unknown>;
      }
    ).runInComponent("email", (ctx) =>
      ctx.db.insert("suppressions", {
        address: "a@x.io",
        reason: "hard_bounce",
        createdAt: Date.now(),
      }),
    );
    await t.mutation(email.suppression.add, {
      address: "Name <a@x.io>",
      reason: "manual",
    });
    const rows = await all<{ reason: string }>("suppressions");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.reason).toBe("hard_bounce");
  });

  test("tenant undefined matches only undefined", async () => {
    const { t, email, send } = await setup();
    await t.mutation(email.suppression.add, {
      tenant: "acme",
      address: "a@x.io",
      reason: "manual",
    });
    expect((await send({ category: undefined })).status).toBe("queued");
    await t.mutation(email.suppression.remove, { address: "a@x.io" });
    expect((await send({ category: undefined, tenant: "acme" })).status).toBe(
      "suppressed",
    );
    await t.mutation(email.suppression.remove, {
      tenant: "acme",
      address: "a@x.io",
    });
    expect((await send({ category: undefined, tenant: "acme" })).status).toBe(
      "queued",
    );
  });

  test("list paginates one tenant's suppressions", async () => {
    const { t, email } = await setup();
    for (const a of ["a@x.io", "b@x.io", "c@x.io"]) {
      await t.mutation(email.suppression.add, { address: a, reason: "manual" });
    }
    await t.mutation(email.suppression.add, {
      tenant: "acme",
      address: "z@x.io",
      reason: "manual",
    });
    const first = await t.query(email.suppression.list, {
      paginationOpts: { numItems: 2, cursor: null },
    });
    expect(first.page).toHaveLength(2);
    expect(first.isDone).toBe(false);
    const second = await t.query(email.suppression.list, {
      paginationOpts: { numItems: 2, cursor: first.continueCursor },
    });
    const addresses = [...first.page, ...second.page].map((r) => r.address);
    expect(addresses.sort()).toEqual(["a@x.io", "b@x.io", "c@x.io"]);
    const acme = await t.query(email.suppression.list, {
      tenant: "acme",
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(acme.page.map((r) => r.address)).toEqual(["z@x.io"]);
  });

  test("unsubscribe.set toggles and list reports the categories", async () => {
    const { t, email, send, all } = await setup();
    await t.mutation(email.unsubscribe.set, {
      address: "A@x.io",
      category: "news",
      unsubscribed: true,
    });
    await t.mutation(email.unsubscribe.set, {
      address: "a@x.io",
      category: "news",
      unsubscribed: true,
    });
    await t.mutation(email.unsubscribe.set, {
      address: "a@x.io",
      category: "digest",
      unsubscribed: true,
    });
    expect(await all("unsubscribes")).toHaveLength(2);
    const listed = await t.query(email.unsubscribe.list, {
      address: "a@x.io",
    });
    expect(listed.map((r) => r.category).sort()).toEqual(["digest", "news"]);
    expect((await send()).status).toBe("suppressed");
    await t.mutation(email.unsubscribe.set, {
      address: "a@x.io",
      category: "news",
      unsubscribed: false,
    });
    expect((await send()).status).toBe("queued");
    expect(
      await t.query(email.unsubscribe.list, {
        tenant: "acme",
        address: "a@x.io",
      }),
    ).toEqual([]);
  });
});
