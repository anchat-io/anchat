/**
 * authRpc — direct HTTP RPC client used during the auth flow ONLY.
 *
 * The local-first infra (CompositionRoot) is bootstrapped AFTER the user is
 * authenticated. But the auth flow itself needs to call the server (check
 * username availability, register the user, link the wallet) BEFORE the infra
 * exists — which means we can't use `getLocalFirstInfra().rpc.invoke(...)`.
 *
 * This module is the minimum surface needed for that pre-bootstrap flow:
 * a thin wrapper around `fetch` that hits `/v1/invoke/anchat/<op>` directly.
 *
 * After bootstrap, all other code uses `infra.rpc.invoke(...)` (WsRpcClient).
 * This file is the ONE EXCEPTION for the window before the account is live and
 * the session bound (sign-in, signup, and the bootstrap network sync).
 *
 * The router (`serverless/rpc-router`) is the only way to a handler that says
 * `invocable_by: [rpc-router]` — a direct call to one is refused 403
 * FUNCTION_NOT_DIRECTLY_INVOCABLE. So every op sent from here is a function
 * named in `serverless/direct-invocable.json`, with the reason it is direct;
 * `tests/specs/invocable-by.test.ts` holds this file's callers to that list.
 */

import { ENV } from "@/config/env";
import {
  AccountEndedError,
  accountEndedReason,
  assertAccountNotEnded,
} from "@/infrastructure/account/accountEnded";
import { noStoreFetch } from "@/infrastructure/sdk/noStoreFetch";
import { isTransientRpcCode } from "@/infrastructure/sync/types";
import { INTERRUPTED, deadlineHeldBySuspension } from "@/infrastructure/sync/suspension";
import { isDevicePendingApprovalRefusal } from "@/auth/devicePendingApproval";

export class AuthRpcError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly retryable: boolean = false,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AuthRpcError";
  }
}

interface AckEnvelope<T = Record<string, unknown>> {
  ok?: boolean;
  result?: T;
  /** An object in the RPC envelope, a string in the auth middleware's refusal. */
  error?: unknown;
}

/**
 * Wait on `promise` for at most `ms`, then give up.
 *
 * The underlying work is NOT cancelled — it keeps running wherever it lives.
 * This bounds only how long WE wait, which is the right shape for a JWT refresh
 * the session manager owns and will finish (or fail) on its own schedule.
 */
function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<undefined>(resolve => {
    timer = setTimeout(() => resolve(undefined), Math.max(0, ms));
  });
  // Promise.race attaches handlers to BOTH, so a late rejection from `promise`
  // is still observed and cannot surface as an unhandled rejection.
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

/**
 * A refusal, from either shape the gateway answers one in (Orama 0.3): the RPC
 * envelope `{ok:false, error:{code, message, retryable, retry_after}}` — a
 * function's own refusal, or the invoke route's (FORBIDDEN, RATE_LIMITED,
 * FUNCTION_UNAVAILABLE…) — or the auth middleware's flat `{error, code, hint}`
 * (AUTH_EXPIRED, AUTH_UNAVAILABLE…). Read as the envelope only, the flat one
 * lost its code. Retryable when the gateway says so, else by the code, as
 * `RpcError` decides it.
 */
export function refusalOf(
  body: unknown,
  status: number,
): { code: string; message?: string; retryable: boolean; details?: Record<string, unknown> } {
  const b = (body ?? {}) as Record<string, unknown>;
  const inner =
    b.error && typeof b.error === "object" ? (b.error as Record<string, unknown>) : undefined;
  const code =
    (typeof inner?.code === "string" && inner.code) ||
    (typeof b.code === "string" && b.code) ||
    "SERVER_ERROR";
  const message =
    (typeof inner?.message === "string" && inner.message) ||
    (typeof b.error === "string" && b.error) ||
    `HTTP ${status}`;
  const said = inner?.retryable ?? b.retryable;
  const details = (inner?.details as Record<string, unknown> | undefined) ?? {
    ...(typeof b.hint === "string" ? { hint: b.hint } : {}),
    ...(inner?.retry_after !== undefined ? { retry_after: inner.retry_after } : {}),
  };
  return {
    code,
    message,
    retryable: typeof said === "boolean" ? said : isTransientRpcCode(code),
    details,
  };
}

