# HTTP handlers

The routes that connect the outside world to the component: provider webhooks, and the unsubscribe link in mail you send. [`webhookHandler`](#webhookhandler) and [`unsubscribeHandler`](#unsubscribehandler) return an HTTP action to mount in `convex/http.ts`; [`handleWebhook`](#handlewebhook) is the same webhook handling for an `httpAction` of your own. Every method here is on `Email`; construct it as described in [Email client](email-client.md#email). Types are in [Types](types.md).

The handlers answer in plain text with the header `content-type: text/plain; charset=utf-8`, except where an entry says otherwise. They do not authenticate the caller as one of your users: a webhook is checked with the provider's signature using credentials from your [`credentials`](hooks.md#credentials) function, and an unsubscribe link is checked with a signed token. A route that is not mounted does not exist, so mount exactly the methods and paths you want.

## `webhookHandler`

```ts
webhookHandler(provider: ProviderName, opts?: { tenantPathPrefix?: string }): PublicHttpAction;
```

Return an HTTP action that receives one provider's webhooks: delivery events and, for inbound mail, notifications. Mount it with `http.route` for the `POST` method. It needs no `ctx`; the action it returns uses the `ctx` Convex gives an HTTP action.

**Parameters:**

- `provider` ([`ProviderName`](types.md#providername)), required. The provider whose webhooks this route receives, `"resend"` or `"ses"`. Mount one route for each provider you use; both stay mounted during a cutover, and while one provider sends and the other receives.
- `opts` (`{ tenantPathPrefix?: string }`), optional. Defaults to `{}`.
  - `tenantPathPrefix` (`string`), optional. The route's own `pathPrefix`, for example `"/email/webhook/ses/"`. With it, exactly one path segment after the prefix is the tenant of the request. Without it, the request has no tenant of its own and uses the [`tenant`](email-client.md#tenant) option, if any.

**Returns:** a `PublicHttpAction`. For each request it answers with a status and a body:

- `200` `ok`: the request was verified and its events and inbound notifications were stored.
- The status the adapter gives, with the body `ok`: a request that was verified and needs nothing stored. This is an SES subscription confirmation or an SNS unsubscribe confirmation, which the adapter handles itself (the unsubscribe confirmation is only acknowledged, never fetched).
- `400` `rejected`: the provider adapter's check of the request failed, with a bad-request result.
- `401` `rejected`: the provider adapter's check of the request failed, with an unauthorized result.
- `400` `invalid tenant`: `tenantPathPrefix` is set and the path does not hold exactly one tenant segment. The segment is empty, has a `/` in it, is not valid percent-encoding, or after decoding does not match `[A-Za-z0-9._~-]` with a length of 1 to 128. The request is not verified or stored.
- `500` `verification error`: the request could not be verified: your `credentials` function threw, it returned credentials for another provider, or the adapter threw while verifying.
- `500` `webhook parse error`: the request was verified but the adapter could not read its payload.
- `500` `webhook error`: any other failure while handling the request, for example a failure while storing it. The cause is not put in the response, because it may name a credential.

**Errors:** the call throws an `Error` when it is made, not for a request.

- `tenantPathPrefix must start and end with /`: `tenantPathPrefix` is set and does not both start and end with `/`.

**Behaviour:**

- The tenant of a request is the one in the path when `tenantPathPrefix` is set, else the `tenant` option. It is never read from the payload: the request is verified with that tenant's credentials, and the same tenant owns the events and inbound mail it stores.
- `tenantPathPrefix` must be the `pathPrefix` of the route you mount it on, with the route's method `POST`. A route with `path` instead of `pathPrefix` has no tenant segment.
- When the request has no tenant, your `credentials` function is called with `tenant: null`.
- The handler calls [`handleWebhook`](#handlewebhook) once the tenant is known, so the statuses and bodies of that entry apply as well.

**Example:**

```ts
// Each tenant's own Resend account posts to /email/webhook/resend/<tenant>.
http.route({
  pathPrefix: "/email/webhook/resend/",
  method: "POST",
  handler: mail.webhookHandler("resend", {
    tenantPathPrefix: "/email/webhook/resend/",
  }),
});
```

**See also:** [`handleWebhook`](#handlewebhook), [`credentials`](hooks.md#credentials), [`onEvent`](hooks.md#onevent), [`onInbound`](hooks.md#oninbound), [`tenant`](email-client.md#tenant).

## `handleWebhook`

```ts
handleWebhook(ctx: ActionCtx, request: Request, provider: ProviderName, opts?: { tenant?: string }): Promise<Response>;
```

Handle one provider webhook request: what [`webhookHandler`](#webhookhandler) does once it has resolved the tenant. Call it from your own `httpAction` to filter or route requests first. It needs an action `ctx`, which an `httpAction` has.

**Parameters:**

- `ctx` (`ActionCtx`), required. The `ctx` of an HTTP action.
- `request` (`Request`), required. The incoming request, unread. Its headers and its body text are passed to the component.
- `provider` ([`ProviderName`](types.md#providername)), required. The provider the request is from.
- `opts` (`{ tenant?: string }`), optional. Defaults to `{}`.
  - `tenant` (`string`), optional. The tenant whose credentials verify the request. Defaults to the [`tenant`](email-client.md#tenant) option. It is used as given: only `webhookHandler` checks a tenant taken from a path.

**Returns:** `Promise<Response>`. It never rejects: a failure becomes a `500` response. The statuses and bodies are the ones listed under [`webhookHandler`](#webhookhandler), except `invalid tenant`, which only `webhookHandler` sends.

**Behaviour:**

- A body can be read only once. Read the body for your own check from `request.clone()`, and pass the original `request` on, unread.
- Anything you read from the body before this call is not verified. Use it to drop a request, never to trust one.
- A request you answer yourself never reaches the component, so nothing is stored for it.
- It stores the component's runtime configuration only after a request has verified and parsed, so a forged request writes nothing.

**Since:** 0.1.2.

**Example:**

```ts
/**
 * Mount it with `http.route({ path: "/email/webhook/resend", method: "POST", handler: filteredResendWebhook })`.
 * The body is not verified yet, so use it only to drop requests, never to trust one.
 */
export const filteredResendWebhook = httpAction(async (ctx, request) => {
  // Read the body for your own check from a clone: a body can be read once.
  // A body that is not JSON, or is `null`, is dropped rather than a 500.
  const event: unknown = await request
    .clone()
    .json()
    .catch(() => null);
  const data = (event as { data?: Record<string, unknown> } | null)?.data;
  // Your sending domains and your `ownDomains` (receiving domains).
  const myDomains = ["example.com"];
  const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : [x]);
  // `Name <a@b>` or `a@b`; the domain must match exactly (not `evil-example.com`).
  const atMyDomain = (a: unknown) => {
    if (typeof a !== "string") return false;
    const addr = (/<([^<>]*)>\s*$/.exec(a)?.[1] ?? a).trim().toLowerCase();
    return myDomains.some((d) => addr.endsWith(`@${d}`));
  };
  // Sent, delivered, bounced and complained events name you in `from`; inbound
  // mail names you in `to`, `cc`, `bcc` or `received_for` (the adapter
  // accepts all four).
  const fields = [
    data?.from,
    data?.to,
    data?.cc,
    data?.bcc,
    data?.received_for,
  ];
  const mine = fields.flatMap(list).some(atMyDomain);
  if (!mine) return new Response("ignored", { status: 200 });
  return await mail.handleWebhook(ctx, request, "resend");
});
```

**See also:** [`webhookHandler`](#webhookhandler), [`credentials`](hooks.md#credentials).

## `unsubscribeHandler`

```ts
unsubscribeHandler(opts?: { redirectTo?: string }): PublicHttpAction;
```

Return an HTTP action for the unsubscribe link in your mail. Mount it for both `GET` and `POST` on the path of your [`unsubscribe`](email-client.md#unsubscribe) option's `url`. A `POST` records the unsubscribe; a `GET` only checks the link and then shows or redirects to a confirmation. It needs no `ctx`.

**Parameters:**

- `opts` (`{ redirectTo?: string }`), optional. Defaults to `{}`.
  - `redirectTo` (`string`), optional. Where a `GET` is redirected to, usually a page of your own app. With it, a `GET` answers with a redirect; without it, the handler serves its own confirmation page. It is used as given: write an absolute URL of a page you control. A `#fragment` in it is kept.

**Returns:** a `PublicHttpAction`. The answer depends on the method.

The token comes from the query parameter `t`. A `POST` that has none may carry it as the form field `t` in a body of type `application/x-www-form-urlencoded` (a body over 4096 characters is not read). A token that is missing, empty, longer than 2048 characters, malformed, signed for another secret or not accepted by the component makes the link invalid. A link is also invalid when your `credentials` function throws for the `unsubscribe` purpose.

- `POST` with a valid link: `200` `ok`. The unsubscribe is stored for the address and category in the token.
- `POST` with an invalid link: `400` `invalid link`. `redirectTo` is not used for a `POST`.
- `GET` with `redirectTo` set: `302`, with the headers `location`, `referrer-policy: no-referrer` and `cache-control: no-store` and no body. `location` is `redirectTo` with a query added (after `&` when `redirectTo` already has a `?`, else after `?`) and the fragment of `redirectTo` kept at the end. The query is `ok=1&category=<category>&t=<token>` for a valid link, with the category and the token percent-encoded, and `ok=0` for an invalid one.
- `GET` without `redirectTo` and with a valid link: `200`, with the headers `content-type: text/html; charset=utf-8`, `referrer-policy: no-referrer` and `cache-control: no-store`. The body is a page with one `Confirm unsubscribe` button, a form that `POST`s the token as the field `t` to the path the request came to.
- `GET` without `redirectTo` and with an invalid link: `400` `invalid link`.
- Any other method: `405` `method not allowed`, with the header `allow: GET, POST`.

**Behaviour:**

- A `GET` never stores anything. Mail scanners and link previews fetch links with `GET`, so the unsubscribe is stored only when your page, or the confirmation page of this handler, sends a `POST` with the token.
- With `redirectTo`, your page receives `t` and must `POST` it back to this route to complete the unsubscribe. A `POST` is accepted with the token in the query, which is the RFC 8058 one-click form, and with the form field `t`.
- The token is signed with the `unsubscribeSecret` that your `credentials` function returns for the purpose `unsubscribe`, with no provider. The tenant in the token only chooses which secret is asked for; the address, category and tenant that are stored come from the verified token.
- A new unsubscribe, one that was not stored before, calls [`onUnsubscribe`](hooks.md#onunsubscribe) if you set it. A repeat `POST`, a `GET` and an invalid link do not.

**See also:** [`unsubscribe`](email-client.md#unsubscribe), [`credentials`](hooks.md#credentials), [`onUnsubscribe`](hooks.md#onunsubscribe), [`unsubscribes.set`](suppressions-and-unsubscribes.md#unsubscribesset).
