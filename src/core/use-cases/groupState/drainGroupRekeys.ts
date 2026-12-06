/**
 * Pay down the re-keys a device revocation left owed (migrations 0062, 0063).
 *
 * Run right after a revocation and again after every settled sync, so a group
 * that could not be re-keyed — offline, a chain this device could not verify
 * yet, an app killed halfway — is retried until it is, rather than logged once
 * and forgotten.
 *
 * WHAT PAYS THE DEBT. A re-key link works because members answer it by
 * re-reading the author's roster before they mint (`refreshHeadAuthor`), and
 * find the revoked device gone. Two things follow, and each was once assumed
 * rather than checked:
 *
 *   - The link must not be proposed before the REVOCATION has landed. The two
 *     travel on different outbox lanes; a link that reached members first
 *     would send them to re-read a roster still listing the device, and they
 *     would hand it the new keys.
 *   - The debt is paid when OUR link is on the chain, not when it is queued.
 *     Another member may win the same position; their link moves the head, but
 *     members then re-read THEIR roster, not ours. So a lost position is
 *     proposed again on top of the winner.
 *
 * A group also leaves the list when it has no chain (nothing was ever keyed to
 * one), or when this account is no longer in it (its keys are no longer ours
 * to retire).
 */

import type { Tx } from "@/infrastructure/db";
import type {
  GroupRekeyOwedRepository,
  OwedRekey,
} from "@/data/repositories/GroupRekeyOwedRepository";
import type { ExtendGroupStateDeps } from "./extendGroupState";
import { groupStateIdempotencyKey } from "./appendGroupStateLink";
import { refreshGroupState } from "./refreshGroupState";
import { rekeyGroupsAfterRevocation } from "./rekeyGroupsAfterRevocation";

interface DrainGroupRekeysDeps extends ExtendGroupStateDeps {
  owed: Pick<GroupRekeyOwedRepository, "list" | "clear" | "markProposed">;
  /** The groups this account is an active member of now. */
  activeGroupIds: () => Promise<string[]>;
  /** The version of our roster the server serves now, verified as ours; null if none. */
  servedOwnRosterVersion: () => Promise<number | null>;
}

interface DrainGroupRekeysInput {
  selfUserId: string;
  selfAccountPublicKey: Uint8Array;
  nowIso: string;
}

interface DrainGroupRekeysResult {
  /** Re-key links queued this pass, and the chain position each claims. */
  proposed: Array<{ conversationId: string; seq: number }>;
  /** Debts paid this pass, and by what. */
  paid: Array<{ conversationId: string; by: "landed" | "no-chain" | "left" }>;
  /** Still owed, and what it waits for. */
  waiting: Array<{ conversationId: string; outcome: string }>;
}

export async function drainGroupRekeys(
  input: DrainGroupRekeysInput,
  deps: DrainGroupRekeysDeps,
): Promise<DrainGroupRekeysResult> {
  const result: DrainGroupRekeysResult = { proposed: [], paid: [], waiting: [] };
  const owed = await deps.owed.list();
  if (owed.length === 0) return result;

  const active = new Set(await deps.activeGroupIds());
  const revocation = revocationGate(input.selfUserId, deps);
  const toPropose: string[] = [];

  for (const row of owed) {
    const { conversationId } = row;
    if (!active.has(conversationId)) {
      result.paid.push({ conversationId, by: "left" });
      continue;
    }
    const gate = await revocation(row.afterRosterVersion);
    if (gate !== "landed") {
      result.waiting.push({ conversationId, outcome: gate });
      continue;
    }
    if (row.pendingSeq !== null) {
      const status = await proposalStatus(row, input, deps);
      if (status === "landed") {
        result.paid.push({ conversationId, by: "landed" });
        continue;
      }
      if (status !== "lost") {
        result.waiting.push({ conversationId, outcome: status });
        continue;
      }
    }
    toPropose.push(conversationId);
  }

  if (toPropose.length > 0) {
    const proposed = await rekeyGroupsAfterRevocation({ ...input, groupIds: toPropose }, deps);
    result.proposed.push(...proposed.extended);
    for (const n of proposed.notExtended) {
      if (n.outcome === "no-chain")
        result.paid.push({ conversationId: n.conversationId, by: "no-chain" });
      else result.waiting.push(n);
    }
  }

  if (result.paid.length > 0 || result.proposed.length > 0) {
    await deps.db.runInTransaction(async (tx: Tx) => {
      for (const p of result.paid) await deps.owed.clear(p.conversationId, tx);
      for (const p of result.proposed) await deps.owed.markProposed(p.conversationId, p.seq, tx);
    });
  }
  return result;
}

export type GateOutcome =
  "landed" | "revocation-in-flight" | "revocation-failed" | "revocation-not-served";

/**
 * Has the server taken the roster this re-key answers? The outbox is asked
 * first — it knows without a round trip, and the answer while the revocation
 * is still queued is the common one. Only when the row is gone (pruned once
 * synced) is the server asked, once per pass.
 */
export function revocationGate(
  selfUserId: string,
  deps: {
    outbox: { findLatestRosterOp: DrainGroupRekeysDeps["outbox"]["findLatestRosterOp"] };
    servedOwnRosterVersion: DrainGroupRekeysDeps["servedOwnRosterVersion"];
  },
): (afterRosterVersion: number) => Promise<GateOutcome> {
  let served: Promise<number | null> | null = null;
  return async afterRosterVersion => {
    // 0: owed before the version was recorded, or by nothing that waits.
    if (afterRosterVersion <= 0) return "landed";
    const row = await deps.outbox.findLatestRosterOp("device.revoke", afterRosterVersion);
    if (row?.status === "SYNCED") return "landed";
    if (row?.status === "PENDING" || row?.status === "INFLIGHT") return "revocation-in-flight";
    // Visible, not retried around: a revocation the server refused leaves the
    // device on the roster, and re-keying would hand it the new keys anyway.
    if (row?.status === "FAILED") return "revocation-failed";
    served ??= deps.servedOwnRosterVersion();
    const version = await served;
    return version !== null && version >= afterRosterVersion ? "landed" : "revocation-not-served";
  };
}

/**
 * Where our proposed link stands. Still queued is answered locally; anything
 * else is read from the chain the server serves, verified — a link authored by
 * us is our signature, which no server can produce, so finding one at or past
 * the position we proposed is proof it landed.
 */
async function proposalStatus(
  row: OwedRekey,
  input: DrainGroupRekeysInput,
  deps: DrainGroupRekeysDeps,
): Promise<"landed" | "lost" | string> {
  const seq = row.pendingSeq as number;
  const queued = await deps.outbox.findByOpAndKey(
    "group-state.publish",
    groupStateIdempotencyKey(row.conversationId, seq),
  );
  if (queued?.status === "PENDING" || queued?.status === "INFLIGHT") return "proposal-in-flight";

  const { verdict, links } = await refreshGroupState(
    {
      conversationId: row.conversationId,
      selfUserId: input.selfUserId,
      selfAccountPublicKey: input.selfAccountPublicKey,
    },
    deps,
  );
  if (verdict.kind !== "verified") return `unverifiable: ${verdict.kind}`;
  if (links.some(l => l.seq >= seq && l.authorUserId === input.selfUserId)) return "landed";
  // Someone else's link holds the position: propose again, on top of it.
  if (links.length > seq) return "lost";
  // Not on the chain and not queued. A refused publish that did not lose a
  // position is not one a second identical proposal would fix — say so.
  return queued?.status === "FAILED" ? "proposal-failed" : "proposal-not-served";
}
