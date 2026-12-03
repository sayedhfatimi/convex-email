import { describe, expect, it } from "vitest";
import { signUnsubToken, verifyUnsubToken } from "./unsubToken.js";

const payload = { tenant: "t1", address: "a@x.io", category: "marketing" };

describe("unsubscribe token", () => {
  it("round-trips", async () => {
    const token = await signUnsubToken("s3cret", payload);
    expect(token).toMatch(/^[A-Za-z0-9_.-]+$/);
    expect(token).not.toContain("s3cret");
    expect(await verifyUnsubToken("s3cret", token)).toEqual(payload);
  });
  it("round-trips without a tenant", async () => {
    const p = { address: "a@x.io", category: "c" };
    const token = await signUnsubToken("k", p);
    expect(await verifyUnsubToken("k", token)).toEqual(p);
  });
  it("rejects a tampered token", async () => {
    const token = await signUnsubToken("s3cret", payload);
    const i = 3;
    const swapped = token[i] === "A" ? "B" : "A";
    expect(
      await verifyUnsubToken(
        "s3cret",
        token.slice(0, i) + swapped + token.slice(i + 1),
      ),
    ).toBeNull();
    expect(await verifyUnsubToken("s3cret", `${token}x`)).toBeNull();
  });
  it("rejects a flipped final signature character", async () => {
    const token = await signUnsubToken("s3cret", payload);
    const last = token.at(-1) === "A" ? "B" : "A";
    expect(
      await verifyUnsubToken("s3cret", token.slice(0, -1) + last),
    ).toBeNull();
  });
  it("rejects a token signed with another secret", async () => {
    const token = await signUnsubToken("other", payload);
    expect(await verifyUnsubToken("s3cret", token)).toBeNull();
  });
  it("rejects garbage", async () => {
    expect(await verifyUnsubToken("k", "")).toBeNull();
    expect(await verifyUnsubToken("k", "abc")).toBeNull();
    expect(await verifyUnsubToken("k", "a.b.c")).toBeNull();
  });
});
