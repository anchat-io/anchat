/**
 * gateway-session — a script's calls to a gateway's own HTTP routes (push
 * credentials, the attestation policy, the WebRTC policy, the deploy guard's
 * reads), made with the namespace's admin key in ORAMA_TOKEN (orama-target.mjs).
 * The key is traded once per gateway for a session token, as Orama's CLI does
 * (BearerFromEnv), so the key itself crosses the network once; the session must
 * be the wanted namespace's.
 *
 * One reader (gateway-read.cjs) serves every call of a run, so every script
 * waits out a 429 or a starting gateway by the same rules, bounded, and no error
 * carries the key or the session. The exports below are the process's run with
 * the default 429 budget; a deploy opens its own (`gatewaySession`) with the
 * deploy's budget.
 */

import reading from "./gateway-read.cjs";

/**
 * The calls of one run, over one reader. `options.rateBudgetMs` bounds the run's
 * 429 waits (gateway-read: its default is sized for the guard; a deploy names
 * DEPLOY_RATE_BUDGET_MS).
 */
export function gatewaySession(options = {}) {
  const reader = reading.gatewayReader(options);
  return {
    /**
     * A bearer token for `gateway` from ORAMA_TOKEN, a session of `namespace`.
     * The credential must be an admin key (`orama_sk_…`); an empty or another
     * one is refused here, whatever the caller checked before.
     */
    adminBearer: (gateway, namespace) =>
      reader.session(gateway, (process.env.ORAMA_TOKEN ?? "").trim(), namespace),
    /** GET `url` with `token`; the parsed JSON answer. */
    read: (url, token) => reader.read(url, token),
    /**
     * `method` on `url` with `token`; the parsed JSON answer, or the reason the
     * gateway gave — its messages never carry a credential or a secret value.
     */
    call: (method, url, token, payload) => reader.call(method, url, token, payload),
    /**
     * A multipart POST of `{ fields, file }` to `url` with `token` (a deploy,
     * with the deploy's deadline); the parsed JSON answer.
     */
    upload: (url, token, form) => reader.upload(url, token, form),
  };
}

/** The process's run with the default budget: the guard, triggers-apply, the
 *  namespace and push scripts. */
const shared = gatewaySession();
export const adminBearer = shared.adminBearer;
export const gatewayRead = shared.read;
export const gatewayCall = shared.call;
export const gatewayUpload = shared.upload;
