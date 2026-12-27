/**
 * storageAuth — bind AnChat's IPFS-storage WRITES to the resident user's real
 * SIWE JWT.
 *
 * WHY. The gateway `/v1/storage/*` WRITE endpoints (upload / pin) are gated on
 * the CALLER IDENTITY — the per-user SIWE JWT — not the namespace api-key. The
 * 1→3 scoped-key split made the app bundle a *runtime* key that
 * carries the `storage` scope but is NOT a user/admin identity, so an upload
 * that reaches the gateway with only the api-key (no live JWT) is correctly
 * rejected: 401 "user authentication required (JWT)". The old omnipotent key
 * masked this; the split exposed it.
 *
 * Plain-text message sends never hit this because they flow
 * outbox → WsRpcClient, which refreshes the JWT on a refusal. Storage uploads
 * call `client.storage.httpClient.uploadFile` directly, which the SDK does not
 * renew on 401 (its renewal covers its JSON requests only). This module gives
 * storage the same contract:
 *
 *   1. Ensure a real JWT exists — mint one via the session manager if absent.
 *   2. Inject it into the SDK's live `client.auth.currentJwt` BEFORE the call.
 *      Required because getAuthToken() can resolve a JWT that lives only in
 *      the phone store on cold-start; the SDK's httpClient reads the in-memory
 *      `currentJwt` field for the `Authorization: Bearer` header, and until
 *      `updateAuth` injects it that field can still be empty.
 *   3. On a 401 / AUTH_REQUIRED, refresh once and retry — expired-token
 *      self-heal (15-min JWT TTL) without bouncing the user to login.
 *
 * NON-NEGOTIABLE: never fall back to the api-key as an identity, never weaken
 * the 3-key split. DOWNLOADS do NOT use the write contract above (no
 * refresh-and-retry on a 401): they go through {@link ensureStorageReadSession},
 * which binds the JWT when there is one and otherwise says plainly that there is
 * no session. The refresh-and-retry is SEND-only.
 */

import { getAuthToken } from "@/auth/getAuthToken";
import { StorageSessionMissingError } from "@/auth/sessionMissing";
import { getConnectionLayer } from "@/infrastructure/sync/connection/ConnectionLayer";
import { getJwtSessionManager } from "@/infrastructure/auth";
import { authStore } from "@/state/stores/authStore";

/**
 * Typed error raised only when the user genuinely has no signable session
 * (truly logged out / unrecoverable). Its `message` is user-facing copy — the
 * send path surfaces `err.message` verbatim, so no string-mapping is needed at
 * the call site.
 */
class StorageAuthRequiredError extends Error {
  constructor() {
    super("Your session expired — please sign in again.");
    this.name = "StorageAuthRequiredError";
  }
}

/**
 * Resolve the resident user's real JWT (minting one via the session manager if
 * none is live) and inject it into the SDK so the next `uploadFile` sends it as
 * Bearer. Throws {@link StorageAuthRequiredError} only when no JWT can be
 * obtained at all.
 */
async function ensureStorageJwt(): Promise<void> {
  let jwt = await getAuthToken();
  if (!jwt) {
    // No live JWT — try to mint one before failing.
    try {
      await getJwtSessionManager().requestRefresh();
    } catch {
      /* fall through — the re-read may still succeed, else we throw below */
    }
    jwt = await getAuthToken();
  }
  if (!jwt) throw new StorageAuthRequiredError();
  // Inject into the SDK's in-memory currentJwt — the exact field uploadFile
  // reads for the Bearer header. getAuthToken() can return a token that only
  // lives in the phone store on cold-start, so this step is load-bearing there.
  // Skip the inject on the warm path (SDK already holds this exact JWT) to
  // avoid a redundant phone-store write + auth:jwt_changed emit per upload.
  const conn = getConnectionLayer();
  if (conn.getJwt() !== jwt) {
    await conn.updateAuth(jwt);
  }
}

/**
 * Whether a signed-in account exists whose session a storage read could present.
 * Synchronous, so a view can ask BEFORE it draws a spinner: with nobody signed
 * in (the account picker) there is no JWT and none can be minted, so nothing
 * that needs a session is worth starting.
 */
export function hasStorageReadSession(): boolean {
  return authStore.getState().status === "authenticated";
}

/**
 * Bind the resident user's real JWT before a storage READ. The gateway
 * `/v1/storage/get` path is JWT-gated and the app carries no key of its own, so a read with no session cannot succeed: it is refused
 * `AUTH_MISSING`.
 *
 * On a cold boot the first download races the JWT mint: the token is not live
 * yet. This resolves + injects the JWT BEFORE the read so the first attempt
 * already carries it — joining the in-flight mint via `requestRefresh()`, which
 * coalesces concurrent callers onto ONE refresh (a screenful of avatars does not
 * fan out into N refreshes).
 *
 * When there is still no session it throws {@link StorageSessionMissingError}
 * rather than send a request that is certain to be refused. The account picker
 * used to download every stored account's avatar with no session, be refused
 * each time and try again. A caller that gets this error waits for the
 * session (`refresh_succeeded`, the storage-ready epoch); it does not poll.
 */
export async function ensureStorageReadSession(): Promise<void> {
  if (!hasStorageReadSession()) throw new StorageSessionMissingError("signed_out");
  let jwt = await getAuthToken();
  if (!jwt) {
    await getJwtSessionManager().requestRefresh();
    jwt = await getAuthToken();
  }
  if (!jwt) throw new StorageSessionMissingError("no_live_jwt");
  const conn = getConnectionLayer();
  if (conn.getJwt() !== jwt) await conn.updateAuth(jwt);
}

/**
 * The gateway's "needs a real user JWT" rejection on a storage write: HTTP 401
 * or an AUTH_REQUIRED code. A 403 (insufficient
 * scope) is a config error a retry can't fix, so it is deliberately NOT treated
 * as retryable — it propagates so the real fault surfaces.
 */
function isAuthRejection(err: unknown): boolean {
  const status = (err as { httpStatus?: number } | undefined)?.httpStatus;
  const code = (err as { code?: string } | undefined)?.code;
  return status === 401 || code === "AUTH_REQUIRED";
}

/**
 * Run a storage WRITE (upload / pin) with the resident user's real JWT bound to
 * the SDK, refreshing + retrying exactly once on an auth rejection.
 *
 * `fn` MUST issue the `uploadFile` call itself (a thunk, not an already-started
 * promise) so the retry re-issues the request with the freshly-injected JWT.
 */
export async function withStorageAuthRetry<T>(fn: () => Promise<T>): Promise<T> {
  await ensureStorageJwt();
  try {
    return await fn();
  } catch (err) {
    if (!isAuthRejection(err)) throw err;
    // Expired / rejected — force a refresh, re-inject, retry ONCE.
    try {
      await getJwtSessionManager().requestRefresh();
    } catch {
      /* ensureStorageJwt re-reads below and throws typed if the JWT is truly gone */
    }
    await ensureStorageJwt();
    try {
      return await fn();
    } catch (err2) {
      // Still rejected after a fresh JWT → the session is genuinely unusable.
      if (isAuthRejection(err2)) throw new StorageAuthRequiredError();
      throw err2;
    }
  }
}
