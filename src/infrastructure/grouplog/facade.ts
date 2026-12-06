/**
 * The group log's account-wide half: what exists from the
 * moment the account's stack is built, before the device serves it, because `R` is opened
 * during onboarding and during a recovery (a pending device), and what it derives must be
 * recorded then. `infra.groupLog`.
 *
 * - `recoveryKeyOpen(R, moment)`: the `group-keys` record (every moment), and for a recovery
 *   the way back's private keys (the first moment). In the record's transaction the index
 *   is owed its pin (the claim put alone, `GroupLogIndex.pinIfOwed`), so a read that
 *   answers `GROUP_INDEX_UNKNOWN` means exactly "this account never had an index".
 * - `flushOwedIndex(onProgress)`: a deliberate Forget puts every owed index entry before the
 *   wipe (`GroupLogIndex.flushOwed`), through the index of the running group-log
 *   stack (`attachIndex`); with none running, nothing is flushed and that is said.
 *
 * Nothing here opens `R` for a group: the six words are asked
 * only by the account's own recovery. A group's owner key comes from the owner roots its
 * devices hold (`ownerKeys.ts`); an account that has no `group-keys` record yet (made before
 * the group log) simply has no group index until its next recovery.
 */

import { ed25519KeyPairFromSeed } from "@/data/crypto/core";
import { constantTimeEqual } from "@/data/crypto/utils/encoding";
import { indexIdOf } from "@/data/crypto/v2/glogMember";
import type { GlogWayBackStore } from "@/data/crypto/v2/secretStore";
import type { Tx } from "@/infrastructure/db";
import type { AccountRecords } from "@/infrastructure/records/AccountRecordSync";
import type { GroupKeysAtRecoveryKey } from "@/core/use-cases/deviceAdmission/genesis";
import type { GroupLogIndex, IndexFlushOutcome } from "./GroupLogIndex";
import type { GroupLogStore } from "./GroupLogStore";
import { keepWayBackKeys, putGroupKeysRecord, type GroupKeysSource } from "./groupKeys";

type Db = { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };

export interface GroupLogFacade extends GroupKeysAtRecoveryKey {
  /** The running stack's index (`startGroupLog`), or null when it stops. */
  attachIndex(index: Pick<GroupLogIndex, "flushOwed"> | null): void;
  /** A deliberate Forget's flush of the owed index entries (never throws). */
  flushOwedIndex(
    onProgress?: (p: { put: number; owed: number }) => void,
  ): Promise<IndexFlushOutcome | { kind: "no-stack"; put: 0; owed: 0 }>;
}

/**
 * An open `R` that is not the one this account's verified roster commits to: its
 * record would be refused by every reader, so it is not written.
 */
export class GroupKeysForeignRecoveryKeyError extends Error {
  constructor() {
    super(
      "GROUP_KEYS_FOREIGN_RECOVERY_KEY: R is not the recovery key this account's roster commits to",
    );
    this.name = "GroupKeysForeignRecoveryKeyError";
  }
}

export interface GroupLogFacadeDeps {
  selfUserId: string;
  /**
   * The `recovery_pub` this device's verified own roster commits to, null while it holds none
   * (a new account before its genesis: the record is judged on read once the roster is there).
   */
  ownRecoveryPub: () => Promise<Uint8Array | null>;
  db: Db;
  records: Pick<AccountRecords, "put">;
  store: Pick<GroupLogStore, "oweIndexPin">;
  groupKeys: GroupKeysSource;
  wayBack: GlogWayBackStore;
  nowMs: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export function makeGroupLogFacade(d: GroupLogFacadeDeps): GroupLogFacade {
  let index: Pick<GroupLogIndex, "flushOwed"> | null = null;
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  return {
    recoveryKeyOpen: async (recoverySeed, moment) => {
      // The record is written only from this account's R. MUTATION: the check
      // dropped — an R of another account (an admission action through another account's
      // infra) overwrites the record with one every reader refuses.
      const committed = await d.ownRecoveryPub();
      if (committed) {
        const pub = ed25519KeyPairFromSeed(recoverySeed).publicKey;
        if (!constantTimeEqual(pub, committed)) throw new GroupKeysForeignRecoveryKeyError();
      }
      if (moment === "recovery") await keepWayBackKeys(d.wayBack, recoverySeed, d.nowMs());
      await d.db.runInTransaction(async tx => {
        const derived = await putGroupKeysRecord(tx, d.records, d.selfUserId, recoverySeed);
        // MUTATION: not owed — an account whose first group's entry never landed reads
        // GROUP_INDEX_UNKNOWN, the same answer as an account with no index at all.
        await d.store.oweIndexPin(indexIdOf(derived.index.indexSignPub), tx);
      });
      await d.groupKeys.reload();
    },
    attachIndex: next => {
      index = next;
    },
    flushOwedIndex: async onProgress => {
      if (!index) return { kind: "no-stack", put: 0, owed: 0 };
      return index.flushOwed(d.db, {
        sleep,
        timer: ms => {
          let handle: ReturnType<typeof setTimeout> | undefined;
          const wait = new Promise<void>(r => {
            handle = setTimeout(r, ms);
          });
          return { wait, cancel: () => clearTimeout(handle) };
        },
        onProgress,
      });
    },
  };
}
