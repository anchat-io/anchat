/**
 * Keeps App Lock from firing while the system permission dialog is up. The dialog pauses the activity, which the lock reads as the app
 * leaving; the voice memo already suppresses it for that reason. The flag lives in
 * the BiometricAuth provider, so the provider registers its accessors here once
 * and the permissions module wraps EVERY prompt it shows, not each call site.
 *
 * The previous value is restored, not `false`: a caller that suppressed the lock
 * for its own reason (a recording that goes on after the prompt) keeps it.
 *
 * With no provider mounted there is no lock to fire, so the prompt runs as it is.
 */
export interface BackgroundLockGuard {
  get(): boolean;
  set(suppressed: boolean): void;
}

let guard: BackgroundLockGuard | null = null;

/** Registered by the provider; the returned function removes only its own entry. */
export function registerBackgroundLockGuard(next: BackgroundLockGuard): () => void {
  guard = next;
  return () => {
    if (guard === next) guard = null;
  };
}

export async function withPromptLockSuppressed<T>(run: () => Promise<T>): Promise<T> {
  const held = guard;
  if (!held) return run();
  const before = held.get();
  held.set(true);
  try {
    return await run();
  } finally {
    held.set(before);
  }
}
