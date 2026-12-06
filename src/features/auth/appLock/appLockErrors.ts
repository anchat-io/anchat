/**
 * Why the App Lock's stored state could not be READ. Two different
 * facts, so two different classes (a quiet shared "could not read" is what let a
 * damaged record lock its owner out with nothing to offer but Try Again):
 *
 *   - `AppLockSettingsReadError` — the store refused or failed: the Keychain /
 *     Keystore will not serve a `WHEN_UNLOCKED_THIS_DEVICE_ONLY` item while the
 *     device is locked or just restarted. TRANSIENT: reading again later works.
 *   - `AppLockStoreCorruptError` — the store answered, and what it holds is not
 *     a settings / PIN record this app wrote (not JSON, not an object, a method
 *     that does not exist). PERMANENT: reading again returns the same bytes. The
 *     way out is the one the PIN pad's "Forgot PIN?" offers: remove the account
 *     from this device, which erases and never unlocks.
 *
 * Two more, about the PIN's own record and key (pinLock.ts, pinHardware.ts):
 *
 *   - `PinRecordOutdatedError` (`pin.record_outdated`) — the store holds a PIN
 *     record of the shape builds before the hardware binding wrote (PBKDF2).
 *     It is not damage and not a wrong PIN: this build cannot check it, and
 *     never will. PERMANENT; the PIN is set again.
 *   - `PinHardwareUnavailableError` (`pin.hardware_unavailable`) — the phone's
 *     secure hardware cannot hold a PIN key (no Secure Enclave, the iOS
 *     Simulator, a Keystore that would keep it in software). No PIN can be set
 *     on this phone; there is no software key to fall back to.
 *
 * No dependencies on purpose: the resolver classifies by `instanceof` and must
 * not import the PIN module (which pulls in native crypto).
 */

/** The stored settings could not be read from the store (transient). */
export class AppLockSettingsReadError extends Error {
  constructor(
    readonly rootId: string,
    cause: unknown,
  ) {
    super(`app lock settings could not be read: ${String(cause)}`);
    this.name = "AppLockSettingsReadError";
  }
}

/** The store answered with something this app did not write (permanent). */
export class AppLockStoreCorruptError extends Error {
  constructor(
    readonly record: "settings" | "pin",
    readonly rootId: string,
    detail: string,
  ) {
    super(`app lock ${record} record is corrupt: ${detail}`);
    this.name = "AppLockStoreCorruptError";
  }
}

/** A PIN record of the shape before the hardware binding (permanent; set the PIN again). */
export class PinRecordOutdatedError extends Error {
  readonly code = "pin.record_outdated";
  constructor(
    readonly kind: "unlock" | "duress",
    readonly rootId: string,
  ) {
    super(`pin.record_outdated: the ${kind} PIN record predates the hardware binding`);
    this.name = "PinRecordOutdatedError";
  }
}

/** The secure hardware cannot hold a PIN key. Refused by name, never answered in software. */
export class PinHardwareUnavailableError extends Error {
  readonly code = "pin.hardware_unavailable";
  constructor(detail: string) {
    super(`pin.hardware_unavailable: ${detail}`);
    this.name = "PinHardwareUnavailableError";
  }
}
