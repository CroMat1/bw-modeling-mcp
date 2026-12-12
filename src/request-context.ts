/**
 * Request-scoped BW client and environment.
 *
 * Under principal propagation the client carries one user's identity, so it cannot be
 * a module-level singleton. Rather than thread a parameter through every tool and
 * helper, the active client lives in an AsyncLocalStorage for the duration of the
 * request. `createClientFromEnv()` consults it (see bw-client.ts), which is what lets
 * the ~30 existing in-tool "fresh session" call sites keep working unchanged while
 * still running as the calling user.
 *
 * stdio uses it too since the server serves two environments (dev, prod): each call runs
 * with the client of the environment it named, so the same call sites reach that system and
 * no other. `remote` keeps telling the two transports apart — only HTTP is remote, and
 * output_path and the AfO file tools refuse to write on a remote server.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { BwClient } from './bw-client.js';

interface CallContext {
  client: BwClient;
  /** The environment the call was made for (`dev` | `prod`), if known. */
  environment?: string;
  /** True under the HTTP transport: the server does not run on the caller's machine. */
  remote: boolean;
}

const storage = new AsyncLocalStorage<CallContext>();

/** HTTP transport: the per-request client, remote by definition. */
export function runWithClient<T>(client: BwClient, fn: () => Promise<T>, environment?: string): Promise<T> {
  return storage.run({ client, environment, remote: true }, fn);
}

/** stdio: one call against the client of the environment it named. */
export function runInEnvironment<T>(client: BwClient, environment: string, fn: () => Promise<T>): Promise<T> {
  return storage.run({ client, environment, remote: false }, fn);
}

/** The active call's client, or undefined outside a call. */
export function currentClient(): BwClient | undefined {
  return storage.getStore()?.client;
}

/** The active call's environment, or undefined outside a call. */
export function currentEnvironment(): string | undefined {
  return storage.getStore()?.environment;
}

/** True when the active call came through the HTTP transport. */
export function isRemoteCall(): boolean {
  return storage.getStore()?.remote === true;
}
