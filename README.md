<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sayedhfatimi/convex-email/main/docs/brand/convex-email.on-dark.svg">
    <img alt="convex-email, a Valeon project" src="https://raw.githubusercontent.com/sayedhfatimi/convex-email/main/docs/brand/convex-email.svg" width="440">
  </picture>
</p>

<p align="center"><strong>Email for Convex, both ways.</strong></p>

<p align="center"><a href="https://www.convex.dev/components/sayedhfatimi/convex-email"><img alt="Convex Component" src="https://www.convex.dev/components/badge/sayedhfatimi/convex-email"></a> <a href="https://www.npmjs.com/package/@sayedhfatimi/convex-email"><img alt="npm" src="https://img.shields.io/npm/v/@sayedhfatimi/convex-email?logo=npm&label=npm&color=cb3837"></a></p>

# @sayedhfatimi/convex-email

<!-- START: Include on https://convex.dev/components -->

**[Docs](https://convex-email.dev)** · **[API reference](https://convex-email.dev/reference/)** · **[Guides](https://github.com/sayedhfatimi/convex-email/blob/main/docs/guides/README.md)** · **[Live demo](https://demo.convex-email.dev)** · **[npm](https://www.npmjs.com/package/@sayedhfatimi/convex-email)** · **[Changelog](https://github.com/sayedhfatimi/convex-email/blob/main/CHANGELOG.md)**

Send **and receive** email in [Convex](https://convex.dev), on Resend or Amazon SES, so you can build inboxes, support desks and reply-by-email into your app. One client class, `Email`, stores every message and delivery event and keeps suppressions, unsubscribes and threads in one place, so you can send on one provider while the other receives, or move from one to the other, without losing any of it.

Live demo: [demo.convex-email.dev](https://demo.convex-email.dev) is a public inbox: email it and watch your message arrive, parsed and verified, grouped into tickets by thread. It also sends to Resend's test addresses. Its source is [convex-email-demo](https://github.com/sayedhfatimi/convex-email-demo).

Guides: [build a support desk, reply-by-email, a team inbox per tenant, forwarding to a person, a newsletter and a delivery audit trail](https://github.com/sayedhfatimi/convex-email/blob/main/docs/guides/README.md).

## Why convex-email

Receiving, from Resend receiving, an SES receipt rule, or raw MIME you already hold:

- **Parsed and cleaned.** The message is parsed (MIME for SES and raw mail, the Receiving API's JSON for Resend), the HTML cleaned with an allow-list (remote images kept but flagged), and bodies and attachments stored in file storage.
- **Verdicts.** SPF, DKIM and DMARC from the provider, from verdicts you pass with raw MIME, or from an `Authentication-Results` header you trust. Spam and virus results too, on SES.
- **Threading.** A reply joins the thread of the message it answers. When it answers one of yours, `parent` names that message, its tags, and whether the sender was one of its recipients; `parent` is always a message of the reply's own thread.
- **De-duplication.** A provider that delivers the same notification twice gets one stored message. A mail that is delivered to each of your addresses by itself reaches your app for each of them.
- **An `onInbound` hook.** Your mutation gets each message, normalized, and returns `{ handled }`. Unhandled and failed mail stays listable and can be retried.
- **Text for HTML-only mail.** When the sender sent only HTML, `text` is derived from it and flagged `textFromHtml`.

Sending:

- **An outbox.** `mail.send` returns a message id at once; delivery runs in the background, with retries, on separate transactional and bulk queues.
- **A text part for HTML-only mail.** A send with `html` and no `text` gets plain text derived from the HTML, so it goes out as `multipart/alternative` on Resend and SES alike.
- **Suppression.** Hard bounces and complaints suppress the address for later sends.
- **One-click unsubscribe.** RFC 8058 `List-Unsubscribe` headers with signed links, per category.
- **Events.** Sent, delivered, bounced, complained and the rest update the message, with an optional `onEvent` hook. An optional `onUnsubscribe` hook tells your app when a recipient unsubscribes, and an optional `onInboundFailed` hook when a received mail couldn't be taken in.
- **Tenants.** One deployment can serve several customers, each with their own provider account.
- **Test mode**, on by default: only addresses you allowlist are really sent to.
- **Split or switch providers.** Send on one provider while the other receives (for example, send on SES and keep receiving on Resend): `sendVia` picks the provider that sends, and each provider's webhook route keeps receiving. Or move from Resend to SES (and back) by flipping `sendVia`. Either way suppressions, unsubscribes and threads stay in one place.

Your app supplies credentials from a callback, per use; the component uses them in memory and never stores them.

Status: released (0.1.x) and tested live against Resend and Amazon SES. What was confirmed, and what is still open, is under [Verified live, and what is not yet](https://convex-email.dev/verified-live/).

The component runs entirely in Convex's default runtime. Components cannot contain `"use node"` files, so HTML cleaning, SNS signature checks and SigV4 signing all use runtime-neutral libraries.

## Install

```sh
bun add @sayedhfatimi/convex-email
# or: npm install @sayedhfatimi/convex-email
```

Requires `convex` `^1.51.1`. Mount the component in `convex/convex.config.ts`:

<!-- sample: condensed -->
```ts
import { defineApp } from "convex/server";
import email from "@sayedhfatimi/convex-email/convex.config.js";

const app = defineApp();
app.use(email);

export default app;
```

## Quickstart

1. Install and mount the component, as above.
2. Write `convex/email.ts`: your `Email` client and the `credentials` callback that supplies your provider's secrets ([What your app writes](https://convex-email.dev/what-your-app-writes/)).
3. Connect a provider: [Resend](https://convex-email.dev/get-started/resend/) or [Amazon SES](https://convex-email.dev/get-started/ses/). Test mode is on by default, so nothing is really sent until you allowlist addresses or turn it off ([Test mode](https://convex-email.dev/get-started/test-mode/)).
4. Send with `mail.send` ([Sending](https://convex-email.dev/sending/)) and receive with your `onInbound` hook ([Inbound mail](https://convex-email.dev/inbound/)).

## Documentation

Everything is at [convex-email.dev](https://convex-email.dev/), and the same pages are in [`docs/`](https://github.com/sayedhfatimi/convex-email/tree/main/docs).

- [Get started](https://convex-email.dev/get-started/): install, a provider, test mode.
- [Guides](https://convex-email.dev/guides/): a support desk, reply-by-email, a team inbox per tenant, forwarding to a person, a newsletter, and a delivery audit trail.
- [Sending](https://convex-email.dev/sending/): `mail.send`, attachments, statuses.
- [Inbound mail](https://convex-email.dev/inbound/): parsing, threading, verdicts, purge and forward.
- [Providers](https://convex-email.dev/providers/): what Resend and SES each support, sending on one while receiving on the other, and moving between them.
- [Reference](https://convex-email.dev/reference/): every public method, option, type and validator, with its signature, arguments, return value and errors.

<!-- END: Include on https://convex.dev/components -->

## Development

- `bun install`
- `bun run check` runs Biome, `tsc --noEmit` for `src` and `example/convex`, and the vitest suite (`vitest run --typecheck`).
- `bun run build` emits `dist`, then imports each built entry in plain Node, as an app's own tests do.
- `bun run build:codegen` regenerates `src/component/_generated` and `example/convex/_generated`, then builds. It needs a Convex deployment (`convex codegen` has none to talk to otherwise), so run it locally against a local deployment after you change a component function. The generated files are committed, and CI relies on them instead of running codegen.
- Tests use `vi.useFakeTimers()`, register the component with `register(t)` from `@sayedhfatimi/convex-email/test`, and drain queued jobs with `await t.finishAllScheduledFunctions(vi.runAllTimers)`.
- TypeScript 7.0.2, Biome for lint and format, bun for everything. npm is used only by the release workflow to publish.
- Releases are cut from `v*` tags. The workflow checks the tag against `package.json`, requires the tagged commit to be on `main`, and runs the checks. It then packs the tested build. A separate job, which installs and runs nothing from the project, stages that tarball on npm through trusted publishing (OIDC, no npm token, bound to the `npm` environment that only `v*` tags may use), with provenance. A staged version goes public only when the maintainer approves it with 2FA (`npm stage approve`). A version with a `-` (for example `0.2.0-rc.1`) is staged under the `next` dist-tag, and a version already on npm is skipped.
- Release checklist: run `bun run build:codegen` before tagging, and commit any change it makes to the `_generated` files (a test fails when a public function is missing from `src/component/_generated/component.ts`).

## License

Apache-2.0
