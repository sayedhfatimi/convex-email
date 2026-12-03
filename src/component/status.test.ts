/// <reference types="vite/client" />
import workpool from "@convex-dev/workpool/test";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { register } from "../test.js";
import { api } from "./_generated/api.js";
import schema from "./schema.js";

const modules = import.meta.glob("./**/*.*s");

describe("status", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test('ping returns "ok"', async () => {
    const t = convexTest(schema, modules);
    workpool.register(t, "transactional");
    workpool.register(t, "bulk");
    workpool.register(t, "callbacks");
    expect(await t.query(api.status.ping, {})).toBe("ok");
    await t.finishAllScheduledFunctions(vi.runAllTimers);
  });

  test("register() mounts the component and its three pools", async () => {
    const t = convexTest(schema, modules);
    const email = register(t);
    expect(await t.run((ctx) => ctx.runQuery(email.status.ping, {}))).toBe(
      "ok",
    );
    await t.finishAllScheduledFunctions(vi.runAllTimers);
  });
});
