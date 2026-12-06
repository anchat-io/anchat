/**
 * What a refused wallet sign-in means for the session (Orama 0.3,
 * `pkg/gateway/handlers/auth/signin_errors.go`). Pure.
 *
 * Two facts, told apart:
 *   - REFUSED: this wallet cannot sign in here as it asked — the signature does
 *     not match, the message is not one this gateway issued or names another
 *     host, sign-in is closed, the namespace belongs to someone else. A fresh
 *     challenge would be refused the same way. The session cannot be renewed.
 *   - ASK AGAIN: the challenge was spent, expired or never issued, or the
 *     message's own window passed (a slow signature, a phone that slept). The
 *     gateway's own hint for both is "ask for a new challenge" — so is ours.
 *     Everything else — a 429, a gateway that could not answer, a timeout — is
 *     transient too: clearing a session on a transient failure once sent a
 *     user whose phone had slept past the token's expiry back to the login
 *     screen.
 *
 * The gateway answers every refusal with 401 (AUTH_SIGNATURE_INVALID,
 * AUTH_MESSAGE_MALFORMED, AUTH_DOMAIN_MISMATCH) or 403 (SIGN_IN_CLOSED,
 * NAMESPACE_NOT_OWNED, NAMESPACE_UNOWNED), so the status decides — except for
 * the two ask-again codes, which come as 401 too.
 *
 * The SDK raises a typed SDKError with the refusal's `code` and `httpStatus`;
 * a caller that wraps it in a plain Error erases the difference.
 */

/** Codes a new challenge answers. */
const ASK_AGAIN = new Set(["AUTH_CHALLENGE_INVALID", "AUTH_MESSAGE_EXPIRED"]);

export function isDefinitiveSignInFailure(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const { code, httpStatus } = err as { code?: unknown; httpStatus?: unknown };
  if (typeof code === "string" && ASK_AGAIN.has(code)) return false;
  return httpStatus === 401 || httpStatus === 403;
}

/**
 * The gateway refused this DEVICE: it was revoked, and its key never signs in
 * again (Orama `ErrCodeDeviceRevoked`, `pkg/gateway/handlers/auth/device_errors.go`:
 * HTTP 403, `DEVICE_REVOKED`). A definitive refusal like the rest of them, and
 * the one that is also a FACT about the device — the account removed it —
 * where the others say only that this wallet cannot sign in here. Two facts,
 * two answers: the others sign the session out, this one erases the
 * device — wherever it is met: a signed-in refresh (JwtSessionManager), a plain
 * logout (accountTeardown) or a sign-in of a stored account (refusedSignIn).
 *
 * Keyed on the SDK error's `code` AND its 403: a `DEVICE_REVOKED` that came
 * with another status is not the gateway's answer as Orama gives it, and an
 * erase of the seed does not run on a shape nobody has seen.
 */
export function isDeviceRevokedRefusal(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const { code, httpStatus } = err as { code?: unknown; httpStatus?: unknown };
  return code === "DEVICE_REVOKED" && httpStatus === 403;
}

/**
 * What a failed sign-in of a just-imported account is, for a QR link's import:
 *   - `refused`: the gateway refused this wallet's sign-in
 *     (`isDefinitiveSignInFailure`): an answer about the account, which a link
 *     erases;
 *   - `transient`: no answer, or one that asks again — the transport (the SDK's
 *     `NetworkError`), a gateway that could not answer (5xx, 429), a call that
 *     says it may be retried (`retryable: true`), a challenge to ask for again:
 *     an outage, retried, never erased;
 *   - `local`: anything else (this phone's own fault): not about the account,
 *     never erased.
 * Read through `cause`: a caller that wraps the SDK's error keeps it there.
 */
export function signInFailureKind(err: unknown): "refused" | "transient" | "local" {
  const chain: unknown[] = [];
  for (let e: unknown = err; e && typeof e === "object" && chain.length < 6;) {
    chain.push(e);
    e = (e as { cause?: unknown }).cause;
  }
  if (chain.some(isDefinitiveSignInFailure)) return "refused";
  const transient = chain.some(e => {
    const { name, code, httpStatus, retryable } = e as {
      name?: unknown;
      code?: unknown;
      httpStatus?: unknown;
      retryable?: unknown;
    };
    if (name === "NetworkError" || code === "NETWORK_ERROR") return true;
    if (typeof httpStatus === "number" && (httpStatus >= 500 || httpStatus === 429)) return true;
    if (typeof code === "string" && ASK_AGAIN.has(code)) return true;
    return retryable === true;
  });
  return transient ? "transient" : "local";
}
