/**
 * gatewayFetch — a request to the gateway that does not go through the SDK:
 * a raw-HTTP function (the wallet RPC relays,
 * nft-verify) answers bytes the SDK's JSON pipeline would not hand back.
 *
 * It carries the session's JWT, as the SDK itself does: Orama 0.3 takes a token
 * only, and the app holds no key at all. Every caller runs
 * after sign-in.
 *
 * A 401 is renewed once, through the SDK's own renewal, and the request sent
 * again. The gateway refuses a 401 before any function runs, so the replay is
 * not a second invocation. One renewal path: a user session's refresh token
 * rotates on every use, and two renewals racing would spend it twice.
 */

import { getConnectionLayer } from "@/infrastructure/sync/connection/ConnectionLayer";
import { noStoreFetch } from "./noStoreFetch";

interface GatewayFetchDeps {
  credential: () => Promise<string>;
  /** True when there is a new credential to try. */
  renew: () => Promise<boolean>;
  fetch: typeof noStoreFetch;
}

export function makeGatewayFetch(deps: GatewayFetchDeps) {
  return async (url: string, init: RequestInit = {}): Promise<Response> => {
    const send = async (): Promise<Response> => {
      const headers = new Headers(init.headers);
      headers.set("Authorization", `Bearer ${await deps.credential()}`);
      return deps.fetch(url, { ...init, headers });
    };
    const first = await send();
    if (first.status !== 401 || !(await deps.renew())) return first;
    return send();
  };
}

export const gatewayFetch = makeGatewayFetch({
  credential: () => getConnectionLayer().gatewayCredential(),
  renew: () => getConnectionLayer().renewGatewaySession(),
  fetch: noStoreFetch,
});
