/**
 * setupMark: whether an account on this install has been
 * through the "Set up your phone" step, or had nothing to be asked. The ONE place
 * the mark's key and value are spelled; the gate and the trial welcome use
 * `isPermissionsSetupDone` and `markPermissionsSetupDone` only.
 *
 * One mark per ACCOUNT on the install (`perm_setup.v2.<rootId>`): a second account
 * signed in on the same phone is shown the step too (the mark
 * was per install and a second account never saw it). Kept in the phone store,
 * a row in its file, which is in the app sandbox an uninstall erases, because it
 * stands for OS permissions that an uninstall resets too: a Keychain item would
 * outlive the app on iOS and skip the step on a reinstall. A sign-out and a Vanish of another account keep it
 * (`logoutKeptStorage`, `vanishUserService`); the account's own erase removes it
 * (`purgeWalletArtifacts`, by rootId).
 *
 * Two facts, never one: nothing stored is "not done"; a store that cannot be read,
 * or a value this app did not write, THROWS. The caller treats that as unknown,
 * and an unknown mark never shows the step (not knowing whether the owner was told
 * is not permission to tell them again).
 */
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";

/** Every account's mark starts with this; the sweeps keep it by prefix. */
export const PERMISSIONS_SETUP_PREFIX = "perm_setup.v2.";

export function permissionsSetupKey(rootId: string): string {
  return `${PERMISSIONS_SETUP_PREFIX}${rootId}`;
}

const DONE_VALUE = "done";

/** The mark holds something this app did not write. Permanent; the same bytes read again. */
export class PermissionsSetupMarkCorruptError extends Error {
  constructor() {
    super("the permissions setup mark holds a value this app did not write");
    this.name = "PermissionsSetupMarkCorruptError";
  }
}

/**
 * The install's mark from older builds (one for every account). An install that answered the step
 * under it is not asked again: on the first read of any account's mark, every account on the
 * install (the device registry, and the one asking) gets its own mark, and the old one goes.
 */
export const LEGACY_PERMISSIONS_SETUP_KEY = "perm_setup.v1";

async function migrateLegacyMark(rootId: string): Promise<boolean> {
  const legacy = await phoneStorage.getItem(LEGACY_PERMISSIONS_SETUP_KEY);
  if (legacy === null) return false;
  if (legacy !== DONE_VALUE) throw new PermissionsSetupMarkCorruptError();
  // The registry read throws rather than answer "no accounts": a mark not written for an account
  // is the step shown again, so a failed read leaves the old mark for the next read to carry.
  const { SeedStorage } = await import("@/data/crypto/mnemonic/SeedStorage");
  const accounts = await SeedStorage.readDeviceAccountsStrict();
  const roots = new Set([rootId, ...accounts.map(a => a.rootId).filter(Boolean)]);
  for (const root of roots) await phoneStorage.setItem(permissionsSetupKey(root), DONE_VALUE);
  await phoneStorage.removeItem(LEGACY_PERMISSIONS_SETUP_KEY);
  return true;
}

export async function isPermissionsSetupDone(rootId: string): Promise<boolean> {
  const raw = await phoneStorage.getItem(permissionsSetupKey(rootId));
  if (raw === DONE_VALUE) return true;
  if (raw !== null) throw new PermissionsSetupMarkCorruptError();
  // MUTATION: no migration — every member who answered the step under v1 is asked again.
  return migrateLegacyMark(rootId);
}

const markListeners = new Set<() => void>();

/**
 * Called each time a mark is written, after the write landed. A reader that
 * asked before the step was answered learns the change here (the step is drawn OVER the chat list, so the trial welcome had read "not
 * done" under it and never asked again until the route changed).
 */
export function subscribePermissionsSetupMark(listener: () => void): () => void {
  markListeners.add(listener);
  return () => {
    markListeners.delete(listener);
  };
}

/** The step was answered (or had nothing to ask) for this account on this install. */
export async function markPermissionsSetupDone(rootId: string): Promise<void> {
  await phoneStorage.setItem(permissionsSetupKey(rootId), DONE_VALUE);
  for (const listener of [...markListeners]) listener();
}

/** The account's erase (`purgeWalletArtifacts`): its mark goes with it. */
export async function erasePermissionsSetupMark(rootId: string): Promise<void> {
  await phoneStorage.removeItem(permissionsSetupKey(rootId));
}
