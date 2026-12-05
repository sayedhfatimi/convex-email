# Get started

This page installs the component and mounts it in your Convex app.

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

## Next steps

- [What your app writes](../what-your-app-writes.md): the `Email` client and the `credentials` callback.
- [Resend set-up](resend.md) or [Amazon SES set-up](ses.md): connect a provider.
- [Test mode](test-mode.md): why nothing is really sent until you allowlist addresses or turn it off.
- [Build a mailbox](../mailbox.md): receive mail into your own tables.
