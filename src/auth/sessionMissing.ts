/**
 * "There is no session to present" — the one answer a storage read gives when
 * nobody is signed in. Pure: no SDK, no stores, so the avatar view and
 * the specs can both ask it.
 *
 * WHY IT HAS ITS OWN NAME. A 401 has several causes and they call for different
 * things (Orama `AuthCode`): a credential that EXPIRED is renewed, one that was
 * REVOKED ends the session, and one that was never PRESENTED — `AUTH_MISSING`,
 * "no credential was presented" — cannot change until somebody signs in. The app
 * carries no key of its own, so a storage read without a session
 * has nothing to present at all. Treating that like a slow gateway sent the
 * account picker's avatar downloads round the same refused request three times,
 * with a spinner in front of each.
 */

/** The gateway's code for a request that carried no credential (`AuthCode.Missing`). */
export const AUTH_MISSING_CODE = "AUTH_MISSING";

/**
 * Why there is no session to present. Two facts, told apart, because they are
 * waited out differently: signed out waits for a sign-in; signed in with no
 * live JWT waits for the mint that is on its way.
 */
type SessionMissingReason = "signed_out" | "no_live_jwt";

/**
 * Raised BEFORE a storage read is sent, when there is no session to send it
 * with. Carries the gateway's own code, so it classifies exactly like the
 * refusal the same read would have drawn — minus the request.
 */
export class StorageSessionMissingError extends Error {
  readonly code = AUTH_MISSING_CODE;

  constructor(readonly reason: SessionMissingReason) {
    super(
      reason === "signed_out"
        ? "No account is signed in: the storage read was not sent."
        : "The signed-in session holds no live JWT yet: the storage read was not sent.",
    );
    this.name = "StorageSessionMissingError";
  }
}

/**
 * Whether a failure means "no credential was presented" — whether we noticed
 * before sending ({@link StorageSessionMissingError}) or the gateway told us
 * after (an SDK error with code `AUTH_MISSING`). Either way the answer cannot
 * change without a session, so it is not a transient failure and no timer
 * should retry it.
 */
export function isSessionMissing(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  return (err as { code?: unknown }).code === AUTH_MISSING_CODE;
}
