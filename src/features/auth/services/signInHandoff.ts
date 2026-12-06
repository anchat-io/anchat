/**
 * The pause between a finished sign-in and the chats opening: the picker's
 * green ring closes inside it. One value for the four places the auth flow waits before
 * `router.replace("/(tabs)")` (the picker's sign-in, a recovery, a new account's finish, a
 * local resume), so the ring and the wait cannot drift apart.
 *
 * It is the spinner's own threshold (`motion.spinner.showAfter`, 300 ms): long enough for the
 * ring (`motion.duration.normal`) to close, short enough to read as no wait.
 * `picker-sign-in-ring.test.ts` holds the ring inside it.
 */

import { motion } from "@/ui/theme/motion";

export const SIGN_IN_HANDOFF_MS = motion.spinner.showAfter;

/** Waits out the handoff. */
export function waitForSignInHandoff(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, SIGN_IN_HANDOFF_MS));
}

/**
 * Whether the auth store says the TAPPED account (its `rootId`) is signed in: another account's
 * state never turns the picker's ring green. A sign-in that fails after the flow set its state
 * clears the loading, which takes the ring away.
 */
export function landedFor(
  state: { status: string; rootId: string | null },
  rootId: string | undefined,
): boolean {
  return state.status === "authenticated" && !!rootId && state.rootId === rootId;
}
