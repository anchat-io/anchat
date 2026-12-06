/**
 * In-memory expo-secure-store.
 *
 * The real module is a native Keychain / Keystore bridge and cannot load under
 * Node. What matters for the purge tests is not the storage — it is the FAILURE:
 * a Keychain that refuses a delete while the device is locked is the whole
 * reason the retry exists, and it is not reproducible on a device on demand.
 *
 * `__failDeletes` makes it reproducible. Nothing else here is embellished.
 */
const store = new Map();
let failDeletes = null; // null = behave; string = throw with this message
let failDeletesFor = null; // null = every key; string = only keys containing it
const hangs = []; // reads that never settle until released
let failReads = null; // same, for reads: a locked device refuses them
let failReadsFor = null; // null = every key; string = only keys containing it
let failWrites = null; // same, for writes (a counter that cannot be persisted)
let failWritesFor = null;

module.exports = {
  __esModule: true,
  getItemAsync: async key => {
    const hang = hangs.find(h => key.includes(h.keySubstring));
    if (hang) await hang.released;
    if (failReads && (failReadsFor === null || key.includes(failReadsFor))) {
      const err = new Error(failReads);
      err.code = "errSecInteractionNotAllowed";
      throw err;
    }
    return store.has(key) ? store.get(key) : null;
  },
  setItemAsync: async (key, value) => {
    if (failWrites && (failWritesFor === null || key.includes(failWritesFor))) {
      const err = new Error(failWrites);
      err.code = "errSecInteractionNotAllowed";
      throw err;
    }
    store.set(key, String(value));
  },
  deleteItemAsync: async key => {
    if (failDeletes && (failDeletesFor === null || key.includes(failDeletesFor))) {
      const err = new Error(failDeletes);
      err.code = "errSecInteractionNotAllowed";
      throw err;
    }
    store.delete(key);
  },
  AFTER_FIRST_UNLOCK: "afterFirstUnlock",
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: "afterFirstUnlockThisDeviceOnly",
  WHEN_UNLOCKED: "whenUnlocked",

  /** Test-only. Pass a message to make every delete throw; null to stop. */
  __failDeletes: (message, onlyKeysWith = null) => {
    failDeletes = message;
    failDeletesFor = message ? onlyKeysWith : null;
  },
  /** Test-only. Reads of keys containing `keySubstring` never settle until the returned function is called. */
  __hangReads: keySubstring => {
    let release;
    const released = new Promise(resolve => (release = resolve));
    const hang = { keySubstring, released };
    hangs.push(hang);
    return () => {
      hangs.splice(hangs.indexOf(hang), 1);
      release();
    };
  },
  /** Test-only. Pass a message to make reads throw (only keys containing `onlyKeysWith`, when given); null to stop. */
  __failReads: (message, onlyKeysWith = null) => {
    failReads = message;
    failReadsFor = message ? onlyKeysWith : null;
  },
  /** Test-only. Pass a message to make writes throw (only keys containing `onlyKeysWith`, when given); null to stop. */
  __failWrites: (message, onlyKeysWith = null) => {
    failWrites = message;
    failWritesFor = message ? onlyKeysWith : null;
  },
  __store: store,
};
