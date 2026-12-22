# Suppressions and unsubscribes

Read and change the two lists that decide who a message is not sent to. Both are members of `Email`: `mail.suppressions` and `mail.unsubscribes`. Construct `Email` as described in [Email client](email-client.md#email). Types are in [Types](types.md).

A suppression blocks an address for every message in a tenant. The component adds one itself when a provider reports a hard bounce or a complaint, for the addresses the event is for (see [`onEvent`](hooks.md#onevent)), and you can add one by hand. An unsubscribe blocks an address for one `category` only. A recipient creates one through the one-click link served by [`unsubscribeHandler`](http-handlers.md#unsubscribehandler), and you can set one with `unsubscribes.set`. [`send`](sending.md#send) drops suppressed recipients, and recipients who unsubscribed from the message's `category`, before it queues the message.

Both lists are per tenant. Every method takes an optional `tenant` that defaults to the [`tenant`](email-client.md#tenant) option; with neither, the call reads and writes the rows that have no tenant, and sees no row of any tenant. Addresses are normalized before they are stored or looked up: the display name and angle brackets are removed and the address is lower-cased, so `Ann <A@X.io>` and `a@x.io` are the same address. An address that cannot be read is stored as an empty string.

The component cannot tell who is calling. Decide in your own function who may read or change these lists, and take addresses from your own data rather than from client arguments.

## `suppressions`

`mail.suppressions` is an object with three methods: [`suppressions.list`](#suppressionslist), [`suppressions.add`](#suppressionsadd) and [`suppressions.remove`](#suppressionsremove). A suppression has a `reason`: `"hard_bounce"` or `"complaint"` when the component added it from a delivery event, `"manual"` when it came from `suppressions.add`.

**See also:** [`unsubscribes`](#unsubscribes), [`send`](sending.md#send), [`onEvent`](hooks.md#onevent).

### `suppressions.list`

```ts
list(ctx: QueryCtx | MutationCtx | ActionCtx, a: { tenant?: string; paginationOpts: PaginationOptions }): Promise<FunctionReturnType<ComponentApi["suppression"]["list"]>>;
```

List the suppressions of one tenant, one page at a time. It works from a query, a mutation or an action.

**Parameters:**

- `ctx` (`QueryCtx | MutationCtx | ActionCtx`), required.
- `a` (object), required:
  - `tenant` (`string`), optional. Defaults to the `tenant` option.
  - `paginationOpts` (`PaginationOptions`), required. Convex's pagination options, `{ numItems, cursor }`.

**Returns:** a Convex pagination result with these fields:

- `page`: an array of rows, in the order of the address index. Each row has:
  - `tenant` (`string`, optional): the tenant of the row; absent for a row without one.
  - `address` (`string`): the normalized address.
  - `reason` (`"hard_bounce" | "complaint" | "manual"`): why the address is suppressed.
  - `createdAt` (`number`): when the row was stored, in epoch milliseconds.
- `isDone` (`boolean`): `true` when this is the last page.
- `continueCursor` (`string`): the cursor to pass as `paginationOpts.cursor` for the next page.
- `splitCursor` (`string | null`, optional) and `pageStatus` (`"SplitRecommended" | "SplitRequired" | null`, optional): Convex's page-splitting hints.

**Behaviour:**

- Only the rows of the given tenant are returned. A call without a tenant, and without a `tenant` option, returns the rows that have none.
- The rows do not carry the id of the message that caused a suppression.
- It is a plain read of the component's table. Whoever may call your function can read every address in the tenant: gate it with your own auth check.

**See also:** [`suppressions.add`](#suppressionsadd), [`suppressions.remove`](#suppressionsremove).

### `suppressions.add`

```ts
add(ctx: MutationCtx | ActionCtx, a: { tenant?: string; address: string }): Promise<void>;
```

Suppress an address, so that no message is sent to it in that tenant. It works from a mutation or an action.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `a` (object), required:
  - `tenant` (`string`), optional. Defaults to the `tenant` option.
  - `address` (`string`), required. The address to suppress. It is normalized as described at the top of this page.

**Returns:** `Promise<void>`.

**Behaviour:**

- The stored `reason` is always `"manual"`.
- It is idempotent. When the address is already suppressed in the tenant, whatever the reason, the existing row is left as it is and its reason stays.
- The address is not checked for validity. An address that cannot be read is stored as an empty string.
- It applies to messages sent afterwards, and to [`retrySend`](sending.md#retrysend), which checks the lists again. A message already stored keeps the `suppressedRecipients` it has.

**See also:** [`suppressions.remove`](#suppressionsremove), [`suppressions.list`](#suppressionslist).

### `suppressions.remove`

```ts
remove(ctx: MutationCtx | ActionCtx, a: { tenant?: string; address: string }): Promise<void>;
```

Lift the suppression of an address in a tenant, whatever its reason. It works from a mutation or an action.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `a` (object), required:
  - `tenant` (`string`), optional. Defaults to the `tenant` option.
  - `address` (`string`), required. The address, normalized as described at the top of this page.

**Returns:** `Promise<void>`. It also returns normally when the address was not suppressed.

**Behaviour:**

- It removes the row for a `hard_bounce` or a `complaint` as well as a `manual` one. The provider's own suppression list, if it keeps one, is not touched.
- The next [`send`](sending.md#send) to the address is queued. A message that was already `suppressed` stays so: it is not sent again, and `retrySend` accepts only a `failed` message.
- If the address bounces or complains again, on an event that is for it (see [`onEvent`](hooks.md#onevent)), the component adds a new suppression.

**See also:** [`suppressions.add`](#suppressionsadd), [`suppressions.list`](#suppressionslist), [`retrySend`](sending.md#retrysend).

## `unsubscribes`

`mail.unsubscribes` is an object with two methods: [`unsubscribes.list`](#unsubscribeslist) and [`unsubscribes.set`](#unsubscribesset). An unsubscribe is a row for one address and one `category` in one tenant. The component stores one when a recipient completes the one-click unsubscribe; its [`onUnsubscribe`](hooks.md#onunsubscribe) hook is called for that case only.

**See also:** [`suppressions`](#suppressions), [`unsubscribeHandler`](http-handlers.md#unsubscribehandler), [`onUnsubscribe`](hooks.md#onunsubscribe), [`unsubscribe`](email-client.md#unsubscribe).

### `unsubscribes.list`

```ts
list(ctx: QueryCtx | MutationCtx | ActionCtx, a: { tenant?: string; address: string }): Promise<FunctionReturnType<ComponentApi["unsubscribe"]["list"]>>;
```

List the categories an address has unsubscribed from. It works from a query, a mutation or an action.

**Parameters:**

- `ctx` (`QueryCtx | MutationCtx | ActionCtx`), required.
- `a` (object), required:
  - `tenant` (`string`), optional. Defaults to the `tenant` option.
  - `address` (`string`), required. The address, normalized as described at the top of this page.

**Returns:** an array with one row for each category the address has unsubscribed from; it is empty when there is none. Each row has:

- `tenant` (`string`, optional): the tenant of the row; absent for a row without one.
- `address` (`string`): the normalized address.
- `category` (`string`): the category the address unsubscribed from.
- `createdAt` (`number`): when the row was stored, in epoch milliseconds.

**Behaviour:**

- The result is not paginated: it holds every row for that address in the tenant.
- It shows what the component stores. A preference you keep in your own tables is not part of it.

**See also:** [`unsubscribes.set`](#unsubscribesset).

### `unsubscribes.set`

```ts
set(ctx: MutationCtx | ActionCtx, a: { tenant?: string; address: string; category: string; unsubscribed: boolean }): Promise<void>;
```

Record or lift an unsubscribe for one address and one category. It works from a mutation or an action. Use it to keep the component in step with a preference your own app lets people change.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `a` (object), required:
  - `tenant` (`string`), optional. Defaults to the `tenant` option.
  - `address` (`string`), required. The address, normalized as described at the top of this page.
  - `category` (`string`), required. The category, matched exactly as written.
  - `unsubscribed` (`boolean`), required. `true` stores the unsubscribe; `false` removes it.

**Returns:** `Promise<void>`.

**Behaviour:**

- With `unsubscribed: true`, a row that already exists is left as it is. With `false`, the row is removed, and the call returns normally when there is none.
- It does not call [`onUnsubscribe`](hooks.md#onunsubscribe). That hook runs only for a one-click unsubscribe that stores a new row, so a change you make here is never echoed back to your own function.
- The category is not checked against the categories you send with.

**Example:**

```ts
/** Your settings page turns the preference on or off, and the component with it. */
export const setNewsletter = mutation({
  args: { on: v.boolean() },
  handler: async (ctx, { on }): Promise<void> => {
    // The address comes from the caller's identity, never from an argument,
    // and only once your auth provider has verified it.
    const user = await ctx.auth.getUserIdentity();
    if (!user?.email) throw new Error("not signed in");
    if (user.emailVerified !== true) throw new Error("email not verified");
    const address = user.email.trim().toLowerCase();
    const row = await ctx.db
      .query("notificationPreferences")
      .withIndex("by_address", (q) => q.eq("address", address))
      .unique();
    if (row) await ctx.db.patch(row._id, { newsletter: on });
    else
      await ctx.db.insert("notificationPreferences", {
        address,
        newsletter: on,
      });
    // Not an echo: `set` never calls `onUnsubscribe`.
    await mail.unsubscribes.set(ctx, {
      address,
      category: "newsletter",
      unsubscribed: !on,
    });
  },
});
```

**See also:** [`unsubscribes.list`](#unsubscribeslist), [`onUnsubscribe`](hooks.md#onunsubscribe).
