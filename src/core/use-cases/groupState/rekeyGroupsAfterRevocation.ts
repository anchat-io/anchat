/**
 * Retire every group key a revoked device could still hold.
 *
 * Revoking a device removes it from this account's roster, so nobody hands it
 * anything new. But it keeps what it already has — the sender keys of every
 * member of every group it was in, and the archive keys of public ones — and
 * members reuse a sender key until something makes them mint. A revoked device
 * that can still fetch ciphertext would go on reading.
 *
 * WHY THE CHAIN AND NOT A NEW MECHANISM. Membership is a set of ACCOUNTS, so a
 * revocation changes nobody's membership — but every key already rotates when
 * a group's head moves: each sender mints a new epoch for the new head, the
 * archive key is re-minted for it, and both are handed only to the devices
 * current rosters list. So this appends a SAME-MEMBERSHIP link to each group
 * this account is in, authored by us (any member of the previous state may
 * author; the server only serialises positions), and lets that existing logic
 * do the retiring. Rooms follow their parent: their keys are bound to the
 * parent group's head.
 *
 * Every group is attempted; one that cannot be extended — a chain this device
 * cannot verify, a group with no chain yet — is reported, never allowed to
 * stop the others.
 */

import { extendGroupState, type ExtendGroupStateDeps, type ExtendResult } from "./extendGroupState";

interface RekeyGroupsInput {
  selfUserId: string;
  selfAccountPublicKey: Uint8Array;
  /** Every group (not room) this account is an active member of. */
  groupIds: readonly string[];
  nowIso: string;
}

interface RekeyGroupsResult {
  /** Groups a re-key link was proposed for, and the chain position it claims. */
  extended: Array<{ conversationId: string; seq: number }>;
  /** Groups whose keys could not be retired, and why — for the log and the screen. */
  notExtended: Array<{ conversationId: string; outcome: string }>;
}

export async function rekeyGroupsAfterRevocation(
  input: RekeyGroupsInput,
  deps: ExtendGroupStateDeps,
): Promise<RekeyGroupsResult> {
  const result: RekeyGroupsResult = { extended: [], notExtended: [] };
  for (const conversationId of input.groupIds) {
    let outcome: ExtendResult | { kind: "failed"; reason: string };
    try {
      outcome = await extendGroupState(
        {
          conversationId,
          selfUserId: input.selfUserId,
          selfAccountPublicKey: input.selfAccountPublicKey,
          rekey: true,
          nowIso: input.nowIso,
        },
        deps,
      );
    } catch (err) {
      outcome = { kind: "failed", reason: err instanceof Error ? err.message : String(err) };
    }
    if (outcome.kind === "extended") result.extended.push({ conversationId, seq: outcome.seq });
    else {
      const reason = "reason" in outcome ? `${outcome.kind}: ${outcome.reason}` : outcome.kind;
      result.notExtended.push({ conversationId, outcome: reason });
    }
  }
  return result;
}