interface AuthRpcOptions {
  timeoutMs?: number;
  bearerToken?: string | null;
  /**
   * Send it with NO credential: no token is looked for, refreshed or attached,
   * and a refusal is never renewed and retried. For a public
   * function that a device calls when it holds no session of the account it
   * names — `device.revoke-self`, sent after the phone erased the account. Any
   * session the phone does hold is another account's, and attaching it would
   * tell the server that the two accounts share a phone.
   */
  withoutSession?: true;
  /**
   * The caller's own cancel (a device link's screen leaving, its window
   * closing): aborts the request in flight and throws `ABORTED`, not retryable.
   * Only `aborted` and the abort event are read (React Native's AbortSignal).
   */
  signal?: AbortSignal;
}

/**
 * Invoke a server-side op via direct HTTP. Returns the typed result or throws
 * AuthRpcError. Auth-flow only — see file docs.
 */
export async function authRpcInvoke<
  TIn extends Record<string, unknown>,
  TOut = Record<string, unknown>,
>(op: string, payload: TIn, opts: AuthRpcOptions = {}): Promise<TOut> {
  if (opts.withoutSession) return authRpcInvokeOnce(op, payload, opts, false);
  // The session's account has ENDED on this device (a vanish): refused here,
  // by name, before anything is sent; and a call in flight when the latch was set rejects as
  // the same fact, whatever the server answered for the wallet that maps to no account now.
  // MUTATION: sent all the same — "no account exists for this wallet", logged as ERROR.
  const { authStore } = await import("@/state/stores/authStore");
  const userId = authStore.getState().userId;
  assertAccountNotEnded(userId, op);
  try {
    return await authRpcInvokeOnce<TIn, TOut>(op, payload, opts, false);
  } catch (err) {
    const reason = accountEndedReason(userId);
    if (reason && userId) throw new AccountEndedError(userId, reason, op);
    throw err;
  }
}

async function authRpcInvokeOnce<
  TIn extends Record<string, unknown>,
  TOut = Record<string, unknown>,
