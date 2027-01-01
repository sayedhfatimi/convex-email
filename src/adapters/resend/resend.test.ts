import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import bounced from "../../../test/fixtures/resend/email-bounced.json";
import complained from "../../../test/fixtures/resend/email-complained.json";
import delivered from "../../../test/fixtures/resend/email-delivered.json";
import delayed from "../../../test/fixtures/resend/email-delivery_delayed.json";
import failed from "../../../test/fixtures/resend/email-failed.json";
import received from "../../../test/fixtures/resend/email-received.json";
import sent from "../../../test/fixtures/resend/email-sent.json";
import receivingAttachment from "../../../test/fixtures/resend/receiving-attachment.json";
import receivingEmail from "../../../test/fixtures/resend/receiving-email.json";
import receivingEmailBcc from "../../../test/fixtures/resend/receiving-email-bcc.json";
import receivingEmailBccNoTo from "../../../test/fixtures/resend/receiving-email-bcc-no-to.json";
import type { OutboundPayload } from "../../shared/types.js";
import { createFakeKeep } from "../fake.js";
import { getAdapter } from "../index.js";
import { sesAdapter } from "../ses/index.js";
import { resendAdapter } from "./index.js";

const keep = createFakeKeep();

const creds = {
  provider: "resend" as const,
  apiKey: "re_secret_key_123",
  webhookSecret: `whsec_${btoa("webhook-signing-key-bytes")}`,
};

const payload = (over: Partial<OutboundPayload> = {}): OutboundPayload => ({
  from: "hello@example.com",
  to: ["ada@example.org"],
  cc: [],
  bcc: [],
  replyTo: [],
  subject: "Hi",
  text: "hello",
  headers: [],
  attachments: [],
  stream: "transactional",
  tags: {},
  ...over,
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function lastRequest() {
  const [url, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
  return {
    url,
    headers: init.headers as Record<string, string>,
    body: JSON.parse(String(init.body)),
  };
}

describe("registration", () => {
  test("capabilities cap messages at 10 MiB", () => {
    expect(resendAdapter.capabilities.maxMessageBytes).toBe(10 * 1024 * 1024);
    expect(resendAdapter.capabilities.maxAttachmentBytes).toBe(
      10 * 1024 * 1024,
    );
  });

  test("refused attachment types: Resend's documented list", () => {
    const refused = resendAdapter.capabilities.refusedExtensions;
    expect(refused).toHaveLength(89);
    expect(new Set(refused).size).toBe(89);
    for (const ext of refused) expect(ext).toMatch(/^\.[a-z0-9]+$/);
    for (const ext of [".adp", ".exe", ".js", ".vsmacros", ".xnk"]) {
      expect(refused).toContain(ext);
    }
    // Resend documents SES's list, in the same order, without `.ade`.
    expect(refused).toEqual(
      sesAdapter.capabilities.refusedExtensions.filter((e) => e !== ".ade"),
    );
    expect(refused).not.toContain(".pdf");
  });

  test("the real adapter is registered for production lookups", () => {
    expect(getAdapter("resend")).toBe(resendAdapter);
  });
});

describe("send", () => {
  test("posts the Resend body with base64 attachments and threading headers", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ id: "re_1" }));
    const bytes = new TextEncoder().encode("hello bytes");
    const result = await resendAdapter.send(
      creds,
      payload({
        cc: ["c@example.org"],
        replyTo: ["r@example.com"],
        html: "<p>hello</p>",
        headers: [
          { name: "Message-ID", value: "<m1@example.com>" },
          { name: "In-Reply-To", value: "<p@example.org>" },
          { name: "References", value: "<r@example.org> <p@example.org>" },
        ],
        attachments: [
          {
            filename: "a.txt",
            contentType: "text/plain",
            content: bytes.buffer as ArrayBuffer,
            contentId: "cid1",
            disposition: "inline",
          },
        ],
        tags: {
          order_id: "42",
          cx_message: "msg123",
        },
      }),
    );
    expect(result).toEqual({ ok: true, providerId: "re_1" });
    const req = lastRequest();
    expect(req.url).toBe("https://api.resend.com/emails");
    expect(req.headers.Authorization).toBe(`Bearer ${creds.apiKey}`);
    expect(req.headers["Idempotency-Key"]).toBe("msg123");
    expect(req.body.headers).toEqual({
      "Message-ID": "<m1@example.com>",
      "In-Reply-To": "<p@example.org>",
      References: "<r@example.org> <p@example.org>",
    });
    expect(req.body.attachments).toEqual([
      {
        filename: "a.txt",
        content: btoa("hello bytes"),
        content_type: "text/plain",
        content_id: "cid1",
      },
    ]);
    expect(req.body.reply_to).toEqual(["r@example.com"]);
    expect(req.body.cc).toEqual(["c@example.org"]);
    expect(req.body.tags).toEqual([{ name: "order_id", value: "42" }]);
  });

  test("a 429 is retryable", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ name: "rate_limit_exceeded", message: "Slow down" }, 429),
    );
    expect(await resendAdapter.send(creds, payload())).toEqual({
      ok: false,
      retryable: true,
      error: "Slow down",
    });
  });

  test("a 5xx is retryable and a 422 is permanent with Resend's message", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ message: "oops" }, 503));
    expect(await resendAdapter.send(creds, payload())).toMatchObject({
      ok: false,
      retryable: true,
    });
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        { name: "validation_error", message: "Invalid `to` field" },
        422,
      ),
    );
    expect(await resendAdapter.send(creds, payload())).toEqual({
      ok: false,
      retryable: false,
      error: "Invalid `to` field",
    });
  });

  test("a 5xx is retryable and ambiguous", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ message: "oops" }, 503));
    expect(await resendAdapter.send(creds, payload())).toEqual({
      ok: false,
      retryable: true,
      ambiguous: true,
      error: "oops",
    });
    fetchMock.mockResolvedValueOnce(new Response("not json", { status: 500 }));
    expect(await resendAdapter.send(creds, payload())).toEqual({
      ok: false,
      retryable: true,
      ambiguous: true,
      error: "Resend responded 500",
    });
  });

  test("a quota 429 is not retryable, a rate-limit 429 is", async () => {
    for (const name of ["daily_quota_exceeded", "monthly_quota_exceeded"]) {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ name, message: "quota" }, 429),
      );
      expect(await resendAdapter.send(creds, payload())).toEqual({
        ok: false,
        retryable: false,
        error: "quota",
      });
    }
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ name: "rate_limit_exceeded", message: "Slow down" }, 429),
    );
    expect(await resendAdapter.send(creds, payload())).toEqual({
      ok: false,
      retryable: true,
      error: "Slow down",
    });
  });

  test("a concurrent idempotent request is retryable, a reused key is not", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        { name: "concurrent_idempotent_requests", message: "busy" },
        409,
      ),
    );
    expect(await resendAdapter.send(creds, payload())).toMatchObject({
      retryable: true,
    });
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        { name: "invalid_idempotent_request", message: "reused" },
        409,
      ),
    );
    expect(await resendAdapter.send(creds, payload())).toMatchObject({
      retryable: false,
    });
  });

  test("a 2xx without a usable body is retryable and ambiguous", async () => {
    fetchMock.mockResolvedValueOnce(new Response("not json", { status: 200 }));
    expect(await resendAdapter.send(creds, payload())).toMatchObject({
      ok: false,
      retryable: true,
      ambiguous: true,
    });
    fetchMock.mockResolvedValueOnce(jsonResponse({}));
    expect(await resendAdapter.send(creds, payload())).toMatchObject({
      ok: false,
      retryable: true,
      ambiguous: true,
    });
  });

  test("a long error message from Resend is cut to 1000 characters", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ message: "z".repeat(5000) }, 422),
    );
    const r = await resendAdapter.send(creds, payload());
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.length).toBeLessThanOrEqual(1000);
    expect(r.error.startsWith("z")).toBe(true);
  });

  test("errors never carry the API key", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ message: `bad key ${creds.apiKey}` }, 401),
    );
    const bad = await resendAdapter.send(creds, payload());
    expect(JSON.stringify(bad)).not.toContain(creds.apiKey);
    fetchMock.mockRejectedValueOnce(new Error(`socket ${creds.apiKey}`));
    const net = await resendAdapter.send(creds, payload());
    expect(net).toMatchObject({ ok: false, retryable: true, ambiguous: true });
    // An explicit rejection is an answer, not an ambiguity.
    expect(bad).not.toHaveProperty("ambiguous");
    expect(JSON.stringify(net)).not.toContain(creds.apiKey);
  });
});

