/**
 * Where a teardown is, in the log.
 *
 * A logout that hung on a device left nothing to read: the bundler's last line
 * and then silence, so which step it stopped in was a guess. A teardown now says
 * which kind it is when it starts and names each phase as it enters it; the
 * LAST such line of a hung teardown is the phase it hung in.
 *
 * Through `teardownLog`, so development builds only: that a wipe is
 * running, and how far it got, is exactly what a duress wipe must not leave for
 * whoever compelled it to read.
 */

import { teardownLog } from "@/infrastructure/logger/teardownLog";

/**
 * Which teardown. "removed": this device is already removed from its account
 * (by its own roster, the gateway's word, or a logout that met it). "vanish":
 * the account is gone everywhere and this device erases it.
 */
type TeardownKind = "logout" | "forget" | "removed" | "vanish";

/**
 * The stretches a teardown moves through, in order. A teardown that skips one
 * (a removed device has no server to log out of; a vanish clears its session
 * inside the wipe) simply never names it.
 *
 * - call_end: the live call ends while the infra it rides on still runs.
 * - server_logout: the legs that talk to the gateway — JWT refresh, roster
 *   self-revoke, outbox drain, push unregister, the session logout.
 * - quiesce: every writer stops before the database is touched.
 * - wipe: caches, then (Forget, removed, vanish) the database, files and seed.
 * - session_clear: the session is cleared and the screen handed back.
 */
export type TeardownPhase = "call_end" | "server_logout" | "quiesce" | "wipe" | "session_clear";

/** The kind of a logout/forget run, from what it erases now. */
export function teardownKindOf(forgetSeed: boolean, removed: unknown): TeardownKind {
  if (removed) return "removed";
  return forgetSeed ? "forget" : "logout";
}

export function logTeardownStart(kind: TeardownKind): void {
  teardownLog.info("teardown.start", { kind });
}

export function logTeardownPhase(kind: TeardownKind, phase: TeardownPhase): void {
  teardownLog.info("teardown.phase", { kind, phase });
}
