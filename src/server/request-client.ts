import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The client address of the request being handled, for the audit trail. It is the address after
 * trusted-proxy resolution, set once per request by the app; work that no request started (startup,
 * scheduled sweeps) has none.
 */
const storage = new AsyncLocalStorage<string>();

export function runWithClientAddress<T>(address: string, work: () => T): T {
  return storage.run(address, work);
}

export function currentClientAddress(): string | undefined {
  return storage.getStore();
}