async function sign(
  secret: string,
  id: string,
  timestamp: string,
  body: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    Uint8Array.from(atob(secret.replace("whsec_", "")), (c) => c.charCodeAt(0)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${id}.${timestamp}.${body}`),
  );
  return `v1,${btoa(String.fromCharCode(...new Uint8Array(sig)))}`;
}

describe("verifyWebhook", () => {
  const body = JSON.stringify(delivered);
  const now = Math.floor(Date.now() / 1000);

  async function request(
    over: {
      secret?: string;
      body?: string;
      timestamp?: number;
      extraSignature?: string;
    } = {},
  ) {
    const timestamp = String(over.timestamp ?? now);
    const signature = await sign(
      over.secret ?? creds.webhookSecret,
      "msg_1",
      timestamp,
      body,
    );
    return {
      headers: {
        "svix-id": "msg_1",
        "svix-timestamp": timestamp,
        "svix-signature": `${over.extraSignature ?? "v1,AAAA"} ${signature}`,
      },
      body: over.body ?? body,
    };
  }

  test("a correctly signed webhook verifies, any v1 signature matching", async () => {
    const result = await resendAdapter.verifyWebhook(creds, await request());
    expect(result).toEqual({
      ok: true,
      payload: delivered,
      deliveryId: "msg_1",
    });
  });

  test("a wrong secret, a changed body and an old timestamp are 401", async () => {
    const wrong = await request({ secret: `whsec_${btoa("another-key")}` });
    expect(await resendAdapter.verifyWebhook(creds, wrong)).toMatchObject({
      ok: false,
      status: 401,
    });
    const changed = await request();
    changed.body = `${body} `;
    expect(await resendAdapter.verifyWebhook(creds, changed)).toMatchObject({
      ok: false,
      status: 401,
    });
    const old = await request({ timestamp: now - 6 * 60 });
    expect(await resendAdapter.verifyWebhook(creds, old)).toMatchObject({
      ok: false,
      status: 401,
    });
  });

  test("svix headers are found case-insensitively", async () => {
    const req = await request();
    const upper = {
      headers: {
        "Svix-Id": req.headers["svix-id"],
        "SVIX-TIMESTAMP": req.headers["svix-timestamp"],
        "Svix-Signature": req.headers["svix-signature"],
      },
      body: req.body,
    };
    expect(await resendAdapter.verifyWebhook(creds, upper)).toMatchObject({
      ok: true,
    });
  });

  test("a future timestamp beyond tolerance and a non-numeric one are 401", async () => {
    const future = await request({ timestamp: now + 6 * 60 });
    expect(await resendAdapter.verifyWebhook(creds, future)).toMatchObject({
      ok: false,
      status: 401,
    });
    const junk = await request();
    junk.headers["svix-timestamp"] = "yesterday";
    expect(await resendAdapter.verifyWebhook(creds, junk)).toMatchObject({
      ok: false,
      status: 401,
    });
  });

  test("a secret without the whsec_ prefix works, a malformed signature is 401", async () => {
    const bare = { ...creds, webhookSecret: creds.webhookSecret.slice(6) };
    expect(
      await resendAdapter.verifyWebhook(bare, await request()),
    ).toMatchObject({ ok: true });
    const bad = await request();
    bad.headers["svix-signature"] = "v1,!!!not-base64!!! v2,abcd nonsense";
    expect(await resendAdapter.verifyWebhook(creds, bad)).toMatchObject({
      ok: false,
      status: 401,
    });
  });

  test("missing svix headers are 400", async () => {
    expect(
      await resendAdapter.verifyWebhook(creds, { headers: {}, body }),
    ).toMatchObject({ ok: false, status: 400 });
  });
});

describe("parseWebhook", () => {
  const options = {
    resend: { ownDomains: ["resend-test.convex-email.dev"] },
  };
  const parse = (p: unknown) => resendAdapter.parseWebhook(p, "msg_9", options);

  test.each([
    [sent, "sent"],
    [delivered, "delivered"],
    [complained, "complained"],
  ])("maps the captured %# to %s", (fixture, type) => {
    const out = parse(fixture);
    expect(out.ignored).toBe(0);
    expect(out.events).toHaveLength(1);
    expect(out.events[0]).toMatchObject({
      providerId: fixture.data.email_id,
      providerEventId: "msg_9",
      type,
      at: Date.parse(fixture.created_at),
      recipients: fixture.data.to,
      recipientsNamed: false,
      rfcMessageId: fixture.data.message_id,
    });
  });

  test("the documented delivery_delayed and failed shapes map", () => {
    for (const [fixture, type] of [
      [delayed, "delivery_delayed"],
      [failed, "failed"],
    ] as const) {
      const out = parse(fixture);
      expect(out.events[0]).toMatchObject({
        providerId: `re_${type}`,
        type,
        at: Date.parse("2026-12-03T10:00:00.000Z"),
        recipients: ["ada@example.org"],
        recipientsNamed: false,
        rfcMessageId: `<${type}@example.com>`,
      });
    }
  });

  test("failed carries the reason and bounced the bounce class", () => {
    expect(parse(failed).events[0]?.detail).toBe("Provider error");
    const b = parse(bounced).events[0];
    expect(b).toMatchObject({
      type: "bounced",
      bounceType: "hard",
      detail: bounced.data.bounce.message,
      recipients: ["bounced@resend.dev"],
      recipientsNamed: false,
    });
    const soft = structuredClone(bounced);
    soft.data.bounce.type = "transient";
    expect(parse(soft).events[0]?.bounceType).toBe("soft");
    soft.data.bounce.type = "Undetermined";
    expect(parse(soft).events[0]?.bounceType).toBe("undetermined");
  });

  test("data.to of several addresses is kept but never named: the payload doesn't say which one bounced", () => {
    const p = structuredClone(bounced);
    p.data.to = ["first@example.org", "Second <second@example.org>"];
    expect(parse(p).events[0]).toMatchObject({
      recipients: ["first@example.org", "second@example.org"],
      recipientsNamed: false,
    });
  });

  test("email.received for an own domain becomes an inbound notification", () => {
    const out = parse(received);
    expect(out.events).toEqual([]);
    expect(out.inbound).toEqual([
      {
        providerId: received.data.email_id,
        recipients: ["probe@resend-test.convex-email.dev"],
        from: "sender@example.org",
        rfcMessageId: received.data.message_id,
        location: { kind: "resend", emailId: received.data.email_id },
      },
    ]);
  });

  test("email.received for another product's domain is ignored, silently", () => {
    // Normal on a shared Resend account: nothing to log.
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = resendAdapter.parseWebhook(received, "msg_9", {
      resend: { ownDomains: ["other.example"] },
    });
    expect(out).toEqual({ events: [], inbound: [], ignored: 1 });
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  test("email.received with no ownDomains is dropped with a logged error", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const options of [{}, { resend: { ownDomains: [] } }]) {
      logged.mockClear();
      expect(resendAdapter.parseWebhook(received, "msg_9", options)).toEqual({
        events: [],
        inbound: [],
        ignored: 1,
      });
      expect(logged).toHaveBeenCalledTimes(1);
      const message = String(logged.mock.calls[0]?.[0]);
      expect(message).toContain(received.data.email_id);
      expect(message).toContain('"resend" in providers');
      expect(message).toContain("resend.ownDomains");
      // No address from the payload reaches the log.
      expect(message).not.toContain("@");
    }
    // Events need no ownDomains, and log nothing.
    logged.mockClear();
    expect(
      resendAdapter.parseWebhook(delivered, "msg_9", {}).events,
    ).toHaveLength(1);
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  test("ownDomains matching folds case and is exact", () => {
    const folded = structuredClone(received);
    folded.data.to = ["Probe@RESEND-TEST.Convex-Email.dev"];
    folded.data.received_for = folded.data.to;
    expect(parse(folded).inbound).toHaveLength(1);
    for (const to of [
      "a@evilresend-test.convex-email.dev",
      "a@sub.resend-test.convex-email.dev",
    ]) {
      const other = structuredClone(received);
      other.data.to = [to];
      other.data.received_for = [to];
      expect(parse(other)).toEqual({ events: [], inbound: [], ignored: 1 });
    }
  });

  test("a Bcc'd message named only in received_for is accepted", () => {
    const bcc = structuredClone(received);
    bcc.data.to = ["someone@other.example"];
    bcc.data.received_for = ["Probe@Resend-Test.Convex-Email.dev"];
    const out = parse(bcc);
    expect(out.inbound).toHaveLength(1);
    expect(out.inbound[0]?.recipients).toEqual([
      "probe@resend-test.convex-email.dev",
    ]);
  });

  test("recipients keep only own-domain addresses", () => {
    const p = structuredClone(received) as unknown as {
      data: Record<string, unknown>;
    };
    p.data.to = ["someone@other.example"];
    p.data.received_for = [
      "probe@resend-test.convex-email.dev",
      "x@another-product.example",
    ];
    expect(parse(p).inbound[0]?.recipients).toEqual([
      "probe@resend-test.convex-email.dev",
    ]);
    delete p.data.received_for;
    p.data.to = ["a@resend-test.convex-email.dev", "alice@gmail.example"];
    expect(parse(p).inbound[0]?.recipients).toEqual([
      "a@resend-test.convex-email.dev",
    ]);
    p.data.received_for = ["x@other.example"];
    p.data.to = ["b@resend-test.convex-email.dev"];
    const out = parse(p);
    expect(out.inbound).toHaveLength(1);
    expect(out.inbound[0]?.recipients).toEqual([]);
  });

  test("an empty received_for falls back to the headers", () => {
    const p = structuredClone(received) as unknown as {
      data: Record<string, unknown>;
    };
    p.data.received_for = [];
    p.data.to = ["b@resend-test.convex-email.dev"];
    expect(parse(p).inbound[0]?.recipients).toEqual([
      "b@resend-test.convex-email.dev",
    ]);
  });

  test("delivery recipients come from received_for, else the headers", () => {
    const p = structuredClone(received) as unknown as {
      data: Record<string, unknown>;
    };
    p.data.received_for = ["a@resend-test.convex-email.dev"];
    p.data.to = ["b@resend-test.convex-email.dev"];
    expect(parse(p).inbound[0]?.recipients).toEqual([
      "a@resend-test.convex-email.dev",
    ]);
    p.data.received_for = "c@resend-test.convex-email.dev";
    expect(parse(p).inbound[0]?.recipients).toEqual([
      "c@resend-test.convex-email.dev",
    ]);
    delete p.data.received_for;
    expect(parse(p).inbound[0]?.recipients).toEqual([
      "b@resend-test.convex-email.dev",
    ]);
  });

  test("received_for naming only another domain is still ignored", () => {
    const p = structuredClone(received) as unknown as {
      data: Record<string, unknown>;
    };
    p.data.to = ["a@other.example"];
    p.data.cc = ["b@other.example"];
    p.data.bcc = ["c@other.example"];
    p.data.received_for = ["d@other.example"];
    expect(parse(p)).toEqual({ events: [], inbound: [], ignored: 1 });
  });

  test("opens, clicks and unknown types are ignored", () => {
    for (const type of ["email.opened", "email.clicked", "domain.created"]) {
      expect(parse({ type, data: { email_id: "x" } })).toEqual({
        events: [],
        inbound: [],
        ignored: 1,
      });
    }
    expect(parse("junk").ignored).toBe(1);
  });
});

describe("fetchInbound", () => {
  const EMAIL_URL =
    "https://api.resend.com/emails/receiving/7f80fedd-dca4-4a01-a8c2-565f10d6cfc4";
  const notification = {
    providerId: "7f80fedd-dca4-4a01-a8c2-565f10d6cfc4",
    recipients: ["support@mail.example.com"],
    location: {
      kind: "resend" as const,
      emailId: "7f80fedd-dca4-4a01-a8c2-565f10d6cfc4",
    },
  };

  function route(urls: Record<string, () => Response>) {
    fetchMock.mockImplementation(async (url: string) => {
      const handler = urls[url];
      if (!handler) throw new Error(`unexpected fetch ${url}`);
      return handler();
    });
  }

  const [png, key, sig] = receivingEmail.attachments;
  const cdnUrl = (id: string) => `https://cdn.resend.app/att/${id}`;

  test("maps the captured email and decodes attachment bytes", async () => {
    route({
      [EMAIL_URL]: () => jsonResponse(receivingEmail),
      [`${EMAIL_URL}/attachments/${png?.id}`]: () =>
        jsonResponse({ ...receivingAttachment, download_url: cdnUrl("png") }),
      [`${EMAIL_URL}/attachments/${key?.id}`]: () =>
        jsonResponse({
          ...receivingAttachment,
          id: key?.id,
          filename: "publickey.asc",
          content_type: "application/pgp-keys",
          download_url: cdnUrl("key"),
        }),
      [`${EMAIL_URL}/attachments/${sig?.id}`]: () =>
        jsonResponse({
          ...receivingAttachment,
          id: sig?.id,
          filename: "signature.asc",
          content_type: "application/pgp-signature",
          download_url: cdnUrl("sig"),
        }),
      [cdnUrl("png")]: () => new Response(new Uint8Array([1, 2, 3])),
      [cdnUrl("key")]: () => new Response("KEY"),
      [cdnUrl("sig")]: () => new Response("SIG!"),
    });
    const parsed = await resendAdapter.fetchInbound(creds, notification, keep);
    expect(parsed).toMatchObject({
      messageId: "<abc123example@example.org>",
      inReplyTo:
        "<010201a23ba57308-7f5476e8-0b46-4aef-a4e9-7d49e92c56af-000000@eu-west-1.amazonses.com>",
      references: [
        "<010201a23ba57308-7f5476e8-0b46-4aef-a4e9-7d49e92c56af-000000@eu-west-1.amazonses.com>",
      ],
      to: [{ address: "probe@resend-test.convex-email.dev", name: "Probe" }],
      subject: "Re: convex-email probe: attachment",
    });
    expect(parsed.text).toContain("Sent with Proton Mail");
    expect(parsed.html).toContain("protonmail_signature_block");
    expect(parsed.headers).toContainEqual({
      name: "message-id",
      value: "<abc123example@example.org>",
    });
    expect(parsed.attachments.map((a) => a.filename)).toEqual([
      "icon-512.png",
      "publickey.asc",
      "signature.asc",
    ]);
    expect(parsed.attachments[0]).toMatchObject({
      contentType: "image/png",
      size: 3,
      disposition: "attachment",
    });
    expect(new TextDecoder().decode(parsed.attachments[1]?.content)).toBe(
      "KEY",
    );
    // The API key goes only to api.resend.com, never to the download host.
    for (const [url, init] of fetchMock.mock.calls as [
      string,
      RequestInit?,
    ][]) {
      if (url.startsWith("https://cdn.resend.app"))
        expect(init?.headers).toBeUndefined();
    }
  });

  test("an inline image keeps its content id without brackets", async () => {
    route({
      [EMAIL_URL]: () =>
        jsonResponse({
          ...receivingEmail,
          attachments: [
            {
              ...png,
              content_disposition: "inline",
              content_id: "<logo@example.org>",
            },
          ],
        }),
      [`${EMAIL_URL}/attachments/${png?.id}`]: () =>
        jsonResponse({ ...receivingAttachment, download_url: cdnUrl("png") }),
      [cdnUrl("png")]: () => new Response("x"),
    });
    const [a] = (await resendAdapter.fetchInbound(creds, notification, keep))
      .attachments;
    expect(a).toMatchObject({
      contentId: "logo@example.org",
      disposition: "inline",
    });
  });

  const noAttachments = (over: Record<string, unknown> = {}) =>
    route({
      [EMAIL_URL]: () =>
        jsonResponse({ ...receivingEmail, attachments: [], ...over }),
    });

  test("the authentication block becomes provider verdicts", async () => {
    noAttachments();
    const parsed = await resendAdapter.fetchInbound(creds, notification, keep);
    expect(parsed.verdicts).toEqual({
      spf: "pass",
      dkim: "pass",
      dmarc: "pass",
    });
  });

  test("verdict values map like SES's and unknown ones are dropped", async () => {
    noAttachments({
      authentication: {
        spf: "FAIL",
        dkim: "softfail",
        dmarc: "banana",
      },
    });
    expect(
      (await resendAdapter.fetchInbound(creds, notification, keep)).verdicts,
    ).toEqual({ spf: "fail", dkim: "softfail" });
    noAttachments({ authentication: { spf: "banana" } });
    expect(
      (await resendAdapter.fetchInbound(creds, notification, keep)).verdicts,
    ).toBeUndefined();
    noAttachments({ authentication: undefined });
    expect(
      (await resendAdapter.fetchInbound(creds, notification, keep)).verdicts,
    ).toBeUndefined();
  });

  test("a JSON-quoted header date is unquoted and parsed", async () => {
    noAttachments();
    expect(
      (await resendAdapter.fetchInbound(creds, notification, keep)).date,
    ).toBe(Date.parse("2026-12-03T13:41:52.000Z"));
  });

  test("every In-Reply-To and References counts, when there are several", async () => {
    noAttachments({
      headers: {
        ...receivingEmail.headers,
        "in-reply-to": ["<a@x>", "<b@x> (on Monday)"],
        references: ["<c@x>", "=?utf-8?Q?=3Cd=40x=3E?="],
      },
    });
    const parsed = await resendAdapter.fetchInbound(creds, notification, keep);
    expect(parsed.inReplyTo).toBe("<a@x> <b@x>");
    expect(parsed.references).toEqual(["<c@x>", "<d@x>"]);
  });

  test("an unparseable header date falls back to created_at", async () => {
    noAttachments({
      headers: { ...receivingEmail.headers, date: "not a date" },
    });
    expect(
      (await resendAdapter.fetchInbound(creds, notification, keep)).date,
    ).toBe(Date.parse(receivingEmail.created_at));
  });

  test("the display name comes from the From header when it names the same address", async () => {
    noAttachments();
    expect(
      (await resendAdapter.fetchInbound(creds, notification, keep)).from,
    ).toEqual({ address: "sender@example.org", name: "Example Sender" });
    noAttachments({
      headers: {
        ...receivingEmail.headers,
        from: '"Someone Else" <other@example.org>',
      },
    });
    expect(
      (await resendAdapter.fetchInbound(creds, notification, keep)).from,
    ).toEqual({ address: "sender@example.org" });
    noAttachments({
      headers: {
        ...receivingEmail.headers,
        from: '"Example Sender" <SENDER@Example.org>',
      },
    });
    expect(
      (await resendAdapter.fetchInbound(creds, notification, keep)).from.name,
    ).toBe("Example Sender");
  });

  test("Bcc'd mail keeps the visible To and Cc from the headers, not the delivery recipient", async () => {
    route({ [EMAIL_URL]: () => jsonResponse(receivingEmailBcc) });
    const parsed = await resendAdapter.fetchInbound(creds, notification, keep);
    expect(parsed.to).toEqual([
      { address: "recipient@example.org", name: "Visible Recipient" },
    ]);
    expect(parsed.cc).toEqual([
      { address: "copy@example.org" },
      { address: "copy2@example.org", name: "Second Copy" },
    ]);
  });

  test("an empty To group (undisclosed recipients) stays empty", async () => {
    noAttachments({
      to: ["bcc-probe@resend-test.convex-email.dev"],
      headers: { ...receivingEmail.headers, to: "undisclosed-recipients:;" },
    });
    expect(
      (await resendAdapter.fetchInbound(creds, notification, keep)).to,
    ).toEqual([]);
  });

  test("Bcc'd mail with no To or Cc header stores them empty, not the delivery recipient", async () => {
    route({
      [EMAIL_URL]: () =>
        jsonResponse({
          ...receivingEmailBccNoTo,
          cc: ["bcc-probe@resend-test.convex-email.dev"],
        }),
    });
    const parsed = await resendAdapter.fetchInbound(creds, notification, keep);
    expect(parsed.to).toEqual([]);
    expect(parsed.cc).toEqual([]);
  });

  test("with headers, a missing or unparseable To or Cc header is empty", async () => {
    const { to: _to, ...withoutTo } = receivingEmail.headers;
    noAttachments({
      headers: withoutTo,
      cc: ["fallback-cc@example.org"],
    });
    let parsed = await resendAdapter.fetchInbound(creds, notification, keep);
    expect(parsed.to).toEqual([]);
    expect(parsed.cc).toEqual([]);
    noAttachments({
      headers: { ...receivingEmail.headers, to: "not an address", cc: "" },
      cc: ["fallback-cc@example.org"],
    });
    parsed = await resendAdapter.fetchInbound(creds, notification, keep);
    expect(parsed.to).toEqual([]);
    expect(parsed.cc).toEqual([]);
  });

  test("To and Cc fall back to the payload only when Resend returns no headers", async () => {
    for (const headers of [undefined, {}, []]) {
      noAttachments({ headers, cc: ["fallback-cc@example.org"] });
      const parsed = await resendAdapter.fetchInbound(
        creds,
        notification,
        keep,
      );
      expect(parsed.to).toEqual([
        { address: "probe@resend-test.convex-email.dev" },
      ]);
      expect(parsed.cc).toEqual([{ address: "fallback-cc@example.org" }]);
    }
  });

  test("encoded display names and repeated To headers are read like SES's MIME parse", async () => {
    route({
      [EMAIL_URL]: () =>
        jsonResponse({
          ...receivingEmail,
          attachments: [],
          to: ["bcc-probe@resend-test.convex-email.dev"],
          headers: [
            { name: "To", value: "=?UTF-8?B?SsO8cmdlbg==?= <j@example.org>" },
            { name: "to", value: "Group: a@example.org, B <b@example.org>;" },
          ],
        }),
    });
    expect(
      (await resendAdapter.fetchInbound(creds, notification, keep)).to,
    ).toEqual([
      { address: "j@example.org", name: "J\u00fcrgen" },
      { address: "a@example.org" },
      { address: "b@example.org", name: "B" },
    ]);
  });

  test("accepts headers as an array", async () => {
    route({
      "https://api.resend.com/emails/receiving/7f80fedd-dca4-4a01-a8c2-565f10d6cfc4":
        () =>
          jsonResponse({
            ...receivingEmail,
            attachments: [],
            message_id: undefined,
            headers: [{ name: "Message-ID", value: "<arr@example.org>" }],
          }),
    });
    const parsed = await resendAdapter.fetchInbound(creds, notification, keep);
    expect(parsed.messageId).toBe("<arr@example.org>");
  });

  test("a non-https download url fails with a fixed message", async () => {
    route({
      "https://api.resend.com/emails/receiving/7f80fedd-dca4-4a01-a8c2-565f10d6cfc4":
        () =>
          jsonResponse({
            ...receivingEmail,
            attachments: [receivingEmail.attachments[0]],
          }),
      [`${EMAIL_URL}/attachments/${receivingEmail.attachments[0]?.id}`]: () =>
        jsonResponse({
          ...receivingAttachment,
          download_url: "http://169.254.169.254/x",
        }),
    });
    await expect(
      resendAdapter.fetchInbound(creds, notification, keep),
    ).rejects.toThrow("Resend attachment download url is not https");
  });

  const emailWith = (attachments: { id: string; size?: number }[]) => ({
    ...receivingEmail,
    attachments: attachments.map((a) => ({
      id: a.id,
      filename: `${a.id}.bin`,
      content_type: "application/octet-stream",
      size: a.size,
    })),
  });
  const attUrl = (id: string) =>
    `https://api.resend.com/emails/receiving/7f80fedd-dca4-4a01-a8c2-565f10d6cfc4/attachments/${id}`;
  const cdn = (id: string) => `https://inbound-cdn.resend.example/${id}`;
  const meta = (id: string) => () =>
    jsonResponse({ ...receivingAttachment, id, download_url: cdn(id) });
  const MiB = 1024 * 1024;

  test("a redirect from the download host fails with a fixed message", async () => {
    route({
      "https://api.resend.com/emails/receiving/7f80fedd-dca4-4a01-a8c2-565f10d6cfc4":
        () => jsonResponse(emailWith([{ id: "a1", size: 1 }])),
      [attUrl("a1")]: meta("a1"),
      [cdn("a1")]: () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/x" },
        }),
    });
    await expect(
      resendAdapter.fetchInbound(creds, notification, keep),
    ).rejects.toThrow("Resend attachment download was redirected");
    const init = fetchMock.mock.calls.find(
      ([u]) => u === cdn("a1"),
    )?.[1] as RequestInit;
    expect(init.redirect).toBe("manual");
  });

  /** A body that records whether it was cancelled. */
  function watched(status = 200, headers?: Record<string, string>) {
    const state = { cancelled: false };
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        state.cancelled = true;
      },
    });
    return { state, res: () => new Response(body, { status, headers }) };
  }

  test("a redirected or failed download cancels its body", async () => {
    const redirect = watched(302, { location: "http://169.254.169.254/x" });
    const failed = watched(500);
    const receiving = watched(500);
    const base = {
      "https://api.resend.com/emails/receiving/7f80fedd-dca4-4a01-a8c2-565f10d6cfc4":
        () => jsonResponse(emailWith([{ id: "a1", size: 1 }])),
      [attUrl("a1")]: meta("a1"),
    };
    route({ ...base, [cdn("a1")]: redirect.res });
    await expect(
      resendAdapter.fetchInbound(creds, notification, keep),
    ).rejects.toThrow("Resend attachment download was redirected");
    expect(redirect.state.cancelled).toBe(true);
    route({ ...base, [cdn("a1")]: failed.res });
    await expect(
      resendAdapter.fetchInbound(creds, notification, keep),
    ).rejects.toThrow("Resend attachment download failed (500)");
    expect(failed.state.cancelled).toBe(true);
    route({ [EMAIL_URL]: receiving.res });
    await expect(
      resendAdapter.fetchInbound(creds, notification, keep),
    ).rejects.toThrow("Resend receiving fetch failed (500)");
    expect(receiving.state.cancelled).toBe(true);
  });

  test("a download that errors mid-stream throws a fixed message", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1]));
        controller.error(new Error("https://cdn.example/a?sig=SECRET"));
      },
    });
    route({
      "https://api.resend.com/emails/receiving/7f80fedd-dca4-4a01-a8c2-565f10d6cfc4":
        () => jsonResponse(emailWith([{ id: "a1", size: 1 }])),
      [attUrl("a1")]: meta("a1"),
      [cdn("a1")]: () => new Response(body),
    });
    await expect(
      resendAdapter.fetchInbound(creds, notification, keep),
    ).rejects.toThrow(/^Resend attachment download failed$/);
  });

  test("a receiving body that is not JSON throws a fixed message", async () => {
    route({ [EMAIL_URL]: () => new Response("<html>", { status: 200 }) });
    await expect(
      resendAdapter.fetchInbound(creds, notification, keep),
    ).rejects.toThrow(/^Resend receiving fetch failed$/);
  });

  test.each(["1e9", "0xFFFFFFFF"])(
    "a size string %s counts as unknown",
    async (size) => {
      route({
        "https://api.resend.com/emails/receiving/7f80fedd-dca4-4a01-a8c2-565f10d6cfc4":
          () =>
            jsonResponse({
              ...receivingEmail,
              attachments: [
                {
                  id: "a1",
                  filename: "a1.bin",
                  content_type: "application/octet-stream",
                  size,
                },
              ],
            }),
        [attUrl("a1")]: () =>
          jsonResponse({
            ...receivingAttachment,
            id: "a1",
            size: 1,
            download_url: cdn("a1"),
          }),
        [cdn("a1")]: () => new Response("x"),
      });
      const parsed = await resendAdapter.fetchInbound(
        creds,
        notification,
        keep,
      );
      expect(parsed.attachments).toHaveLength(1);
      expect(parsed.truncated).toBeUndefined();
    },
  );

  test("stops after 100 attachments and flags truncated", async () => {
    const ids = Array.from({ length: 101 }, (_, i) => `a${i}`);
    const handlers: Record<string, () => Response> = {
      "https://api.resend.com/emails/receiving/7f80fedd-dca4-4a01-a8c2-565f10d6cfc4":
        () => jsonResponse(emailWith(ids.map((id) => ({ id, size: 1 })))),
    };
    for (const id of ids) {
      handlers[attUrl(id)] = meta(id);
      handlers[cdn(id)] = () => new Response("x");
    }
    route(handlers);
    const parsed = await resendAdapter.fetchInbound(creds, notification, keep);
    expect(parsed.attachments).toHaveLength(100);
    expect(parsed.truncated).toBe(true);
  });

  test("skips an attachment whose declared size is over the cap", async () => {
    route({
      "https://api.resend.com/emails/receiving/7f80fedd-dca4-4a01-a8c2-565f10d6cfc4":
        () =>
          jsonResponse(
            emailWith([
              { id: "big", size: 43 * MiB },
              { id: "ok", size: 1 },
            ]),
          ),
      [attUrl("ok")]: meta("ok"),
      [cdn("ok")]: () => new Response("x"),
    });
    const parsed = await resendAdapter.fetchInbound(creds, notification, keep);
    expect(parsed.attachments.map((a) => a.filename)).toEqual(["ok.bin"]);
    expect(parsed.truncated).toBe(true);
    expect(fetchMock.mock.calls.some(([u]) => u === cdn("big"))).toBe(false);
  });

  test("a size given as a string is honoured from the list or the detail", async () => {
    route({
      [EMAIL_URL]: () =>
        jsonResponse({
          ...receivingEmail,
          attachments: [{ ...receivingEmail.attachments[0], size: "45088768" }],
        }),
    });
    const parsed = await resendAdapter.fetchInbound(creds, notification, keep);
    expect(parsed.attachments).toEqual([]);
    expect(parsed.truncated).toBe(true);
    expect(fetchMock.mock.calls.map(([u]) => u)).toEqual([EMAIL_URL]);

    // Only the single-attachment endpoint carries it: no body is downloaded.
    fetchMock.mockReset();
    route({
      [EMAIL_URL]: () =>
        jsonResponse({
          ...receivingEmail,
          attachments: [{ ...receivingEmail.attachments[0], size: undefined }],
        }),
      [`${EMAIL_URL}/attachments/${receivingEmail.attachments[0]?.id}`]: () =>
        jsonResponse({
          ...receivingAttachment,
          size: "45088768",
          download_url: cdnUrl("big"),
        }),
    });
    const again = await resendAdapter.fetchInbound(creds, notification, keep);
    expect(again.attachments).toEqual([]);
    expect(again.truncated).toBe(true);
    expect(fetchMock.mock.calls.some(([u]) => u === cdnUrl("big"))).toBe(false);
  });

  test("skips an attachment whose Content-Length is over the cap", async () => {
    route({
      "https://api.resend.com/emails/receiving/7f80fedd-dca4-4a01-a8c2-565f10d6cfc4":
        () => jsonResponse(emailWith([{ id: "cl" }])),
      [attUrl("cl")]: meta("cl"),
      [cdn("cl")]: () =>
        new Response("x", { headers: { "content-length": String(43 * MiB) } }),
    });
    const parsed = await resendAdapter.fetchInbound(creds, notification, keep);
    expect(parsed.attachments).toEqual([]);
    expect(parsed.truncated).toBe(true);
  });

  test("aborts a stream that exceeds the cap with no length declared", async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(MiB));
        if (pulled > 100) controller.close();
      },
    });
    route({
      "https://api.resend.com/emails/receiving/7f80fedd-dca4-4a01-a8c2-565f10d6cfc4":
        () => jsonResponse(emailWith([{ id: "s" }])),
      [attUrl("s")]: meta("s"),
      [cdn("s")]: () => new Response(stream),
    });
    const parsed = await resendAdapter.fetchInbound(creds, notification, keep);
    expect(parsed.attachments).toEqual([]);
    expect(parsed.truncated).toBe(true);
    expect(pulled).toBeLessThan(50);
  });

  test("skips attachments once the message total would pass the cap", async () => {
    route({
      "https://api.resend.com/emails/receiving/7f80fedd-dca4-4a01-a8c2-565f10d6cfc4":
        () =>
          jsonResponse(
            emailWith([
              { id: "a", size: 6 * MiB },
              { id: "b", size: 37 * MiB },
            ]),
          ),
      [attUrl("a")]: meta("a"),
      [cdn("a")]: () => new Response(new Uint8Array(6 * MiB)),
    });
    const parsed = await resendAdapter.fetchInbound(creds, notification, keep);
    expect(parsed.attachments.map((a) => a.filename)).toEqual(["a.bin"]);
    expect(parsed.truncated).toBe(true);
  });

  test("stores attachments by themselves once 10 MiB are in memory", async () => {
    route({
      [EMAIL_URL]: () =>
        jsonResponse(
          emailWith(["a", "b", "c"].map((id) => ({ id, size: 6 * MiB }))),
        ),
      [attUrl("a")]: meta("a"),
      [cdn("a")]: () => new Response(new Uint8Array(6 * MiB)),
      [attUrl("b")]: meta("b"),
      [cdn("b")]: () => new Response(new Uint8Array(6 * MiB)),
      [attUrl("c")]: meta("c"),
      [cdn("c")]: () => new Response("small"),
    });
    const own = createFakeKeep();
    const parsed = await resendAdapter.fetchInbound(creds, notification, own);
    expect(
      parsed.attachments.map((a) => [
        a.filename,
        a.size,
        a.content.byteLength,
        a.stored?.size,
      ]),
    ).toEqual([
      ["a.bin", 6 * MiB, 6 * MiB, undefined],
      ["b.bin", 6 * MiB, 0, 6 * MiB],
      ["c.bin", 5, 5, undefined],
    ]);
    expect(own.files.map((f) => f.type)).toEqual(["application/octet-stream"]);
    expect(parsed.truncated).toBeUndefined();
  });

  test("leaves out one that can't be stored, and passes on any type", async () => {
    const type = `application/x; name=${"x".repeat(400)}`;
    const big = ["a", "b", "c"].map((id) => ({ id, size: 6 * MiB }));
    const email = emailWith(big);
    for (const a of email.attachments) a.content_type = type;
    route({
      [EMAIL_URL]: () => jsonResponse(email),
      ...Object.fromEntries(
        big.flatMap(({ id }) => [
          [attUrl(id), meta(id)],
          [cdn(id), () => new Response(new Uint8Array(6 * MiB))],
        ]),
      ),
    });
    const own = createFakeKeep();
    let count = 0;
    const parsed = await resendAdapter.fetchInbound(creds, notification, {
      ...own,
      store: async (file) => (count++ === 0 ? null : await own.store(file)),
    });
    expect(parsed.attachments.map((a) => a.filename)).toEqual([
      "a.bin",
      "c.bin",
    ]);
    expect(parsed.truncated).toBe(true);
    // Cut, it could be one that storage refuses.
    expect(own.files.map((f) => f.type)).toEqual([type]);
    expect(parsed.attachments.map((a) => a.contentType)).toEqual([type, type]);
  });

  /**
   * A receiving body of valid JSON, `html` padded to `mib` MiB, streamed in
   * 1 MiB chunks with no length declared; `pulled` counts chunks read.
   */
  function streamedEmail(mib: number, headers?: HeadersInit) {
    const enc = new TextEncoder();
    const rest = Object.fromEntries(
      Object.entries(receivingEmail).filter(([k]) => k !== "html"),
    );
    // Everything but `html`, then `html` opened last: `…,"html":"`.
    const head = enc.encode(
      JSON.stringify({ ...rest, attachments: [], html: "" }).slice(0, -2),
    );
    const filler = enc.encode("a".repeat(MiB));
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled === 0) controller.enqueue(head);
        if (pulled < mib) controller.enqueue(filler);
        else {
          controller.enqueue(enc.encode('"}'));
          controller.close();
        }
        pulled += 1;
      },
    });
    return {
      response: new Response(stream, { headers }),
      pulled: () => pulled,
    };
  }

  // The error message, or "resolved": a huge parsed result is never printed.
  const outcome = () =>
    resendAdapter.fetchInbound(creds, notification, keep).then(
      () => "resolved",
      (e: Error) => e.message,
    );

  test("a receiving body over 10 MiB fails without being read whole", async () => {
    const big = streamedEmail(12);
    route({ [EMAIL_URL]: () => big.response });
    expect(await outcome()).toBe(
      "Resend inbound message exceeds the size limit",
    );
    expect(big.pulled()).toBeLessThanOrEqual(11);
    expect(fetchMock.mock.calls.map(([u]) => u)).toEqual([EMAIL_URL]);
  });

  test("a receiving body declaring a length over 10 MiB is not read", async () => {
    const big = streamedEmail(12, { "content-length": String(12 * MiB) });
    route({ [EMAIL_URL]: () => big.response });
    expect(await outcome()).toBe(
      "Resend inbound message exceeds the size limit",
    );
    expect(big.pulled()).toBeLessThanOrEqual(1);
  });

  test("a receiving body just under 10 MiB is read in full", async () => {
    const ok = streamedEmail(9);
    route({ [EMAIL_URL]: () => ok.response });
    const parsed = await resendAdapter.fetchInbound(creds, notification, keep);
    expect(parsed.html?.length).toBe(9 * MiB);
    expect(parsed.subject).toBe(receivingEmail.subject);
  });

  test("an untruncated fetch does not set truncated", async () => {
    route({
      "https://api.resend.com/emails/receiving/7f80fedd-dca4-4a01-a8c2-565f10d6cfc4":
        () => jsonResponse({ ...receivingEmail, attachments: [] }),
    });
    expect(
      (await resendAdapter.fetchInbound(creds, notification, keep)).truncated,
    ).toBeUndefined();
  });

  test("a failed fetch never mentions the key", async () => {
    route({
      "https://api.resend.com/emails/receiving/7f80fedd-dca4-4a01-a8c2-565f10d6cfc4":
        () => jsonResponse({ message: "nope" }, 404),
    });
    const err = await resendAdapter
      .fetchInbound(creds, notification, keep)
      .catch((e: Error) => e);
    expect((err as Error).message).toBe("Resend receiving fetch failed (404)");
  });
});