>(op: string, payload: TIn, opts: AuthRpcOptions, alreadyRetried: boolean): Promise<TOut> {
  const handler = op.replace(/\./g, "-");
  const url = `${ENV.GATEWAY_URL}/v1/invoke/${ENV.NAMESPACE}/${handler}`;
  const timeoutMs = opts.timeoutMs ?? 15_000;

  // `timeoutMs` is an END-TO-END budget spent in two phases: acquiring a JWT,
  // then the request itself.
  //
  // It used to arm the AbortController HERE, at function entry, and acquire the
  // token afterwards — so the deadline covered work that was not the request.
  // With timeoutMs 5000 and a 4s token wait the HTTP call got 1s; when token
  // acquisition outlasted the budget the controller had already fired, `fetch`
  // rejected instantly with AbortError, and the catch reported "timed out after
  // 5000ms" for a call that had really spent 10688ms. Every duration this
  // function reports is now MEASURED — never the configured limit — and the
  // message says which phase ran out.
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;
  const remaining = () => timeoutMs - elapsed();
  // A deadline found passed far past its due time was held back by the app being
  // suspended (`suspension.ts`): INTERRUPTED, not the server's TIMEOUT.
  const timedOut = (phase: string) => {
    const spent = elapsed();
    const suspended = deadlineHeldBySuspension(startedAt, timeoutMs, startedAt + spent);
    return new AuthRpcError(
      suspended ? INTERRUPTED : "TIMEOUT",
      `RPC ${op} timed out after ${spent}ms${phase} (budget ${timeoutMs}ms)` +
        (suspended ? ": interrupted, the app was suspended" : ""),
      true,
    );
  };

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  // Auth: the session's JWT as Bearer, and nothing else — Orama 0.3 takes a
  // token only, and the JWT names the namespace itself.
  let token: string | undefined = opts.withoutSession ? undefined : (opts.bearerToken ?? undefined);
  if (!token && !opts.withoutSession) {
    // Poll the SDK client's token cache for up to ~3s — boot-time callers
    // (snapshot, push registration, useDeviceRegistration) often fire
    // before Auth.signIn finishes setting the JWT. getAuthToken also
    // skips expired tokens so we never send a dead JWT.
    const { getAuthToken } = await import("./getAuthToken");
    token = (await getAuthToken()) ?? undefined;
    if (!token && !alreadyRetried) {
      try {
        const { getJwtSessionManager } = await import("@/infrastructure/auth");
        // requestRefresh is a network round-trip carrying no deadline of its
        // own, so a wedged refresh would stall every caller of this function
        // past whatever budget they asked for. Bounded by what is left of ours.
        await withDeadline(getJwtSessionManager().requestRefresh(), remaining());
        token = (await getAuthToken()) ?? undefined;
      } catch {
        /* fall through to AUTH_REQUIRED */
      }
    }
  }

  if (remaining() <= 0) {
    throw timedOut(" acquiring an auth token");
  }
  if (token) headers.Authorization = `Bearer ${token}`;

  // The abort clock covers the request and ONLY the request, with whatever the
  // token phase left of the budget.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), remaining());
  const cancelled = () => {
    throw new AuthRpcError("ABORTED", `RPC ${op} was cancelled after ${elapsed()}ms`, false);
  };
  const onCallerAbort = () => controller.abort();
  if (opts.signal?.aborted) {
    clearTimeout(timer);
    cancelled();
  }
  opts.signal?.addEventListener("abort", onCallerAbort);

  let resp: Response;
  try {
    resp = await noStoreFetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (err) {
    if (opts.signal?.aborted) cancelled();
    if ((err as { name?: string })?.name === "AbortError") {
      throw timedOut("");
    }
    throw new AuthRpcError(
      "SERVER_ERROR",
      `network error invoking ${op}: ${(err as Error).message}`,
      true,
    );
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onCallerAbort);
  }

  let body: AckEnvelope<TOut>;
  try {
    body = (await resp.json()) as AckEnvelope<TOut>;
  } catch {
    throw new AuthRpcError(
      "SERVER_ERROR",
      `non-JSON response from ${op} (HTTP ${resp.status})`,
      true,
    );
  }

  if (!body.ok) {
    const e = refusalOf(body, resp.status);
    // No session was sent, so there is none to renew: the refusal is the answer.
    if (opts.withoutSession) {
      throw new AuthRpcError(e.code, e.message ?? `RPC ${op} failed`, e.retryable, e.details);
    }
    // 401-flavored failure: renew once through the session manager (the one
    // owner of the refresh token, which rotates on every use) and retry. Two
    // failures, kept apart: a renewal that failed leaves this 401 the answer,
    // with the renewal's own failure named on it (`refresh_failed`); a retry
    // that was sent answers for itself — its refusal (a second
    // ATTESTATION_REQUIRED, a TIER_GATE…) is never reported as this 401.
    if ((resp.status === 401 || e.code === "AUTH_REQUIRED") && !alreadyRetried) {
      let refreshFailure: string | undefined;
      try {
        const { getJwtSessionManager } = await import("@/infrastructure/auth");
        await getJwtSessionManager().requestRefresh();
      } catch (refreshErr) {
        refreshFailure = (refreshErr as Error)?.message ?? String(refreshErr);
      }
      if (refreshFailure === undefined) {
        return await authRpcInvokeOnce<TIn, TOut>(op, payload, opts, true);
      }
      throw new AuthRpcError(e.code, e.message ?? `RPC ${op} failed`, e.retryable, {
        ...e.details,
        refresh_failed: refreshFailure,
      });
    }
    // The namespace's attestation policy refused this session's token: attested in the one place a call over HTTP attests
    // (`attestForHttpRetry`), and sent again ONCE. A second refusal is the
    // answer; what cannot change is shown (AppRefusalBanner). Only the
    // session's own token is renewed so: a token the caller handed in is theirs.
    if (e.code === "ATTESTATION_REQUIRED" && !alreadyRetried && !opts.bearerToken) {
      const { authStore } = await import("@/state/stores/authStore");
      const address = authStore.getState().walletAddress;
      if (address) {
        const { attestForHttpRetry } = await import("@/infrastructure/auth/deviceAttestation");
        if (await attestForHttpRetry(address, token ?? null)) {
          return await authRpcInvokeOnce<TIn, TOut>(op, payload, opts, true);
        }
      }
    }
    // The gateway holds this session restricted (a pending device).
    // For a device AnChat has admitted that is a token that predates the
    // approval, and the refresh is what ends it: renew once, and ask again.
    // Anything the second answer says is the answer — a session that is still
    // restricted after the refresh is said by name, not retried again.
    if (isDevicePendingApprovalRefusal(e.code, resp.status) && !alreadyRetried) {
      const { getJwtSessionManager } = await import("@/infrastructure/auth");
      await getJwtSessionManager().requestRefresh();
      return await authRpcInvokeOnce<TIn, TOut>(op, payload, opts, true);
    }
    throw new AuthRpcError(e.code, e.message ?? `RPC ${op} failed`, e.retryable, e.details);
  }

  return (body.result ?? ({} as TOut)) as TOut;
}
