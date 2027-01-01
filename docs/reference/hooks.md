# Hooks and callbacks

The five Convex functions of your own that the component calls. Each is an option of `Email`, given as a reference to an `internal` function of your app: [`credentials`](#credentials) is an action, and [`onInbound`](#oninbound), [`onInboundFailed`](#oninboundfailed), [`onEvent`](#onevent) and [`onUnsubscribe`](#onunsubscribe) are mutations. Construct `Email` as described in [Email client](email-client.md#email). Types are in [Types](types.md).

The component turns each reference into a function handle each time `send`, `forward`, `receiveRaw`, `handleWebhook` or the handler from `unsubscribeHandler` sends it the configuration (other methods use the configuration stored by the last of these), so the function must exist in your deployment when the component calls it. Declare a hook's `args` with the validator that matches its type ([`vInboundForApp`](types.md#inboundforapp), [`vInboundFailedForApp`](types.md#inboundfailedforapp), [`vEventForApp`](types.md#eventforapp) or [`vUnsubscribeForApp`](types.md#unsubscribeforapp)) rather than by hand: a validator written by hand has to list every field the component sends, and Convex refuses a call that has a field it does not list.

`onInbound`, `onEvent` and `onUnsubscribe` run on the component's `callbacks` Workpool, which also carries inbound processing. Each is enqueued once, in the transaction that caused it, and runs later in a transaction of its own. The component sets no retry for them. What a failed run leaves behind is part of each entry. `onInboundFailed` is not run on the pool: it is called in the transaction that ends the mail. Nor is `credentials`: the component calls it from inside its own actions, each time it needs a secret, and never stores or logs what it returns.

## `credentials`

```ts
type CredentialsOption = FunctionReference<
  "action",
  "internal",
  {
    provider: ProviderName | null;
    tenant: string | null;
    purpose: CredentialPurpose;
  },
  ResendCredentials | SesCredentials | UnsubscribeCredentials
>;
```

The action that returns the secrets for one use: a provider's API credentials, a webhook secret, or the secret that signs unsubscribe links. It is the only place the component gets secrets from. The option is required. `CredentialsOption` in the signature is a name for the option's type used in this reference; the package exports no type of that name.

**Parameters:** the action receives one argument object:

- `provider` ([`ProviderName`](types.md#providername) or `null`): the provider the secrets are for. It is `null` for the purpose `"unsubscribe"`, because the unsubscribe secret belongs to no provider and must keep working after a cutover from one provider to another.
- `tenant` (`string` or `null`): the tenant the use is for. It is `null` when there is none.
- `purpose` ([`CredentialPurpose`](types.md#credentialpurpose)): why the secrets are wanted. See Behaviour.

**Returns:** the credentials for the request, as one of:

- [`ResendCredentials`](types.md#resendcredentials) when `provider` is `"resend"`. Its `provider` field must be `"resend"`.
- [`SesCredentials`](types.md#sescredentials) when `provider` is `"ses"`. Its `provider` field must be `"ses"`.
- [`UnsubscribeCredentials`](types.md#unsubscribecredentials) when `purpose` is `"unsubscribe"`. Its `unsubscribeSecret` must be a string that is not empty.

**Errors:** a failure of your function is never shown as it is: whatever it throws is dropped, because its message may name a secret, and the component keeps only its own text. These messages are what the component stores or answers. They are not thrown to your code.

- `credentials callback failed`: your function threw. Where it ends up is under Behaviour.
- `credentials provider mismatch: expected`: the credentials returned for a provider have another `provider`. The stored message ends with the provider, as in `credentials provider mismatch: expected resend`. The webhook route answers `500` `verification error` for this.
- `unsubscribe credentials missing unsubscribeSecret`: the purpose is `"unsubscribe"` and the result has no `unsubscribeSecret` string, or an empty one, when a message that needs unsubscribe headers is delivered. The message ends `failed` at once, with no retry.

**Behaviour:**

- `"send"`: called by delivery, with the provider the message goes out on and the tenant of the message. A throw is retried with the rest of delivery (8 attempts in all, as described on the [Sending](sending.md) page), and then the message is `failed` with `credentials callback failed` as its `error`. A provider mismatch fails the message at once.
- `"fetchInbound"`: called when the component fetches a received message from Resend or SES, with that provider and the tenant of the notification. It is not called for [`receiveRaw`](inbound.md#receiveraw). A throw or a provider mismatch is a failed fetch: it is tried again after waits of 30 seconds, 2 minutes and 10 minutes (one after each failed attempt), and then the inbound row is `failed`, with `credentials callback failed` or the mismatch text as its `failure`. [`retryInbound`](inbound.md#retryinbound) runs it again.
- `"verifyWebhook"`: called for each webhook request, with the provider of the route and the tenant of the route, else the [`tenant`](email-client.md#tenant) option. A throw or a provider mismatch makes the route answer `500` `verification error`. See [`webhookHandler`](http-handlers.md#webhookhandler).
- `"unsubscribe"`: called with `provider: null`, both when a message with a `category` is delivered, to sign its link (tenant of the message), and when [`unsubscribeHandler`](http-handlers.md#unsubscribehandler) checks a token (the tenant named in the token, which only chooses the secret). A throw while signing is retried like `"send"`. A throw while checking makes the link invalid, so the handler answers `400` `invalid link` or redirects with `ok=0`.
- The component passes the tenant as given and uses what you return. Choose the credentials for each tenant in your own function, and throw for a tenant you do not know, as the example does.

**Example:**

```ts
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

**See also:** [`CredentialPurpose`](types.md#credentialpurpose), [`ResendCredentials`](types.md#resendcredentials), [`SesCredentials`](types.md#sescredentials), [`UnsubscribeCredentials`](types.md#unsubscribecredentials), [`webhookHandler`](http-handlers.md#webhookhandler), [`unsubscribe`](email-client.md#unsubscribe).

## `onInbound`

```ts
onInbound?: FunctionReference<"mutation", "internal", InboundForApp, { handled: boolean; note?: string }>;
```

The mutation that receives each inbound message once it is stored. It decides whether the message is handled. The option is optional.

**Parameters:** the mutation receives one argument, an [`InboundForApp`](types.md#inboundforapp): the message, its parsed bodies (or `bodyByReference`), attachments, verdicts, `threadId` and more. Declare `args: vInboundForApp`.

**Returns:** `{ handled: boolean; note?: string }`.

- `handled` (`boolean`): `true` marks the inbound row `handled`. `false`, or anything that is not `true`, leaves it `unhandled`, so it appears in [`listUnhandled`](inbound.md#listunhandled).
- `note` (`string`), optional. Kept on the row as its `appNote`, after any note the component already made, joined with `; ` and cut to 500 characters. It is kept whether `handled` is `true` or `false`.

**Errors:** the row ends `unhandled` in each of these, and the text is its `appNote`. These are not thrown to your code.

- `no onInbound handler configured`: the option is not set, so no call is made. If the component had a note of its own, it comes first, as in `<note>; no onInbound handler configured`.
- `handler was canceled`: the call was canceled before it finished.
- `how the onInbound call ended was never recorded: it may have done its work`: the call is over, but the step that records how it ended was lost. The component finds this out by itself, as a rule within two hours.

When your mutation throws, the row also ends `unhandled`, and its `appNote` is the error message, cut to its first line, with each `http://` or `https://` URL that has a query string (a `?`) replaced by `[url]`, and at most 500 characters long. A URL without a query string stays as written.

**Behaviour:**

- It is called once for each message that is stored: after the message is fetched, parsed and saved, and its state is `fetched`. A mail delivered to your addresses in separate deliveries is stored once for each delivery that reaches a new address, and `deliveredTo` then lists only the new ones; see [One mail, several deliveries](../inbound.md).
- It is not called for a message that repeats one already stored, with no new address in `deliveredTo`: that row is marked `handled` with the note `duplicate of a stored message with the same Message-ID`. Mail that only shares the Message-ID, or is verified better than the stored copy, is stored and delivered as a message of its own. It has the note `Message-ID reused by a different message`, unless the stored copy passed DMARC too: then that one is in `copies`. See [The same mail](../inbound.md).
- The other messages of the same mail are in `copies`, except those verified worse than this one that didn't pass DMARC. It is read in the hook's own transaction: when two deliveries are handled at the same moment, the one that commits last lists the other, and sees what your hook wrote for it. To act once on a mail, look for what you did for one of them, for this same customer, mailbox or thing: with several customers on one account-level route, `copies` can list a message that went to another customer. See [Acting once on a mail](../inbound.md).
- It runs on the `callbacks` Workpool, in a transaction of its own, and is not retried. A throw does not undo the stored message. Run [`retryInbound`](inbound.md#retryinbound) on the `unhandled` row to call the hook again with the stored message and nothing else.
- A retry can hand over a message for which the hook has done its work already, when how the call ended was never recorded. So look for what you stored under this `messageId` before you act, as the example does. `copies` doesn't help here: it names the other messages only.
- Resend inbound mail is fetched about once a second by default, so a burst reaches the hook at that pace. See [`inboundFetchRate`](email-client.md#inboundfetchrate).
- With `resend` among the providers and `onInbound` set, the `resend.ownDomains` option is required. See [`resend`](email-client.md#resend).
- `malformedHeaders: true` says that another program may have read other headers in the mail than you get, another `From` too. Don't take the sender for proved then, whatever `verdicts` says. It is absent when nothing was found, on mail stored before 0.3.0, and on mail from Resend, unless a `From` was too much for the limits. See [Malformed headers](../inbound.md).
- `mailId` and `citedIds` are the mail's own Message-ID and all that it cites, in one form that you can compare as strings. `citedSent` names each of your own messages among those, in this message's tenant, with what `parent` says. `citedIdsCut` and `citedSentCut` are set when something was left out. `ownSent` names your own message whose Message-ID the mail has as its own, as one that came back to you does; anyone can write that id. When several customers share mail without a tenant, both can name a message that you sent for another customer. See [What a mail answers](../inbound.md).
- `mailKey` is one string for each mail, the same for every delivery of it in a tenant. Keep it with your record of a mail, and look it up before you make another. A forged copy word for word has the same key, so look at `verdicts` too. See [One record for each mail](../inbound.md).
- `deliveredToCut: true` says that `deliveredTo` leaves out an address, past 500 or over 320 characters. Hold such a mail for a person if you file by address.
- The message can name Bcc'd addresses in `deliveredTo`. Show a tenant only its own mail.

**Since:** 0.1.5 for `deliveredTo` and `parent.threadId` in the message. A hook with a hand-written validator has to list both from that version. 0.3.0 for `verdicts.spam` and `verdicts.virus`: from then on a hand-written validator has to take both as optional fields of `verdicts`, or the hook refuses mail that carries them and its row ends `unhandled`. Use `args: vInboundForApp`, or add `spam` and `virus`, each `v.optional(v.union(v.literal("pass"), v.literal("fail"), v.literal("gray"), v.literal("processing_failed")))`. A hook that stores `verdicts` in a table with a schema must add them there too, and so must a function of yours that returns `verdicts` from [`get`](sending.md#get) under its own `returns` validator: without them it throws for every message that carries either. 0.3.0 for `copies` as well: a hand-written validator needs `copies: v.optional(v.array(v.string()))`, or the hook refuses a mail that was also delivered in another message, and its row ends `unhandled`. 0.3.0 for `malformedHeaders`: a hand-written validator needs `malformedHeaders: v.optional(v.literal(true))`, or the hook refuses each mail that carries it, and its row ends `unhandled`.

**0.3.0 also adds what a mail is and what it answers,** and **every mail carries `mailId` and `mailKey`**: a hook with a hand-written validator that lacks one of them refuses all mail, and each row ends `unhandled`. Add all eight, each optional. In each case without the field, the hook refuses the mail that carries it:

- `mailId: v.optional(v.string())`: every mail.
- `mailKey: v.optional(v.string())`: every mail.
- `citedIds: v.optional(v.array(v.string()))`: every mail that cites another, so nearly every answer.
- `citedSent: v.optional(v.array(v.object({ messageId: v.string(), threadId: v.string(), tags: v.record(v.string(), v.string()), senderWasRecipient: v.boolean() })))`: every mail that cites one of your messages.
- `citedIdsCut: v.optional(v.literal(true))`: a mail that cites more than is kept.
- `citedSentCut: v.optional(v.literal(true))`: a mail for which `citedSent` may not be complete.
- `ownSent: v.optional(v.object({ messageId: v.string(), threadId: v.string(), tags: v.record(v.string(), v.string()), senderWasRecipient: v.boolean() }))`: a mail with the Message-ID of one of your messages.
- `deliveredToCut: v.optional(v.literal(true))`: a mail delivered to an address that `deliveredTo` leaves out.

[`retryInbound`](inbound.md#retryinbound) hands such a mail over again once the hook takes the fields. A table with a schema that you store the whole message in needs them too.

**Example:**

```ts
/** Set as `onInbound`: file each message under its thread. */
export const fileInbound = internalMutation({
  args: vInboundForApp,
  handler: async (ctx, m): Promise<{ handled: boolean; note?: string }> => {
    if (m.verdicts.dmarc === "fail") {
      // Not handled: it stays in `listUnhandled` for a person to look at.
      return { handled: false, note: "DMARC failed" };
    }
    // A retry can hand over a message that is filed already.
    const filed = await ctx.db
      .query("mailbox")
      .withIndex("by_message", (q) => q.eq("messageId", m.messageId))
      .first();
    if (filed) return { handled: true };
    await ctx.db.insert("mailbox", {
      tenant: m.tenant,
      threadId: m.threadId,
      messageId: m.messageId,
      direction: "inbound",
      from: m.from.address,
      subject: m.subject,
      // HTML-only mail gets `text` derived from its HTML (`textFromHtml`).
      text: m.text,
      attachments: m.attachments.map(({ id, filename }) => ({ id, filename })),
      at: Date.now(),
    });
    return { handled: true };
  },
});
```

**See also:** [`InboundForApp`](types.md#inboundforapp), [`listUnhandled`](inbound.md#listunhandled), [`retryInbound`](inbound.md#retryinbound), [`receiveRaw`](inbound.md#receiveraw), [`purgeInbound`](inbound.md#purgeinbound).

## `onInboundFailed`

```ts
onInboundFailed?: FunctionReference<"mutation", "internal", InboundFailedForApp, null>;
```

The mutation that is told of each inbound mail that couldn't be taken in, so that somebody can look. [`onInbound`](#oninbound) is never called for such a mail, because there is no message to hand over. The option is optional: without it, nothing changes, and [`listUnhandled`](inbound.md#listunhandled) lists the mail either way.

**Parameters:** the mutation receives one argument, an [`InboundFailedForApp`](types.md#inboundfailedforapp): the row's `id` for [`retryInbound`](inbound.md#retryinbound), `provider`, `receivedAt`, `tries`, the reason in `failure`, and, when they are known, `tenant`, `providerId`, `source`, `mailId`, `from`, `deliveredTo` and `deliveredToCut`. Declare `args: vInboundFailedForApp`.

**Returns:** `null`. The value is not read.

**Behaviour:**

- It is called each time an inbound row ends `failed`: after the last of the tries that the component makes by itself, not after each of them. When you call `retryInbound` and the mail fails again, it is called again, with the same `id` and a higher `tries`.
- It is not called for a mail that is stored and that your `onInbound` doesn't handle, or throws for: that row is `unhandled`.
- It runs in the transaction in which the row becomes `failed`, so you are told exactly once for each time, and what it writes is there as soon as the row is `failed`. Keep it short: write a row, and schedule what takes longer, such as an alert, with `ctx.scheduler.runAfter`.
- It is only called for a mail that isn't stored. Until it has gone through, the row is still `received`.
- When others write to what it reads at the same moment, Convex runs it again, as any mutation. If that goes on for long, the component has it run later, until it goes through: you are told late, but of the first reason, and the mail isn't fetched again for it. So write a row for each mail rather than to one that all mails share, such as a counter.
- When it throws, what it wrote is undone, the row is `failed` all the same, and the component logs `onInboundFailed failed for inbound mail` with the row's id and the error. It isn't called again for that time.
- `from` is what the provider's notification says and proves nothing: no check of the sender has been stored for such a mail. `deliveredTo` can name Bcc'd addresses: show a tenant only its own.
- `tenant` is the one that the notification came with. A mail on an account-level route has none, even when it answers a tenant's message, because that is found out only when it is stored.
- The component reads the hook from the stored configuration. Rows that were `failed` before the option was set aren't replayed: read `listUnhandled` once for those.

**Since:** 0.3.0.

**Example:**

```ts
/** Your table: add it to `defineSchema` in `convex/schema.ts` as `mailProblems`. */
export const mailProblems = defineTable({
  inboundId: v.string(), // for `retryInbound`, once you know what was wrong
  tenant: v.optional(v.string()),
  from: v.optional(v.string()),
  deliveredTo: v.optional(v.array(v.string())),
  mailId: v.optional(v.string()),
  failure: v.string(),
  tries: v.number(),
  arrivedAs: v.optional(v.string()), // the message, once the mail is there
})
  .index("by_inbound", ["inboundId"])
  .index("by_mail", ["mailId"]);

/** Set as `onInboundFailed`: one open row for each mail that didn't arrive. */
export const onInboundFailed = internalMutation({
  args: vInboundFailedForApp,
  handler: async (ctx, m): Promise<null> => {
    const problem = {
      inboundId: m.id,
      tenant: m.tenant,
      from: m.from,
      deliveredTo: m.deliveredTo,
      mailId: m.mailId,
      failure: m.failure,
      tries: m.tries,
    };
    // A retry that fails again calls this again, with the same id.
    const row = await ctx.db
      .query("mailProblems")
      .withIndex("by_inbound", (q) => q.eq("inboundId", m.id))
      .unique();
    if (row) await ctx.db.replace(row._id, problem);
    else await ctx.db.insert("mailProblems", problem);
    return null;
  },
});

/** Set as `onInbound`: a mail that failed and is there now closes its row. */
export const fileAndClose = internalMutation({
  args: vInboundForApp,
  handler: async (ctx, m): Promise<{ handled: boolean }> => {
    if (m.mailId !== undefined) {
      const problems = await ctx.db
        .query("mailProblems")
        .withIndex("by_mail", (q) => q.eq("mailId", m.mailId))
        .take(100);
      for (const p of problems) {
        // The same mail to another tenant or address is another row.
        const isHere =
          (p.tenant === undefined || p.tenant === m.tenant) &&
          (!p.deliveredTo ||
            p.deliveredTo.some((a) => m.deliveredTo?.includes(a)));
        if (isHere) await ctx.db.patch(p._id, { arrivedAs: m.messageId });
      }
    }
    // File the mail here, as in the example of `onInbound`.
    return { handled: true };
  },
});
```

A row is open while it has no `arrivedAs`. Some are never closed in this way: one without a `mailId`, because nobody said what the mail's Message-ID was, and one whose mail turns out to be a repeat of a stored message, for which `onInbound` isn't called. To find out about those, call [`retryInbound`](inbound.md#retryinbound) with the row's `inboundId`, and go by what it returns:

- **`acted` is `false` and `state` is `handled` or `fetched`:** the mail was taken in, so close the row.
- **`acted` is `true` and `state` is `unhandled`:** it was taken in too, and `onInbound` is called for it again.
- **`state` is `received`:** it is still being tried, which can take a quarter of an hour, and some hours when a try was [lost](../inbound.md). Ask again later.
- **`acted` is `true` and `state` is `failed`:** it hadn't arrived, and is tried again now.
- **It throws `no such inbound message`:** `cleanup` has removed the row, which it does only with one that is `handled`.

Don't take a mail for taken in because `listUnhandled` doesn't list it: it leaves out a row that `retryInbound` has put back in the queue until the tries are over, and one that you purged. `retryInbound` says `handled` of a purged one too, so close your row where you call [`purgeInbound`](inbound.md#purgeinbound).

Anyone who knows a Message-ID can write a mail with it, so the example says which message it was closed for and deletes nothing.

**See also:** [`InboundFailedForApp`](types.md#inboundfailedforapp), [`listUnhandled`](inbound.md#listunhandled), [`retryInbound`](inbound.md#retryinbound), [`onInbound`](#oninbound).

## `onEvent`

```ts
onEvent?: FunctionReference<"mutation", "internal", EventForApp, null>;
```

The mutation that receives each delivery event of a message the component sent. Use it to copy events into your own tables. The option is optional.

**Parameters:** the mutation receives one argument, an [`EventForApp`](types.md#eventforapp): `messageId`, the event `type`, `bounceType` for a bounce, `at`, the message's `tags` and `recipients`, the message's addresses the event is for (absent when the provider doesn't say which of several recipients it was, or names only addresses the message didn't go to). It carries no tenant. Declare `args: vEventForApp`.

**Returns:** `null`. The value is not read.

**Behaviour:**

- It is called after a provider webhook has been verified and the event stored, once for each event that matches a message and is new to the component. An event that repeats an event already stored (same provider event id in the same tenant) is skipped and does not call it again.
- An event for a message the component does not know yet is stored as an orphan and calls nothing. If it was early, because the send had not recorded its provider id, it is applied when the id is recorded, and the hook is called then. See [`webhookHandler`](http-handlers.md#webhookhandler).
- The message's status moves only to a later one, so an event that arrives out of order never undoes a later state. The hook is called for the event either way.
- A hard bounce or a complaint adds a [suppression](suppressions-and-unsubscribes.md#suppressions) for each address in `recipients`, in the same transaction, before the hook runs. When `recipients` is absent it suppresses nothing; the event, the status and the hook are unchanged.
- It runs on the `callbacks` Workpool, in a transaction of its own, and is not retried. When it throws, the event, the status and any suppression stay as stored, and nothing about the failure is recorded on the message.
- An event for a message your own tables do not track is still delivered: skip it, as the example does.

**Since:** 0.2.0 for `recipients`. **Upgrading from 0.1.x:** any event can now carry `recipients` (on SES most events do, on any message; on Resend those of a message with one recipient), and Convex refuses a call with a field the hook's validator does not list, so a hook whose `args` were written by hand stops receiving those events. Use `args: vEventForApp`, or add the optional `recipients` field (`recipients: v.optional(v.array(v.string()))`). A handler that stores or passes on the whole event (for example `{ ...e }` into a table with a schema, or `e` to a function with its own validator) must add `recipients` there too, or pick the fields it keeps.

**Example:**

```ts
/** Set as `onEvent`: copies each event of an audited message. */
export const recordEvent = internalMutation({
  args: vEventForApp, // { messageId, type, bounceType?, at, tags, recipients? }
  handler: async (ctx, e): Promise<null> => {
    const sent = await ctx.db
      .query("auditedMessages")
      .withIndex("by_message", (q) => q.eq("messageId", e.messageId))
      .unique();
    // Not a message you audit (another part of your app sent it): skip it.
    if (!sent) return null;
    await ctx.db.insert("auditEvents", {
      tenant: sent.tenant, // from your row: the event has none
      messageId: e.messageId,
      type: e.type,
      bounceType: e.bounceType,
      at: e.at,
    });
    return null;
  },
});
```

**See also:** [`EventForApp`](types.md#eventforapp), [`EventType`](types.md#eventtype), [`webhookHandler`](http-handlers.md#webhookhandler), [`get`](sending.md#get).

## `onUnsubscribe`

```ts
onUnsubscribe?: FunctionReference<"mutation", "internal", UnsubscribeForApp, null>;
```

The mutation that runs when a recipient's one-click unsubscribe stores a new opt-out, so a preference you keep yourself can follow. The option is optional.

**Parameters:** the mutation receives one argument, an [`UnsubscribeForApp`](types.md#unsubscribeforapp): `tenant` when there is one, `address` (normalized, as stored), `category` and `at` (when the opt-out was stored, in epoch milliseconds). Declare `args: vUnsubscribeForApp`.

**Returns:** `null`. The value is not read.

**Behaviour:**

- It is called when a `POST` to [`unsubscribeHandler`](http-handlers.md#unsubscribehandler) with a valid token stores a row that was not there. The `tenant` is the verified tenant of the token.
- It is not called for a repeat `POST` of the same address and category, for a `GET`, for an invalid link, or for [`unsubscribes.set`](suppressions-and-unsubscribes.md#unsubscribesset). It is not called for opt-outs stored before the option was set, and they are not replayed.
- It runs on the `callbacks` Workpool, in a transaction of its own, and is not retried. When it throws, the opt-out stays stored and the handler still answers `200` `ok`.
- The component reads the hook from the stored configuration, which it saves from the options your `Email` sends once a token has verified.

**Since:** 0.1.4.

**Example:**

```ts
/** Set as `onUnsubscribe`: a one-click opt-out switches the preference off. */
export const onUnsubscribe = internalMutation({
  args: vUnsubscribeForApp, // { tenant?, address, category, at }
  handler: async (ctx, { address, category }): Promise<null> => {
    if (category !== "newsletter") return null;
    const row = await ctx.db
      .query("notificationPreferences")
      .withIndex("by_address", (q) => q.eq("address", address))
      .unique();
    if (row) await ctx.db.patch(row._id, { newsletter: false });
    else
      await ctx.db.insert("notificationPreferences", {
        address,
        newsletter: false,
      });
    return null;
  },
});
```

**See also:** [`UnsubscribeForApp`](types.md#unsubscribeforapp), [`unsubscribeHandler`](http-handlers.md#unsubscribehandler), [`unsubscribes.set`](suppressions-and-unsubscribes.md#unsubscribesset), [`unsubscribe`](email-client.md#unsubscribe).
