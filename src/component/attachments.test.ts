/// <reference types="vite/client" />

import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import { refuseFilesAsConvexDoes } from "../../test/storage.js";
import { api } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import schema from "./schema.js";

const modules = import.meta.glob("./**/*.*s");

const setup = () => convexTest(schema, modules);
type T = ReturnType<typeof setup>;

const blobCount = async (t: T) =>
  (await t.run((ctx) => ctx.db.system.query("_storage").collect())).length;

const upload = (t: T): Promise<Id<"_storage">> =>
  t.run((ctx) =>
    ctx.storage.store(new Blob(["hello"], { type: "text/plain" })),
  );

const store = (t: T, args: Record<string, string>) =>
  t.mutation(api.attachments.store, {
    bytes: new TextEncoder().encode("hello").buffer as ArrayBuffer,
    filename: "a.txt",
    contentType: "text/plain",
    ...args,
  });

const register = async (t: T, args: Record<string, string>) =>
  t.mutation(api.attachments.register, {
    storageId: await upload(t),
    filename: "a.txt",
    ...args,
  });

const bad = [
  ["filename", "a\r\nBcc: x@y.z.txt"],
  ["filename", "a\tb.txt"],
  ["contentType", "text/plain\r\nX-Evil: 1"],
  ["contentType", "text/plain;\tcharset=utf-8"],
  ["contentId", "cid\n1"],
  ["contentId", "cid\u007f"],
] as const;

describe("attachment metadata", () => {
  test.each(bad)(
    "store refuses a control character in %s",
    async (field, value) => {
      const t = setup();
      await expect(store(t, { [field]: value })).rejects.toThrow(
        `attachment: ${field} must not contain control characters`,
      );
      // Refused before the bytes were stored: nothing is left behind.
      expect(await blobCount(t)).toBe(0);
    },
  );

  test.each(bad)(
    "register refuses a control character in %s",
    async (field, value) => {
      const t = setup();
      await expect(register(t, { [field]: value })).rejects.toThrow(
        `attachment: ${field} must not contain control characters`,
      );
      expect(
        await t.run((ctx) => ctx.db.query("attachments").collect()),
      ).toHaveLength(0);
    },
  );

  test("register refuses a stored upload's own bad content type", async () => {
    const t = setup();
    // `Blob` drops a type with a control character, but an upload request's
    // Content-Type header can carry one (a tab, say), so it is forced here.
    class Typed extends Blob {
      override get type() {
        return "text/plain;\tcharset=utf-8";
      }
    }
    const storageId = await t.run((ctx) =>
      ctx.storage.store(new Typed(["hello"])),
    );
    expect(
      (await t.run((ctx) => ctx.db.system.get(storageId)))?.contentType,
    ).toContain("\t");
    await expect(
      t.mutation(api.attachments.register, { storageId, filename: "a.txt" }),
    ).rejects.toThrow(
      "attachment: contentType must not contain control characters",
    );
  });

  test("one of received mail is accepted, whatever it says its type is", async () => {
    const t = setup();
    const refusals = refuseFilesAsConvexDoes();
    try {
      await store(t, { contentType: "pdf" });
      await store(t, { contentType: "text/plain" });
    } finally {
      refusals.mockRestore();
    }
    const said = await t.run(async (ctx) => {
      const rows = await ctx.db.query("attachments").collect();
      return await Promise.all(
        rows.map(async (a) => [
          a.contentType,
          (await ctx.db.system.get(a.storageId))?.contentType ?? null,
        ]),
      );
    });
    expect(said).toEqual([
      ["pdf", null],
      ["text/plain", "text/plain"],
    ]);
  });

  test("normal metadata is still accepted", async () => {
    const t = setup();
    const stored = await store(t, {
      filename: "Report (final) é.pdf",
      contentType: "application/pdf",
      contentId: "logo@example.com",
    });
    const registered = await t.mutation(api.attachments.register, {
      storageId: await upload(t),
      filename: "b.txt",
    });
    const rows = await t.run((ctx) => ctx.db.query("attachments").collect());
    expect(rows.map((r) => r._id).sort()).toEqual([stored, registered].sort());
    expect(rows.find((r) => r._id === registered)?.contentType).toBe(
      "text/plain",
    );
  });
});