describe("timeouts", () => {
  afterEach(() => vi.restoreAllMocks());

  function hang() {
    const controller = new AbortController();
    const spy = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(controller.signal);
    fetchMock.mockImplementation(
      (_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "TimeoutError")),
          );
        }),
    );
    return { controller, spy };
  }

  test("send: 30 s, fixed retryable message", async () => {
    const { controller, spy } = hang();
    const pending = resendAdapter.send(creds, payload());
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    controller.abort();
    // No answer from Resend: it may have taken the message.
    expect(await pending).toEqual({
      ok: false,
      retryable: true,
      ambiguous: true,
      error: "Resend request failed",
    });
    expect(spy).toHaveBeenCalledWith(30_000);
  });

  test("receiving API fetch: 30 s, fixed message", async () => {
    const { controller, spy } = hang();
    const pending = resendAdapter
      .fetchInbound(
        creds,
        {
          providerId: "7f80fedd-dca4-4a01-a8c2-565f10d6cfc4",
          recipients: [],
          location: {
            kind: "resend",
            emailId: "7f80fedd-dca4-4a01-a8c2-565f10d6cfc4",
          },
        },
        keep,
      )
      .catch((e: Error) => e);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    controller.abort();
    expect(((await pending) as Error).message).toBe(
      "Resend receiving fetch failed",
    );
    expect(spy).toHaveBeenCalledWith(30_000);
  });

  test("attachment download: 60 s, fixed message", async () => {
    const controller = new AbortController();
    const spy = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(controller.signal);
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      url.startsWith(
        "https://api.resend.com/emails/receiving/7f80fedd-dca4-4a01-a8c2-565f10d6cfc4/att",
      )
        ? Promise.resolve(jsonResponse(receivingAttachment))
        : url ===
            "https://api.resend.com/emails/receiving/7f80fedd-dca4-4a01-a8c2-565f10d6cfc4"
          ? Promise.resolve(jsonResponse(receivingEmail))
          : new Promise((_r, reject) => {
              init?.signal?.addEventListener("abort", () =>
                reject(new DOMException("aborted", "TimeoutError")),
              );
            }),
    );
    const pending = resendAdapter
      .fetchInbound(
        creds,
        {
          providerId: "7f80fedd-dca4-4a01-a8c2-565f10d6cfc4",
          recipients: [],
          location: {
            kind: "resend",
            emailId: "7f80fedd-dca4-4a01-a8c2-565f10d6cfc4",
          },
        },
        keep,
      )
      .catch((e: Error) => e);
    await vi.waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([u]) => String(u).includes("cdn")),
      ).toBe(true),
    );
    controller.abort();
    expect(((await pending) as Error).message).toBe(
      "Resend attachment download failed",
    );
    expect(spy).toHaveBeenCalledWith(60_000);
  });
});
