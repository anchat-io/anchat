/**
 * What runs `useOramaPushRegistration`'s one step (the device's own side of push; no
 * registration under the account exists any more), and when the auth store's publishes count as
 * a sign-in.
 */

/** Why the push hook's step runs. */
export type RegisterReason =
  /** The hook mounted. */
  | "mount"
  /** The signed-in account changed, or an account signed in (`signInChanged`). */
  | "signed-in"
  /** The notification permission became granted (the prompt, or Settings on return). */
  | "permission-granted"
  /** The transport handed out a new address (an FCM token rotation). */
  | "registration-replaced"
  /** The device provisioned, or the infra was rebuilt: it may be a device of its account now. */
  | "provisioned"
  /** This device's standing moved: it may have to leave push. */
  | "standing";

export interface AuthSnapshot {
  status: string;
  userId: string | null;
}

/**
 * The auth store publishes on every change of any of its fields; only an account signing in, or
 * the signed-in account changing, is a reason to run.
 */
export function signInChanged(prev: AuthSnapshot, next: AuthSnapshot): boolean {
  if (next.status !== "authenticated" || !next.userId) return false;
  // MUTATION: every publish while signed in counts — a run per field change.
  return prev.status !== "authenticated" || prev.userId !== next.userId;
}
