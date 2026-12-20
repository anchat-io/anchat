/**
 * LockAwareModal — react-native's `Modal`, and nothing else, except that it
 * cannot render above the app lock.
 *
 * WHY THIS EXISTS
 *
 * The app-lock overlay is an absolutely-positioned in-tree `View`, deliberately
 * NOT a native `<Modal>`: a Modal stranded the app on a black screen after a
 * call (reproduced a second time when it was retried). But a
 * react-native `<Modal>` renders in a SEPARATE NATIVE WINDOW that composites
 * above the entire React root regardless of zIndex, so any open modal floats
 * OVER the lock. The fix took the only remaining direction: native modals hide
 * themselves while the lock is up.
 *
 * That was applied to three components by hand. Fourteen others were never
 * swept — including the full-screen attachment viewer, which meant locking the
 * app with a photo open left the photo on screen and never asked for the PIN.
 * Two of the fourteen were WRITTEN AFTER the rule existed, by someone with no
 * way to know it did. A rule that each new modal must remember is a rule that
 * will be forgotten again, so it lives here now instead: use this and the gate
 * is not something you can omit.
 *
 * `no-restricted-imports` in eslint.config.mjs blocks `Modal` from
 * "react-native" everywhere but this file and the two call-surface components
 * that must NOT be gated — see the rule's message for why they are exempt.
 *
 * Hiding is not unmounting: `visible={false}` keeps this Modal element mounted,
 * which is what MediaViewer's never-unmount rule requires. Its children are not
 * kept: React Native draws nothing for a hidden Modal (on iOS once its dismissal
 * ends), so whatever is inside mounts again at every presentation. A modal open
 * when the lock engages re-appears on unlock.
 */

// This file IS the wrapper the rule points everything else at — the one place
// the raw Modal belongs.
// eslint-disable-next-line no-restricted-imports
import { Modal, type ModalProps } from "react-native";
import { useAppLockActive } from "@/features/auth/appLock/appLockVisibility";

export function LockAwareModal({ visible, ...rest }: ModalProps) {
  const appLocked = useAppLockActive();
  return <Modal {...rest} visible={!!visible && !appLocked} />;
}
