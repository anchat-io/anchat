/**
 * The account-records root, as a device holds it: NOT held.
 *
 * The root derives from the account seed (`deriveRecordsRoot`), so it is held the way every
 * other seed-derived key is: the seed is read from the Keychain when a record is sealed or
 * opened, the root derived, used for that batch, and both are wiped before the call returns
 * (the `signOwnRenewal` pattern: a cold key is never a module variable).
 *
 * The record-ID key is the one derivative a caller may keep for the life of a stack
 * (`AccountRecordSync`): it only maps (kind, key) to the id the server files a record under,
 * opens nothing, and the plaintext of every record is on this device's disk anyway. It is
 * derived through `withRoot` like the rest.
 *
 * TWO FACTS, TWO ANSWERS. No signed-in account and no seed on this device are refusals by
 * name (`RecordsRootUnavailableError`); a LOCKED Keychain is `KeychainLockedError`, which
 * `SeedStorage.loadSeed` throws as itself, so a caller can wait for the unlock instead of
 * reading the lock as a missing seed.
 */

import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { loadRecordsRoot } from "@/data/crypto/v2/accountIdentityStore";
import { deriveRecordsRoot } from "@/data/crypto/v2/accountRecord";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";

export type RecordsRootUnavailable = "no-account" | "seed-absent";

export class RecordsRootUnavailableError extends Error {
  readonly reason: RecordsRootUnavailable;
  constructor(reason: RecordsRootUnavailable) {
    super(`account-records-root-unavailable: ${reason}`);
    this.name = "RecordsRootUnavailableError";
    this.reason = reason;
  }
}

export interface RecordsRootSource {
  /** Run `work` with this account's records root; the root and the seed are wiped when it settles. */
  withRoot<T>(work: (root: Uint8Array) => T | Promise<T>): Promise<T>;
}

/** The root of the signed-in account (`rootId` names its seed in SeedStorage). */
export function seedRecordsRoot(
  rootId: () => string | null,
  loadSeed: (rootId: string) => Promise<Uint8Array | null> = id => SeedStorage.loadSeed(id),
): RecordsRootSource {
  return {
    async withRoot(work) {
      const id = rootId();
      if (!id) throw new RecordsRootUnavailableError("no-account");
      const seed = await loadSeed(id);
      if (!seed) throw new RecordsRootUnavailableError("seed-absent");
      let root: Uint8Array | null = null;
      try {
        // Every entry into seed-derived key material runs the boot entropy check
        // (selfAccountIdentity's reason): ordering is not something to depend on.
        runRngHealthCheck();
        root = deriveRecordsRoot(seed);
        return await work(root);
      } finally {
        seed.fill(0);
        root?.fill(0);
      }
    },
  };
}

/**
 * The root of the signed-in account as the device KEEPS it (`accountIdentityStore.ts`): derived once from the seed when it was saved, and
 * readable after the first unlock, without the seed. It stays at that tier because
 * locked paths need it: every ring key derives from it, and a ring is opened on a
 * locked phone (an Android incoming call, an iPhone's `ring.end`, the extension's
 * ring directory, a door hand-over the background door pass queues). What the
 * composition root reads; `seedRecordsRoot` is the same from a seed in hand.
 */
export function keptRecordsRoot(
  rootId: () => string | null,
  loadRoot: (rootId: string) => Promise<Uint8Array | null> = loadRecordsRoot,
): RecordsRootSource {
  return {
    async withRoot(work) {
      const id = rootId();
      if (!id) throw new RecordsRootUnavailableError("no-account");
      const root = await loadRoot(id);
      if (!root) throw new RecordsRootUnavailableError("seed-absent");
      try {
        return await work(root);
      } finally {
        root.fill(0);
      }
    },
  };
}
