# Testing

The test helper, imported from `@sayedhfatimi/convex-email/test`, for tests that use [`convex-test`](https://www.npmjs.com/package/convex-test). The export points at the package's TypeScript source, which uses `import.meta.glob`, so run it under Vitest or another bundler that supports that.

## `register`

```ts
export function register(
  t: TestConvex<SchemaDefinition<GenericSchema, boolean>>,
  name: string = "email",
) {
```

Register the component and its three Workpools in a `convex-test` instance. It needs no Convex `ctx`; call it once per test instance.

**Parameters:**

- `t` (`TestConvex<SchemaDefinition<GenericSchema, boolean>>`), required. The test instance, from calling `convexTest`.
- `name` (`string`), default `"email"`. The name the component is mounted under. It must be the `name` used in `app.use`; leave it out when the app mounts the component without a `name`.

**Returns:** a `ComponentApi`, the component api to pass as the first argument of `new Email` or to call through `ctx.runMutation`.

**Behaviour:**

- It registers the Workpools `<name>/transactional`, `<name>/bulk` and `<name>/callbacks`, then the component itself under `name` with its schema and its modules.
- [`cleanup`](housekeeping.md#cleanup) asks Convex what its transaction has left, which `convex-test` answers since 0.0.48.

**Example:**

```ts
import { register } from "@sayedhfatimi/convex-email/test";
import { defineSchema } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test } from "vitest";

const modules = import.meta.glob(["./**/*.*s", "!./**/*.test.ts"]);

test("register mounts the component in a convex-test instance", () => {
  const t = convexTest(defineSchema({}), modules);
  const component = register(t);
  expect(component).toBeDefined();
});
```

**See also:** [`convex.config`](mounting.md#convexconfig), [`ComponentApi`](mounting.md#componentapi), [`Email`](email-client.md#email).

## `default`

```ts
export default { register, schema, modules };
```

The default export of `@sayedhfatimi/convex-email/test`, an object with three members.

- `register`: the function described under [`register`](#register).
- `schema`: the component's schema definition.
- `modules`: the component's function modules, the result of `import.meta.glob("./component/**/*.ts")` in the package source.

`schema` and `modules` are what `register` passes to `registerComponent`. Use the default export when you register the component yourself. `register` also registers the component's three Workpools, `<name>/transactional`, `<name>/bulk` and `<name>/callbacks`, with `@convex-dev/workpool/test`. When you register the component yourself, register those three as well, as `register` does.

**See also:** [`register`](#register).
