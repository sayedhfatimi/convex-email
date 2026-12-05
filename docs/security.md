# Credentials and the security model

This page explains how credentials reach the component and what the component keeps and does not keep.

The [`credentials`](reference/hooks.md#credentials) callback is an `internalAction` of yours. The component calls it with `{ provider, tenant, purpose }` every time it needs a secret (`send`, `fetchInbound`, `verifyWebhook`, `unsubscribe`), uses the result in memory, and discards it. No API key, AWS secret, webhook secret or unsubscribe secret is written to a table, a log line or an error message. What the component stores is a function handle for your callback (a reference, not a secret).

For one set of credentials from environment variables, see `email.ts` in [What your app writes](what-your-app-writes.md). For per-tenant secrets, look them up by tenant:

```ts
type TenantSecrets = {
  resendApiKey: string;
  resendWebhookSecret: string;
  unsubscribeSecret: string;
};

/** Replace the body with a lookup in your own (encrypted) table. */
export const tenantSecrets = internalQuery({
  args: { tenant: v.string() },
  handler: async (_ctx, { tenant }): Promise<TenantSecrets | null> => {
    const all: Record<string, TenantSecrets> = JSON.parse(
      process.env.TENANT_SECRETS ?? "{}",
    );
    return all[tenant] ?? null;
  },
});

export const tenantCredentials = internalAction({
  args: {
    provider: v.union(vProviderName, v.null()),
    tenant: v.union(v.string(), v.null()),
    purpose: vCredentialPurpose,
  },
  handler: async (
    ctx,
    args: {
      provider: ProviderName | null;
      tenant: string | null;
      purpose: CredentialPurpose;
    },
  ): Promise<ResendCredentials | SesCredentials | UnsubscribeCredentials> => {
    if (args.tenant === null) throw new Error("a tenant is required");
    const secrets: TenantSecrets | null = await ctx.runQuery(
      internal.readmeExamples.tenantSecrets,
      { tenant: args.tenant },
    );
    if (!secrets) throw new Error("unknown tenant");
    if (args.purpose === "unsubscribe") {
      return { unsubscribeSecret: secrets.unsubscribeSecret };
    }
    if (args.provider === "resend") {
      return {
        provider: "resend",
        apiKey: secrets.resendApiKey,
        webhookSecret: secrets.resendWebhookSecret,
      };
    }
    throw new Error("unsupported provider");
  },
});
```

Throw for a tenant you do not know: a message whose credentials cannot be fetched is recorded as `failed`, and a webhook for it gets a 500 and is not stored (the provider retries it).

**Your app authorises reads.** The component has no notion of users. [`status`](reference/sending.md#status), [`get`](reference/sending.md#get), [`inboundBody`](reference/inbound.md#inboundbody) and [`attachmentUrl`](reference/sending.md#attachmenturl) take bare ids, so anything you expose to a client must first check that the id belongs to the caller (and tenant) in your own tables. Take the id of your own row, as `rowOfCaller` does, not a message id:

```ts
/** A message's status, reached through the caller's own row for it. */
export const myMessageStatus = query({
  args: { rowId: v.id("mailbox") },
  handler: async (ctx, { rowId }): Promise<string | null> => {
    // Never a bare message id from the client: your row names the message.
    const row = await rowOfCaller(ctx, rowId);
    return await mail.status(ctx, row.messageId);
  },
});
```

Other rules the component keeps for you: it never reads `process.env`, never reads `ctx.auth`, and defines no HTTP routes of its own.
