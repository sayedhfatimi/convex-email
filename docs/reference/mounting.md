# Mounting

How the component is mounted in your Convex app, and the type that describes its API.

## `convex.config`

```ts
import workpool from "@convex-dev/workpool/convex.config";
import { defineComponent } from "convex/server";

const component = defineComponent("email");
component.use(workpool, { name: "transactional" });
component.use(workpool, { name: "bulk" });
component.use(workpool, { name: "callbacks" });

export default component;
```

The component definition, the default export of `@sayedhfatimi/convex-email/convex.config` (also importable as `@sayedhfatimi/convex-email/convex.config.js`). Mount it in your app's `convex/convex.config.ts` with `app.use(email, { name })`, where `email` is the imported default export and `app` comes from `defineApp()`.

**Parameters:** the second argument of `app.use`.

- `name` (`string`), optional. The name the component is mounted under. It decides the key under `components` in your generated `api` file: `components.<name>`. Without it the component keeps the name it is defined with, `"email"`, so it is `components.email`.

**Behaviour:**

- The name you choose is the one place to keep consistent. `components.<name>` is the `component` you pass to `new Email`, and `<name>` is the `name` you pass to [`register`](testing.md#register) in tests.
- The component installs three Workpools of its own, named `transactional`, `bulk` and `callbacks`, using `@convex-dev/workpool`. The `transactional` and `bulk` pools carry delivery for the two `stream` values of a message, and `callbacks` carries inbound processing and the calls to your `onInbound`, `onEvent` and `onUnsubscribe` functions. They are part of the component: you do not mount them in your app.
- In tests, `register` registers the same three Workpools.

**See also:** [`Email`](email-client.md#email), [`ComponentApi`](#componentapi), [Get started](../get-started/README.md).

## `ComponentApi`

The type of the mounted component's API, imported as `import type { ComponentApi } from "@sayedhfatimi/convex-email/_generated/component.js"`. It is the type of the first argument of `new Email`. `components.<name>` from your generated `api` file has this shape.

- `ComponentApi` takes an optional type parameter `Name extends string | undefined`, defaulting to `string | undefined`. Plain `ComponentApi` is what `Email` expects.
- The component's functions are internal and can change in any release: call them through the `Email` class, not through `components.<name>` directly.

**See also:** [`Email`](email-client.md#email), [`component`](email-client.md#component).
