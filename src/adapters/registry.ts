import type { ProviderName } from "../shared/types.js";
import type { ProviderAdapter } from "./types.js";

const registered = new Map<ProviderName, ProviderAdapter<unknown>>();
const overrides = new Map<ProviderName, ProviderAdapter<unknown>>();

/** Called by the real adapter modules. Keyed by the adapter's own name. */
export function registerAdapter<C>(adapter: ProviderAdapter<C>): void {
  registered.set(adapter.name, adapter as ProviderAdapter<unknown>);
}

/** Test hook: the key is the provider name, not `adapter.name`. */
export function setAdapterForTesting<C>(
  name: ProviderName,
  adapter: ProviderAdapter<C>,
): void {
  overrides.set(name, adapter as ProviderAdapter<unknown>);
}

export function resetAdaptersForTesting(): void {
  overrides.clear();
}

export function getAdapter(name: ProviderName): ProviderAdapter<unknown> {
  const adapter = overrides.get(name) ?? registered.get(name);
  if (!adapter) throw new Error(`adapter not available: ${name}`);
  return adapter;
}
