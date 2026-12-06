/**
 * "This device was removed from your account", shown ONCE on the login screen
 * after the removed device has erased itself.
 *
 * IN MEMORY ONLY, and on purpose: nothing on disk may say an account was ever
 * on this phone — the erase removes the seed, the data, the session and the
 * account-picker entry, and a stored notice would be the one record left. A
 * restart forgets it, which is right: it is told once, to whoever is holding
 * the phone when the erase finishes, and then it is gone.
 */

/**
 * Which notice, two facts never one: a device the account REMOVED (it was a member,
 * so a removal its owner did not make means the recovery phrase is in someone else's hands), or
 * a phone that was never admitted (a recovery the account stopped, a join it denied), which is
 * never told that.
 */
export type RemovedDeviceNoticeKind = "removed" | "not-admitted";

let shown: RemovedDeviceNoticeKind | null = null;
const listeners = new Set<() => void>();

export const removedDeviceNotice = {
  get: (): RemovedDeviceNoticeKind | null => shown,
  /** The device just erased itself: removed by its account, or never admitted. */
  show: (kind: RemovedDeviceNoticeKind): void => {
    if (shown === kind) return;
    shown = kind;
    for (const listener of listeners) listener();
  },
  /** Told once: dismissed, and not asked again. */
  dismiss: (): void => {
    if (shown === null) return;
    shown = null;
    for (const listener of listeners) listener();
  },
  subscribe: (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
