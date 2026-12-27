/**
 * Erase one root from this phone, when nobody is signed in to it: the orphan-seed sweep (an
 * import or an erase cut short), the iPhone reinstall rule (the Keychain an app deleted left
 * behind), and the account tap that finds an account whose seed is gone. One function, so none of
 * them carries a shorter copy of the list.
 *
 * In order:
 *   1. the App Lock state, through its own rule (`clearAllAppLockState`): while the root is still
 *      listed it only records the clear as owed, and leaves the lock as it is;
 *   2. the root's session slot (the SDK's refresh token in the secure store, its tokens in the
 *      phone store), so no session of an erased root can be refreshed;
 *   3. the durable erase (`purgeWalletArtifactsDurable`): the seed and every key, the registry
 *      entry, the root unlisted LAST; a refused delete stays owed in the ledger for the retry;
 *   4. the App Lock rule again: the root is gone now, so the clear happens for real (or stays
 *      owed, and the lock's own resolve finishes it).
 *
 * Steps 1, 2 and 4 are each said by name when they fail and never stop the erase: the seed must go.
 * Nothing here speaks outside a development build (`teardownLog`).
 */
import { teardownLog } from "@/infrastructure/logger/teardownLog";

export interface EraseRootDeps {
  clearLock: (rootId: string) => Promise<void>;
  clearSessionKeys: (rootId: string) => Promise<void>;
  purge: (rootId: string, now: number) => Promise<void>;
}

/** The app's own steps, loaded when an erase runs (none of them is needed at launch otherwise). */
export function appEraseRootDeps(): EraseRootDeps {
  return {
    clearLock: async rootId =>
      (await import("@/features/auth/appLock/clearAppLockState")).clearAllAppLockState(rootId),
    // The session store's own clear of one root, on an adapter of its own: the connection's
    // adapter holds no more of another root than its name, so none is built for this.
    clearSessionKeys: async rootId => {
      const { AsyncStorageAdapter } = await import("@/infrastructure/sdk/AsyncStorageAdapter");
      await new AsyncStorageAdapter().clearSessionKeysForRootId(rootId);
    },
    purge: async (rootId, now) =>
      (await import("./walletArtifacts")).purgeWalletArtifactsDurable(rootId, now),
  };
}

export async function eraseRootFromDevice(
  rootId: string,
  now: number,
  deps: EraseRootDeps = appEraseRootDeps(),
): Promise<void> {
  const step = async (name: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (err) {
      teardownLog.error("teardown.erase_root_step_failed", err, { step: name });
    }
  };
  // MUTATION: the lock left — the next account made from this root's words opens under it.
  await step("app-lock-owed", () => deps.clearLock(rootId));
  // MUTATION: the session slot left — an erased root's refresh token stays in the secure store.
  await step("session-keys", () => deps.clearSessionKeys(rootId));
  await deps.purge(rootId, now);
  await step("app-lock", () => deps.clearLock(rootId));
}
