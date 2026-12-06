/**
 * A lost roster change is rebuilt as the account, whose secret opens only unlocked. The rebuild that meets the lock is OWED, durably
 * (`roster_rebuild_owed`, migration 0322): a restart before the unlock keeps it, and the first
 * unlock after the open runs it (CompositionRoot: `HISTORY_UNLOCKED`, and the start when the
 * device is already unlocked). The run that rebuilds takes the row once the identity opened, so
 * two runs at once rebuild once, and a rebuild that meets the lock again is owed again.
 */
import type { AccountIdentityKeyPair } from "@/data/crypto/v2/accountIdentity";
import { AccountIdentityLockedError } from "@/data/crypto/v2/accountIdentityStore";
import type {
  OwedRosterRebuild,
  RosterRebuildOwedRepository,
} from "@/data/repositories/RosterRebuildOwedRepository";

export interface OwedRosterRebuildDeps {
  owed: Pick<RosterRebuildOwedRepository, "owe" | "take">;
  /**
   * The account identity, opened for this rebuild: `AccountIdentityLockedError` while the
   * device is locked, null when this device holds none.
   */
  openIdentity: () => Promise<AccountIdentityKeyPair | null>;
  /** The rebuild itself, signed with the identity handed (zeroed by the caller after it). */
  rebuild: (lost: OwedRosterRebuild, identity: AccountIdentityKeyPair) => Promise<void>;
  nowIso: () => string;
}

/**
 * - `rebuilt`: the rebuild ran (its own failure goes up as it is);
 * - `owed`: the identity is locked; the rebuild is a row until the unlock;
 * - `taken`: an owed run found the row gone: another run is rebuilding it.
 */
export type RosterRebuildStep = "rebuilt" | "owed" | "taken";

/**
 * Rebuild one lost change, or owe it to the unlock. `fromOwed`: this is a run of an owed row,
 * which rebuilds only if it is the one that takes it.
 */
export async function rebuildOrOwe(
  lost: OwedRosterRebuild,
  fromOwed: boolean,
  deps: OwedRosterRebuildDeps,
): Promise<RosterRebuildStep> {
  let identity: AccountIdentityKeyPair | null;
  try {
    identity = await deps.openIdentity();
  } catch (err) {
    if (err instanceof AccountIdentityLockedError) {
      await deps.owed.owe(lost.outboxId, lost.op, deps.nowIso());
      return "owed";
    }
    throw err;
  }
  try {
    if (fromOwed && !(await deps.owed.take(lost.outboxId))) return "taken";
    if (!identity) throw new Error("no account identity to sign the rebuilt roster change");
    await deps.rebuild(lost, identity);
    return "rebuilt";
  } finally {
    identity?.secretKey.fill(0);
  }
}
