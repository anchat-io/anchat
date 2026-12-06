/**
 * The version the namespace gateway runs, for the About
 * row of Settings.
 *
 * `GET /v1/version` is open to anyone and sends no credential (Orama
 * `route_policy.go`: the open list; every gateway, network or namespace, serves
 * it from the same `Routes()`), so this reader presents none and there is no
 * credential here to log. It is asked ONCE per connection — when the RPC
 * connection becomes connected, never from a render — and the answer is held in
 * a small store the About row reads. Three facts, three states, never one for
 * another: `pending` (nothing asked yet this run), `known`
 * (the gateway said), `failed` (the ask did not give a version: logged by name,
 * and the row says "unknown"). A version is never guessed and never 0.
 *
 * The gateway rules the other gateway readers keep (docs: orama-network.md,
 * "Deploy gotchas" 8): https only, a redirect is an error, a request has a
 * deadline, and a body that is not what was asked for is an error that names
 * the shape, never its content.
 */

import type { noStoreFetch } from "@/infrastructure/sdk/noStoreFetch";

export type GatewayVersionState =
  | { kind: "pending" }
  | { kind: "known"; version: string }
  | { kind: "failed"; reason: GatewayVersionFailure };

/** Why a read gave no version, as the log names it. */
export type GatewayVersionFailure =
  "not_https" | "http_status" | "network" | "deadline" | "malformed";

/** An error's name without `instanceof`: a rejection can come from another realm. */
function errorName(err: unknown): string | null {
  const name = (err as { name?: unknown } | null)?.name;
  return typeof name === "string" ? name : null;
}

/**
 * The store the About row reads. A reconnect asks again but keeps the last
 * answer on show until the new one lands: it is the same gateway's, and a row
 * that went blank on every reconnect would say less than is known. In memory: the gateway's version is not a secret and not worth a disk. */
let state: GatewayVersionState = { kind: "pending" };
const listeners = new Set<() => void>();

export const gatewayVersionStore = {
  get: (): GatewayVersionState => state,
  subscribe: (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  /** Set by the reader only. */
  set: (next: GatewayVersionState): void => {
    state = next;
    for (const listener of listeners) listener();
  },
};

interface ReaderDeps {
  /** The namespace gateway's base URL, no trailing slash. */
  gatewayUrl: string;
  fetch: typeof noStoreFetch;
  /** A request's lifetime: what the client itself lets a gateway request live. */
  deadlineMs: number;
  logWarn: (msg: string, fields: Record<string, unknown>) => void;
  store: Pick<typeof gatewayVersionStore, "set">;
}

/**
 * A reader of the gateway's version. `onConnected` is called for every
 * transition to connected; a read still in flight for an earlier connection is
 * abandoned, so only the latest connection's answer lands.
 */
export function makeGatewayVersionReader(deps: ReaderDeps) {
  let generation = 0;
  let inFlight: AbortController | null = null;

  const fail = (reason: GatewayVersionFailure, fields: Record<string, unknown> = {}): void => {
    deps.logWarn("gateway_version.read_failed", { reason, ...fields });
    deps.store.set({ kind: "failed", reason });
  };

  async function read(mine: number): Promise<void> {
    if (!deps.gatewayUrl.startsWith("https://")) {
      fail("not_https");
      return;
    }
    const controller = new AbortController();
    inFlight = controller;
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      controller.abort();
    }, deps.deadlineMs);
    try {
      const response = await deps.fetch(`${deps.gatewayUrl}/v1/version`, {
        method: "GET",
        headers: { Accept: "application/json" },
        credentials: "omit",
        redirect: "error",
        signal: controller.signal,
      });
      if (mine !== generation) return;
      if (!response.ok) {
        fail("http_status", { status: response.status });
        return;
      }
      const body: unknown = await response.json();
      if (mine !== generation) return;
      const version = (body as { version?: unknown } | null)?.version;
      if (typeof version !== "string" || version.length === 0) {
        fail("malformed");
        return;
      }
      deps.store.set({ kind: "known", version });
    } catch (err) {
      // An abandoned read (a newer connection superseded it) is not a failure.
      if (mine !== generation) return;
      if (expired) {
        fail("deadline");
        return;
      }
      // A body that is not JSON is the answer's shape, not the network's.
      if (errorName(err) === "SyntaxError") {
        fail("malformed");
        return;
      }
      fail("network", { error: errorName(err) ?? "unknown" });
    } finally {
      clearTimeout(timer);
      if (inFlight === controller) inFlight = null;
    }
  }

  return {
    onConnected(): void {
      generation += 1;
      inFlight?.abort();
      void read(generation);
    },
    stop(): void {
      generation += 1;
      inFlight?.abort();
    },
  };
}
