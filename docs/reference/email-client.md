# Email client

The `Email` class and the options you construct it with. Import it with `import { Email } from "@sayedhfatimi/convex-email"`.

## `Email`

```ts
new (component: ComponentApi, options: EmailOptions): Email;
```

Construct one `Email` per deployment, usually at module level in a file of your Convex functions. The constructor does not call Convex and needs no `ctx`; it checks the options and stores both arguments as the public properties `component` and `options`. The methods take the `ctx` listed for each of them.

**Parameters:**

- `component` (`ComponentApi`), required. The mounted component, `components.<name>` from your generated `api` file, where `<name>` is the name you mounted it under. See [`convex.config`](mounting.md#convexconfig) and [`ComponentApi`](mounting.md#componentapi).
- `options` (`EmailOptions`), required. See [Constructor options](#constructor-options).

**Returns:** an `Email`.

**Errors:** the constructor throws an `Error` for each of these.

- `is not among the configured providers`: `sendVia` is not in `providers`. The message reads `sendVia "<sendVia>" is not among the configured providers`.
- `resend.ownDomains is required when "resend" is a provider and onInbound is set: without it every Resend inbound message is ignored`: `providers` includes `"resend"`, `onInbound` is set, and `resend.ownDomains` is missing or has no domain left after its entries are trimmed.
- `inboundFetchRate: unknown provider`: `inboundFetchRate` has a key other than `resend` or `ses`. The message reads `inboundFetchRate: unknown provider "<key>" (expected "resend" or "ses")`.
- `must be a finite number above 0`: a `perSecond` in `inboundFetchRate` is not a finite number greater than 0. The message reads `inboundFetchRate.<provider>.perSecond must be a finite number above 0`.
- `must be a whole number of at least 1`: a `burst` in `inboundFetchRate` is not a whole number of at least 1. The message reads `inboundFetchRate.<provider>.burst must be a whole number of at least 1`.

**Behaviour:**

- Five calls send the options to the component as its runtime configuration, which the component stores: `send`, `forward`, `receiveRaw`, `handleWebhook` (and so the handler from `webhookHandler`) and the handler from `unsubscribeHandler`. The other methods send none: they use the configuration stored by the last of those five calls, or none if no such call has run yet. A changed option, such as `testMode` or a hook, therefore takes effect once one of the five has run. The configuration never carries credentials: the component asks your `credentials` function for them when it needs them.
- Function references such as `credentials` and `onInbound` are turned into function handles each time one of those five calls sends the configuration, from the `ctx` that call receives.

**See also:** [What your app writes](../what-your-app-writes.md), [Get started](../get-started/README.md).

## `component`

```ts
public component: ComponentApi,
```

The first constructor argument, kept as a public property. The methods of `Email` call the component's functions through it.

## `options`

```ts
public options: EmailOptions,
```

The second constructor argument, kept as a public property. The `tenant` option is read from it each time a method is called without its own `tenant`.

## Constructor options

`EmailOptions` has these keys. `providers`, `sendVia` and `credentials` are required; every other key is optional.

Five options take a Convex function of your own and have their entries in [Hooks and callbacks](hooks.md):

- [`credentials`](hooks.md#credentials): the action that returns provider credentials and the unsubscribe secret.
- [`onInbound`](hooks.md#oninbound): the mutation that receives each inbound message.
- [`onInboundFailed`](hooks.md#oninboundfailed): the mutation that is told of each inbound mail that couldn't be taken in.
- [`onEvent`](hooks.md#onevent): the mutation that receives each delivery event.
- [`onUnsubscribe`](hooks.md#onunsubscribe): the mutation that runs when a one-click unsubscribe stores a new opt-out.

### `providers`

```ts
providers: ProviderName[];
```

Every provider this deployment talks to: `"resend"`, `"ses"` or both.

- Required, no default.
- `sendVia` must be one of them, or the constructor throws.

**See also:** [`ProviderName`](types.md#providername).

### `sendVia`

```ts
sendVia: ProviderName;
```

The provider new mail goes out on. It does not limit receiving: every webhook route you mount with [`webhookHandler`](http-handlers.md#webhookhandler) receives its provider's mail and events whatever `sendVia` says. So you can send on one provider while the other receives ([Send on one provider, receive on another](../providers/split-sending-and-receiving.md)), or change it to move sending from one provider to the other ([Moving from Resend to SES](../providers/resend-to-ses.md)).

- Required, no default.
- It must be in `providers`. The component checks this again when a message is queued and throws the same `is not among the configured providers` message.
- A message keeps the provider it was queued on. A change to `sendVia` applies to messages queued after it; a message already queued, and a `failed` one queued again by `retrySend`, is delivered by its own provider.

### `testMode`

```ts
testMode?: boolean;
```

Whether only allowlisted recipients are really sent to.

- Default `true`. Leaving it out turns test mode on.
- With test mode on, a message whose recipients (To, Cc and Bcc, after suppressed and unsubscribed ones are dropped) are not all in `testAllowlist` gets the status `test` and is not sent. With test mode off, nothing is held back.
- `retrySend` applies the test-mode check again from the stored configuration.

**See also:** [`testAllowlist`](#testallowlist), [Test mode](../get-started/test-mode.md).

### `testAllowlist`

```ts
testAllowlist?: string[];
```

The addresses test mode lets through.

- Default `[]`, so with the default `testMode` nothing is sent.
- Each entry is reduced to the bare, lower-cased address before it is compared with a recipient. It has no effect when `testMode` is `false`.

**See also:** [`testMode`](#testmode).

### `tenant`

```ts
tenant?: string;
```

The default tenant for calls that do not pass one.

- No default: without it, a call that omits `tenant` has none.
- Used by `send`, `forward`, `storeAttachment`, `registerUpload`, `suppressions.*`, `unsubscribes.*`, `listUnhandled`, `purgeInbound`, `purgeMessage`, `receiveRaw`, and for a provider webhook request that carries no tenant. A `tenant` passed to a call wins.

**See also:** [Tenants](../tenants.md).

### `resend`

```ts
resend?: { ownDomains: string[] };
```

Settings for the Resend adapter.

- No default. Without it the Resend adapter has no own domains.
- `ownDomains` (`string[]`): the domains you receive mail at. Each entry is trimmed, a leading `@` is removed, it is lower-cased, and an empty one is dropped.
- A Resend inbound notification is accepted only when its `to`, `cc`, `bcc` or `received_for` names an address at one of these domains, and the `deliveredTo` of the message keeps only addresses at them. Mail for other domains on the same Resend account is ignored.
- The constructor throws when `providers` includes `"resend"`, `onInbound` is set and no domain is left in `ownDomains`.
- With no domain in `ownDomains` and no constructor error (`"resend"` not in `providers`, or no `onInbound`), a Resend route still applies delivery events (while your `credentials` callback returns its `webhookSecret`), but drops every inbound message and logs an error with `console.error` that names the fix. Mail for other domains, with `ownDomains` set, is ignored without a log.

**See also:** [`onInbound`](hooks.md#oninbound), [`InboundForApp`](types.md#inboundforapp).

### `unsubscribe`

```ts
unsubscribe?: { url: string; mailto?: string };
```

The unsubscribe link put into mail that has a `category`.

- No default.
- `url` (`string`), required inside the object: the page that receives the unsubscribe link. The component adds a signed token as the query parameter `t`.
- `mailto` (`string`), optional: an address added to the `List-Unsubscribe` header as `<mailto:...>`.
- With it set, a message sent with a `category` carries `List-Unsubscribe` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` headers, and must have exactly one recipient across To, Cc and Bcc. The token is signed with the `unsubscribeSecret` your `credentials` function returns for the purpose `"unsubscribe"`.
- Without it, a message with a `category` gets no unsubscribe headers, and a `bulk` message with a `category` is refused with `a bulk message with a category needs an unsubscribe configuration`.

**See also:** [`unsubscribeHandler`](http-handlers.md#unsubscribehandler), [`credentials`](hooks.md#credentials), [`send`](sending.md#send).

### `keepRawMime`

```ts
keepRawMime?: boolean;
```

Whether the raw message handed to `receiveRaw` is kept after it is processed.

- Default `false`: `receiveRaw` stores the bytes, reads them back to process the message, and deletes them afterwards.
- With `true` the file is kept until `cleanup`, `purgeInbound` or `purgeMessage` removes it.
- It applies to `receiveRaw` only. Mail that arrives through a provider is not stored raw.

**See also:** [`receiveRaw`](inbound.md#receiveraw), [`cleanup`](housekeeping.md#cleanup).

### `messageIdDomain`

```ts
messageIdDomain?: string;
```

The domain of the `Message-ID` the component generates for outbound mail.

- Default: the domain of the message's `from` address.
- A send throws `no domain for the Message-ID` when this is unset and `from` has no domain.

### `trustedAuthServIds`

```ts
trustedAuthServIds?: string[];
```

The `Authentication-Results` authserv-ids to trust for inbound verdicts.

- No default: with none, no verdicts are read from headers.
- Each entry is trimmed and lower-cased. Only the topmost `Authentication-Results` header counts, and only when its first token, the authserv-id, matches an entry. A forged header further down is never read.
- Used only when the provider gave no SPF, DKIM or DMARC verdict for the message and no `verdicts` were passed to `receiveRaw`.

**See also:** [`receiveRaw`](inbound.md#receiveraw), [`InboundForApp`](types.md#inboundforapp).

### `inboundFetchRate`

```ts
inboundFetchRate?: { resend?: FetchRate | false; ses?: FetchRate | false };
```

How fast inbound mail is fetched from each provider. `FetchRate` is `{ perSecond: number; burst?: number }`.

- Default per provider: Resend `{ perSecond: 1 }` (a `burst` of 1), SES none. A provider you leave out keeps its default.
- `false` for a provider turns its limit off.
- `perSecond` (`number`): fetches a second on average. It must be a finite number greater than 0.
- `burst` (`number`), default 1: how many fetches may start together. It must be a whole number of at least 1.
- Fetches past the budget wait for their slot; none are dropped. `receiveRaw` is never limited.
- The constructor throws for a key other than `resend` and `ses`, a `perSecond` that is not a finite number greater than 0 and a `burst` that is not a whole number of at least 1.

**Since:** 0.1.6.

**See also:** [`FetchRate`](types.md#fetchrate).
