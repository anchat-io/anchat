/**
 * Thin wrapper around `react-native-capture-protection` with a
 * reference-counted block. Multiple screens can request protection in parallel
 * (e.g. when transitioning between two protected chats); the native
 * `prevent`/`allow` calls only fire on the 0↔1 transitions of the owner set.
 *
 * Why reference counting:
 *   When you swipe back from protected ChatA into protected ChatB, ChatB's
 *   `useEffect` mount can race with ChatA's cleanup. Without the counter, the
 *   cleanup of ChatA would call `allow()` AFTER ChatB called `prevent()`,
 *   leaving the user briefly unprotected. The counter keeps protection on
 *   continuously through the handoff.
 *
 * Why module-level state (instead of a context):
 *   Native protection is a process-global side effect on the underlying
 *   activity/window. A module-level set mirrors that reality and avoids the
 *   need to thread a provider through every call site.
 */

import { CaptureProtection } from "react-native-capture-protection";

const activeOwners = new Set<string>();

async function applyPrevent(): Promise<void> {
  try {
    await CaptureProtection.prevent({ screenshot: true, record: true });
  } catch (err) {
    console.warn("[ScreenCaptureBridge] prevent() failed:", err);
  }
}

async function applyAllow(): Promise<void> {
  try {
    await CaptureProtection.allow({ screenshot: true, record: true });
  } catch (err) {
    console.warn("[ScreenCaptureBridge] allow() failed:", err);
  }
}

/**
 * Acquire a screenshot/recording block on behalf of `ownerId`. Idempotent —
 * the same owner registering twice counts as one. Native call fires only on
 * 0 → 1 transition.
 */
export function acquireScreenCaptureBlock(ownerId: string): void {
  const wasEmpty = activeOwners.size === 0;
  activeOwners.add(ownerId);
  if (wasEmpty) {
    void applyPrevent();
  }
}

/**
 * Release a previously-acquired block. Native call fires only on 1 → 0
 * transition. Releasing an unknown owner is a no-op.
 */
export function releaseScreenCaptureBlock(ownerId: string): void {
  if (!activeOwners.has(ownerId)) return;
  activeOwners.delete(ownerId);
  if (activeOwners.size === 0) {
    void applyAllow();
  }
}
