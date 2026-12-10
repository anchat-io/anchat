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

import { AppState, type AppStateStatus } from "react-native";
import { CaptureProtection } from "react-native-capture-protection";
import { logger } from "@/infrastructure/logger";

const activeOwners = new Set<string>();
/**
 * Whether the native block is in force for the owners held. The owner set is per
 * process; the native flag is per window (Android: per Activity), and a `prevent` asked
 * for while there is no Activity (a call answered from a push or the lock screen) is
 * rejected and was lost for good. A rejected `prevent` leaves this false, and the app's
 * next `active` applies it; every `active` with owners held asserts it again (it is
 * idempotent on both platforms), so an Activity made again gets it too.
 */
let applied = false;
/** `prevent` calls on their way: a window made now may not carry the flag yet. */
let inFlight = 0;
let appStateSub: { remove(): void } | null = null;

/** What the native block is doing, as a screen that must open after it reads it. */
export interface ScreenCaptureState {
  applied: boolean;
  /** A `prevent` is on its way: a window (an Android dialog) created now may miss it. */
  pending: boolean;
  /** The last `prevent` the platform refused, with owners held: the block is not in force. */
  failed: boolean;
}

/** The last `prevent` was refused and owners are held (cleared by a success or the release). */
let failed = false;
let snapshot: ScreenCaptureState = { applied: false, pending: false, failed: false };
const listeners = new Set<() => void>();

function publish(): void {
  const next = { applied, pending: inFlight > 0, failed };
  if (
    next.applied === snapshot.applied &&
    next.pending === snapshot.pending &&
    next.failed === snapshot.failed
  ) {
    return;
  }
  snapshot = next;
  for (const l of listeners) l();
}

/** The native block's state now (stable between changes, for `useSyncExternalStore`). */
export function screenCaptureState(): ScreenCaptureState {
  return snapshot;
}

/** Hear every change of `screenCaptureState`. Returns the unsubscribe. */
export function subscribeScreenCapture(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

async function applyPrevent(): Promise<void> {
  inFlight += 1;
  publish();
  try {
    await CaptureProtection.prevent({ screenshot: true, record: true });
    // A release that came while this was on its way already allowed.
    applied = activeOwners.size > 0;
    failed = false;
  } catch (err) {
    applied = false;
    failed = activeOwners.size > 0;
    // The platform's cause, at ERROR: the screen is NOT protected while it holds.
    logger.error("screenshot_block.prevent_failed", { error: String(err) });
  } finally {
    inFlight -= 1;
    publish();
  }
}

async function applyAllow(): Promise<void> {
  applied = false;
  failed = false;
  publish();
  try {
    await CaptureProtection.allow({ screenshot: true, record: true });
  } catch (err) {
    console.warn("[ScreenCaptureBridge] allow() failed:", err);
  }
}

/**
 * The app came to the front with owners held: the block is asserted again, whatever was
 * applied before. MUTATION: 0↔1 only — a block rejected without an Activity is never
 * applied, and the call answered from the lock screen can be captured.
 */
function onAppState(next: AppStateStatus): void {
  if (next !== "active" || activeOwners.size === 0) return;
  if (!applied) logger.info("screenshot_block.applied_late", {});
  void applyPrevent();
}

function watchAppState(): void {
  if (appStateSub) return;
  appStateSub = AppState.addEventListener("change", onAppState);
}

/**
 * Acquire a screenshot/recording block on behalf of `ownerId`. Idempotent —
 * the same owner registering twice counts as one. Native call fires on the
 * 0 → 1 transition, and again on every `active` while owners are held.
 */
export function acquireScreenCaptureBlock(ownerId: string): void {
  watchAppState();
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

/** Whether the native block is in force now (a spec's read). */
export function screenCaptureBlockApplied(): boolean {
  return applied;
}
