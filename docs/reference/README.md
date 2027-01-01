# API reference

The exact contract of `@sayedhfatimi/convex-email`: the `Email` client class you construct in your Convex app (`import { Email } from "@sayedhfatimi/convex-email"`), the component definition you mount in `convex.config.ts` (`@sayedhfatimi/convex-email/convex.config`), and the test helper (`@sayedhfatimi/convex-email/test`). Every public method, option, type and validator has one entry with its signature, the `ctx` it needs, its arguments, return value and errors.

## What is public

The public API is whatever the `exports` map in `package.json` exposes:

- `@sayedhfatimi/convex-email`: the `Email` class, `EmailOptions` and the other exported types, two functions that need no `ctx` ([`readMessageIds`](inbound.md#readmessageids) and [`isRefusedFile`](sending.md#isrefusedfile)), and the validators (`vInboundForApp`, `vInboundFailedForApp`, `vEventForApp`, `vUnsubscribeForApp`, `vCredentialPurpose`, `vProviderName`).
- `@sayedhfatimi/convex-email/convex.config` (also importable as `@sayedhfatimi/convex-email/convex.config.js`): the default export you pass to `app.use`.
- `@sayedhfatimi/convex-email/_generated/component.js`: the `ComponentApi` type, which is what `new Email(...)` takes as its first argument.
- `@sayedhfatimi/convex-email/test`: `register`, and a default export that carries `register`, `schema` and `modules`, for tests that use `convex-test`.

Calling `components.email.*` directly is not a supported API. The component's own functions are internal and can change in any release; go through the `Email` class.

## Which context each method takes

Each method of `Email` takes a Convex `ctx` as its first argument, except the two HTTP handler factories. A method that reads accepts a query, mutation or action `ctx`; a method that writes accepts a mutation or action `ctx`; a method that calls out or runs an action needs an action `ctx`.

| Method                | Context it accepts           |
| --------------------- | ---------------------------- |
| `send`                | mutation or action           |
| `forward`             | mutation or action           |
| `retrySend`           | mutation or action           |
| `storeAttachment`     | mutation or action           |
| `attachmentUploadUrl` | mutation or action           |
| `registerUpload`      | mutation or action           |
| `status`              | query, mutation or action    |
| `get`                 | query, mutation or action    |
| `inboundBody`         | action only                  |
| `attachmentUrl`       | query, mutation or action    |
| `receiveRaw`          | action only                  |
| `webhookHandler`      | none: returns an HTTP action |
| `handleWebhook`       | action only                  |
| `unsubscribeHandler`  | none: returns an HTTP action |
| `suppressions.list`   | query, mutation or action    |
| `suppressions.add`    | mutation or action           |
| `suppressions.remove` | mutation or action           |
| `unsubscribes.list`   | query, mutation or action    |
| `unsubscribes.set`    | mutation or action           |
| `listUnhandled`       | query, mutation or action    |
| `retryInbound`        | action only                  |
| `purgeInbound`        | mutation or action           |
| `purgeMessage`        | mutation or action           |
| `cleanup`             | mutation or action           |

The `ctx` types in the signatures (`QueryCtx`, `MutationCtx` and `ActionCtx`) are not exported by the package. Import them from your app's own `./_generated/server`, as `convex/_generated/server` provides them.

## Conventions

- Ids are strings. `MessageId`, `AttachmentId` and `InboundId` are all `string`, and you store them as such.
- The time fields on returned messages (`createdAt`, `updatedAt`) and inbound rows (`receivedAt`) are numbers of epoch milliseconds. Durations such as `olderThanMs` are milliseconds too.
- Address handling differs by entry, so each entry states its own. Addresses given to `suppressions.*` and `unsubscribes.*` are reduced to the bare, lower-cased address (display name and angle brackets removed) before they are stored or matched; so are the `to`, `cc` and `bcc` addresses of an outbound message. An outbound message's `from` is stored as given, trimmed.
- The `tenant` option of `EmailOptions` is the default tenant for calls that do not pass one; each entry says how its own `tenant` argument behaves.

## Entry format

Each entry is a heading with the bare public name, such as `send`, `suppressions.add` or `SendInput`, followed by these parts, in this order, leaving out the ones that do not apply:

1. The signature, as you would call it.
2. The context it needs.
3. Parameters: one bullet per parameter with its type, whether it is required or what it defaults to, and what it does. Nested fields are indented bullets.
4. What it returns.
5. Errors: what it throws and when, with the message where an app might match on it.
6. Behaviour notes: tenant scoping, idempotency, test mode and background work, only where the code shows it.
7. Since: the version that added it, for anything after 0.1.0.
8. An example, where one helps.
9. See also: the topic page or guide that explains when to use it.

## Index

- [Email client](email-client.md): the `Email` constructor and every `EmailOptions` field.
- [Mounting](mounting.md): `convex.config` and the `ComponentApi` type.
- [Sending](sending.md): `send`, `forward`, `retrySend`, `status`, `get`, attachments, `attachmentUrl` and `isRefusedFile`.
- [Inbound](inbound.md): `listUnhandled`, `retryInbound`, `purgeInbound`, `inboundBody`, `receiveRaw` and `readMessageIds`.
- [Suppressions and unsubscribes](suppressions-and-unsubscribes.md): `suppressions.*` and `unsubscribes.*`.
- [HTTP handlers](http-handlers.md): `webhookHandler`, `handleWebhook` and `unsubscribeHandler`.
- [Hooks and callbacks](hooks.md): `credentials`, `onInbound`, `onInboundFailed`, `onEvent` and `onUnsubscribe`.
- [Housekeeping](housekeeping.md): `cleanup` and `purgeMessage`.
- [Types and validators](types.md): every exported type and validator.
- [Testing](testing.md): `register` and the default export of `@sayedhfatimi/convex-email/test`.
