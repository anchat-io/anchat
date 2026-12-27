/**
 * The sweeps of what belongs to accounts no longer on this device, in order, once per process.
 *
 * Run at launch, once the phone store opened (`AuthProvider`, through `startLaunchSweepsAtOpen` and
 * `runLaunchSweeps`), or, when the phone store could not be opened and the person reset it, right
 * after the reset (`phoneStoreReset.ts`), before the store opens again. Whichever comes first runs
 * them; the other finds them run, so the launch's start at the open after a reset does not run
 * them again under a sign-in that may be starting (`sweepOrphanSeeds` runs before anything of this
 * run imports).
 *
 * Each reads the accounts STRICTLY and stops by throwing when they cannot be told: "could not
 * tell" is never "no accounts".
 */
import {
  readAccountIdsOnDevice,
  readAccountsOnDevice,
  sweepFilesOfUnknownAccounts,
  sweepPickerAvatarsOfUnknownAccounts,
} from "@/features/settings/services/eraseAccountFiles";
import { sweepOrphanSeeds } from "@/features/settings/services/walletArtifacts";
import { keyStore } from "@/data/crypto/keys/KeyStore";
import { sweepDeviceKeysOfUnknownAccounts } from "@/infrastructure/auth/deviceSessionKey";

/** The account sweeps started in this process (at launch, or after a reset). */
let accountSweepsStarted = false;

/** The chain itself, every time it is called. */
export async function runAccountSweeps(): Promise<void> {
  // Databases and files of accounts no longer on this device — what a
  // Forget, Vanish or destruct could not finish. Every launch.
  // Both read the accounts STRICTLY (readAccountsOnDevice): a registry
  // that cannot be read stops both sweeps, never reads as "no accounts".
  // By the ids alone (readAccountIdsOnDevice): no sealed name is opened, so the
  // login screen's own read of the accounts never queues behind these.
  await sweepFilesOfUnknownAccounts(async () => (await readAccountIdsOnDevice()).userIds);
  // The picker's copies of avatars, named by root id.
  await sweepPickerAvatarsOfUnknownAccounts(async () => (await readAccountIdsOnDevice()).rootIds);
  // The seeds no registered account owns and no import here is writing:
  // an import whose sign-in never landed. Launch
  // only, before anything of this run imports.
  await sweepOrphanSeeds(async () => (await readAccountIdsOnDevice()).rootIds);
  const { rootIds } = await readAccountIdsOnDevice();
  await keyStore.sweepKeysForUnknownAccounts(rootIds);
  // The device key each account's session is bound to.
  await sweepDeviceKeysOfUnknownAccounts(async () => (await readAccountsOnDevice()).solAddresses);
}

/** The chain, unless it was started already in this process. */
export function accountSweepsOnce(): Promise<void> {
  // MUTATION: run again at AuthProvider's first mount after a reset — the orphan-seed sweep
  //   runs beside a sign-in that is starting.
  if (accountSweepsStarted) return Promise.resolve();
  accountSweepsStarted = true;
  return runAccountSweeps();
}
