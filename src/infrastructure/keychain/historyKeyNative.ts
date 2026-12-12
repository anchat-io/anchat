/**
 * The history key's home on the phone (`historyVault.ts`): the device-key module,
 * which keeps it where the OS releases it only while the device is unlocked. The
 * module's refusal codes become the vault's named errors here, and only here.
 */

import {
  historyKeyDelete,
  historyKeyLevel,
  historyKeyRead,
  historyKeyStore,
  isDeviceSecure,
  onDeviceLockChange,
} from "anchat-device-key";

import { logger } from "@/infrastructure/logger";
import { noteHistoryKeyPending } from "./historyKeySettle";

import {
  HistoryKeyError,
  HistoryKeyExistsError,
  HistoryLockedError,
  type HistoryKeySource,
} from "@/data/crypto/v2/historyVault";

function codeOf(err: unknown): string | null {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : null;
}

function mapped(err: unknown, what: string, rootId: string): Error {
  switch (codeOf(err)) {
    case "HISTORY_LOCKED":
      return new HistoryLockedError(what);
    // The keyguard is unlocked and the Keystore does not count it yet: the lock's wait, asked
    // again shortly (never "unavailable", which no unlock retries).
    case "HISTORY_UNLOCK_PENDING":
      // Asked again shortly, whoever read (`historyKeySettle.ts`): its success is the signal.
      noteHistoryKeyPending(rootId);
      return new HistoryLockedError(what, { pending: true });
    // The Keystore stays locked on a device the keyguard called unlocked before and after the
    // read: held back (`historyKeySettle.ts`) at once, for the phone's credential to open. A wait,
    // as every pending read: nothing fails, nothing is counted.
    case "HISTORY_KEYSTORE_LOCKED":
      noteHistoryKeyPending(rootId, { keystoreLocked: true });
      return new HistoryLockedError(what, { pending: true });
    case "HISTORY_KEY_EXISTS":
      return new HistoryKeyExistsError();
    case "HISTORY_KEY_LOST":
      return new HistoryKeyError(
        "atrest.history_key_lost",
        "the wrapped history key is on the device and the Keystore key that opens it is not",
      );
    default:
      return new HistoryKeyError(
        "atrest.history_key_unavailable",
        `${what}: ${(err as Error)?.message ?? String(err)}`,
      );
  }
}

export const nativeHistoryKeySource: HistoryKeySource = {
  // The key crosses the bridge as bytes both ways: no string of it is made here, so what the vault
  // zeroes at a lock is all of it on this side.
  async read(rootId) {
    try {
      return await historyKeyRead(rootId);
    } catch (err) {
      throw mapped(err, "the history key", rootId);
    }
  },
  async store(rootId, key) {
    try {
      await historyKeyStore(rootId, key);
    } catch (err) {
      throw mapped(err, "storing the history key", rootId);
    }
  },
  async delete(rootId) {
    await historyKeyDelete(rootId);
  },
};

/** The OS's lock and unlock, as triggers (the fact is always the key's read). */
export function onDeviceLockEvents(onLocked: () => void, onUnlocked: () => void): () => void {
  return onDeviceLockChange(onLocked, onUnlocked);
}

/**
 * Say, once per open, where the history key is guarded and whether the device can lock at
 * all: StrongBox, the TEE or secure hardware of no named kind (Android), the keychain's
 * class-A item (iOS); and `atrest.no_secure_lock` for a phone with no passcode, where the OS
 * never locks and the history key is always readable — the tier gives nothing there.
 * Facts for a device test, never a gate: a failure to ask is logged by name.
 */
export function reportHistoryKeyPosture(rootId: string): void {
  void (async () => {
    try {
      logger.info("atrest.history_key_level", { level: await historyKeyLevel(rootId) });
      if (!(await isDeviceSecure())) logger.warn("atrest.no_secure_lock", {});
    } catch (err) {
      logger.warn("atrest.history_key_posture_unread", {
        message: (err as Error)?.message ?? String(err),
      });
    }
  })();
}
