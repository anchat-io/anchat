/**
 * keychainLock — pure, dependency-free classification of a Keychain/SecureStore
 * "device is locked" failure. Lives in @/shared (no I/O, no state) so the
 * low-level data layer (SeedStorage) and the feature auth service
 * (WalletAuthService) can both import it without a cycle or a layering breach.
 *
 * Why this exists: credential reads must distinguish three states —
 *   ABSENT  → return null/false  (genuinely missing → re-onboard)
 *   LOCKED  → throw KeychainLockedError  (exists but not readable until the
 *             device is unlocked → wait + retry, NEVER clearSession)
 *   present → the value
 * Conflating LOCKED with ABSENT is what makes a cold-boot-locked / VoIP wake
 * tear the session down (clearSession) and log the user out.
 */

/** Thrown when a Keychain read fails because the device is LOCKED, not absent. */
export class KeychainLockedError extends Error {
  readonly code = "KEYCHAIN_LOCKED" as const;
  constructor(cause?: unknown) {
    super("Keychain is locked — item exists but not readable until device unlock");
    this.name = "KeychainLockedError";
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

/**
 * ALLOWLIST predicate: true ONLY for a keychain/SecureStore error meaning
 * "device locked, item not readable yet" — never for genuine absence, a corrupt
 * value, or any other failure. Anything not matched is treated as a real error
 * (NOT a lock), so a misclassification can never silently swallow a true
 * corruption into an infinite "locked" park.
 *
 * iOS surface (verified, expo-secure-store 15.x SecureStoreExceptions.swift):
 * a locked-device read of an AFTER_FIRST_UNLOCK_* item rejects with the message
 * "User interaction is not allowed." (errSecInteractionNotAllowed / -25308) —
 * the exact string observed on-device in the iPhone cold-wake logs. Android
 * KeyStore lock semantics differ; AppState→active is the cross-platform
 * recovery floor, so the iOS match is kept tight rather than over-broad.
 */
export function isKeychainLockError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof KeychainLockedError) return true;
  const anyErr = err as { message?: unknown; code?: unknown };
  const msg = typeof anyErr.message === "string" ? anyErr.message.toLowerCase() : "";
  const code =
    typeof anyErr.code === "string" || typeof anyErr.code === "number" ? String(anyErr.code) : "";
  return (
    msg.includes("user interaction is not allowed") ||
    msg.includes("interactionnotallowed") ||
    code === "errSecInteractionNotAllowed" ||
    code === "-25308"
  );
}

/**
 * Whether `err` is a wait for the device's unlock: a keychain item not readable yet
 * (`isKeychainLockError`), or the history key held back (`HistoryLockedError`, read by its
 * code so this file stays free of imports). For callers that say such a wait at info and run
 * again at the unlock, apart from a failure.
 */
export function isDeviceLockWait(err: unknown): boolean {
  if (isKeychainLockError(err)) return true;
  return (err as { code?: unknown } | null)?.code === "HISTORY_LOCKED";
}
