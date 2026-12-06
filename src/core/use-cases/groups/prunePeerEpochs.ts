/**
 * Deleting a peer's retired sender-key epochs once nothing can still need them.
 *
 * A peer's epoch was kept for ever: the prune existed and nothing called it,
 * because no window had been chosen. The window is not chosen here either — it
 * is read off what can still bring this device a message sealed under the
 * epoch, and each of those is a fact the device holds:
 *
 *   1. RETIRED. The sender can no longer seal under the chain, so only a
 *      message sealed BEFORE can still need it. Three facts say so, any one of
 *      them is enough, and each is a fact this device holds:
 *        - SUPERSEDED: a later epoch of the same sender device is
 *          held here (`retired_at`, stamped when it landed). That device
 *          deletes its own retired epoch at once.
 *        - MEMBER LEFT: the sender's membership of the conversation
 *          ended, by the server's word, and has not begun again. No later epoch
 *          ever comes for a member who is out, so the LAST chain was kept for
 *          ever. The end is the membership row's seq, the anchor a conversation
 *          wipe uses (`left_seq`, never `left_at`: a tap writes `left_at`
 *          before the server answers). A re-join moves the row past that seq
 *          and the end stops counting; the chain it brings is a later epoch,
 *          and the old one follows SUPERSEDED.
 *        - DEVICE REVOKED: this device's verified view of the
 *          sender's roster revokes the sender device (`roster_revoked_ids`,
 *          cumulative). A replaced phone gets no later epoch either.
 *      The two ends are dated by when this device first applied them
 *      (`left_seen_at`, `revoked_seen_at`) — never by a time the sender or the
 *      payload states — and counted from there by 2., exactly as `retired_at`.
 *      A conversation WE left is not this: the erase removes every chain of it
 *      (`DELETE FROM sender_keys` in the wipe), and what a re-join keeps are
 *      the keys of the membership that began.
 *
 *   2. OLDER THAN ANY MESSAGE THAT CAN STILL EXIST. The server blanks a
 *      private group's body 30 days after it took it (`prune-message-bodies`),
 *      and `SKIP_TTL` is fixed at that same 30 days as "the oldest message
 *      that can still exist" — the age past which a key kept for a message not
 *      yet arrived is deleted. A retired chain is exactly such a key: one for
 *      every position of the epoch this device never saw. So the window is
 *      `SKIP_TTL_MS` (not a number of its own), counted from the later of the
 *      retirement (or the end of its sender) and the chain's last open (a
 *      straggler opened after the retirement keeps the keys it walked past for
 *      their own `SKIP_TTL`).
 *      Judged on the SERVER's clock, measured within the day, as the purge of
 *      a retired signed prekey is: a phone clock days out must not
 *      delete a key.
 *
 *   3. EVERYTHING ALREADY ON ITS WAY HAS BEEN TAKEN. A full sync of every
 *      topic and the owed queue each finished a pass that BEGAN after
 *      the window ended (`retry_barrier`). A body created on the server after
 *      the retirement — a straggler the sender's outbox sent late — is owed to
 *      this device until it acknowledges it, so it has been taken, and opened
 *      (which moves `updated_at` and takes the chain out of the candidates).
 *      A device that comes back after a month away keeps every retired epoch
 *      until its first catch-up is done.
 *
 *   4. NOTHING STORED UNOPENED NEEDS IT. No stored group row names that
 *      (sender device, epoch) with a verdict reached WITHOUT the chain: none
 *      recorded yet, `awaiting-key`, or `retired-epoch` — the only verdicts
 *      holding the chain can change. A row the chain itself refused (a
 *      replay, tamper, a key handed past it) is not opened by keeping it, and
 *      pins nothing. A row this build cannot read pins every retired epoch of
 *      its conversation: what it names is unknown, and a signed prekey is
 *      held for the same reason.
 *
 * WHAT IS NOT NEEDED, AND WHY IT DOES NOT HOLD AN EPOCH
 *
 *   - The author answers a group retry with that message's own
 *     key, never a reseal under any epoch, and the landing does not need the
 *     chain (`landKeyAnswer` compares a held chain's signing key, if held). So
 *     a straggler that still arrives after its epoch went is `retired-epoch`,
 *     a group-class retry — the repair the system already has.
 *   - A public group's history is opened by archive keys, never by a
 *     sender chain; its bodies are not blanked, and none of this touches them.
 *   - A history page or a snapshot brings only bodies the server still holds:
 *     created before the retirement, they are blanked by 2.; created after,
 *     they were owed (3.).
 *
 * The one residue, stated: a message the sender SEALED under the old epoch and
 * whose outbox then held it for more than 30 days before the server took it
 * (no lower bound on `sent_at` is enforced at create). The same residue is
 * accepted for skipped keys; a retry request heals it within its own 7-day window.
 *
 * No timer. The prune is tried when the facts in 3. move — a full sync or an
 * owed drain finishing — and does nothing until all four hold. One prune for
 * all three ends: they differ only in what retires the chain.
 */

import type { Tx } from "@/infrastructure/db";
import type {
  PeerChainEnd,
  RetiredPeerChain,
  SenderKeyRepository,
} from "@/data/repositories/SenderKeyRepository";
import type {
  MessageRepository,
  UnopenedGroupVerdict,
} from "@/data/repositories/MessageRepository";
import { SELF, type RetryBarrierRepository } from "@/data/repositories/MessageRetryRepository";
import { GROUP_V2_ENCRYPTION_VERSION, parseGroupPayload } from "@/data/crypto/v2/groupEnvelope";
import { SEALED_MESSAGE_PREFIX } from "@/data/crypto/v2/secretStore";
import { SKIP_TTL_MS } from "@/data/crypto/v2/skippedKeys";

/** How long a retired peer epoch outlives its retirement: the skipped keys' `SKIP_TTL`. */
export const PEER_EPOCH_KEEP_MS = SKIP_TTL_MS;
/** A server time older than this does not decide the deletion of a key (as for a signed prekey). */
const FRESH_SERVER_TIME_MS = 24 * 60 * 60 * 1000;

export interface PrunePeerEpochsDeps {
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  senderKeys: Pick<SenderKeyRepository, "listRetiredPeerChains" | "deleteRetiredPeerChain">;
  messages: Pick<MessageRepository, "listUnopenedGroupVerdicts">;
  barrier: Pick<RetryBarrierRepository, "factsFor">;
  clock: { nowMs(): number; measuredWithin(maxAgeMs: number): boolean };
  /** This account and device; null before the device is provisioned. */
  self: () => Promise<{ userId: string; deviceId: string } | null>;
}

interface KeptPeerEpochs {
  conversationId: string;
  /** How many retired epochs of it stay. */
  chains: number;
  why: "named-by-unopened" | "unreadable-unopened";
}

type PrunePeerEpochsOutcome =
  | { kind: "not-provisioned" }
  | {
      kind: "deferred";
      why: "no-fresh-server-time" | "never-synced" | "owed-never-drained";
    }
  | {
      kind: "pruned";
      cutoffIso: string;
      deleted: number;
      /** `deleted`, by the fact that listed each chain. */
      deletedBy: Record<PeerChainEnd, number>;
      kept: KeptPeerEpochs[];
    };

/**
 * Whether a verdict was reached WITHOUT the chain the row names — the only
 * kind a held chain can change. `receiveGroupMessage` answers `awaiting-key`
 * and `retired-epoch` only when it found no chain for that epoch; every other
 * answer was given with the chain in hand (or before any chain mattered).
 */
export function verdictWithoutChain(v: Pick<UnopenedGroupVerdict, "state" | "reason">): boolean {
  if (v.state === null) return true;
  if (v.state === "awaiting-key") return true;
  return v.reason === "retired-epoch";
}

const chainKey = (senderUserId: string, senderDeviceId: string, epoch: number) =>
  `${senderUserId}|${senderDeviceId}|${epoch}`;

/**
 * The (sender device, epoch) pairs the unopened rows of one conversation still
 * need, or "unreadable" when one of them could need any.
 */
export function epochsNeededBy(
  rows: readonly UnopenedGroupVerdict[],
  conversationId: string,
): Set<string> | "unreadable" {
  const needed = new Set<string>();
  for (const row of rows) {
    // A blanked body (`expired`) is opened by nothing, whatever it said.
    if (row.encrypted_content === "") continue;
    if (!verdictWithoutChain(row)) continue;
    let context;
    try {
      context = parseGroupPayload(row.encrypted_content).context;
    } catch {
      // Not swallowed: the caller keeps every retired epoch of the
      // conversation for it and says so.
      return "unreadable";
    }
    // Delivered under another group's name: no chain of this one opens it.
    if (context.groupId !== conversationId) continue;
    needed.add(chainKey(context.senderUserId, context.senderDeviceId, context.epoch));
  }
  return needed;
}

export async function prunePeerEpochs(deps: PrunePeerEpochsDeps): Promise<PrunePeerEpochsOutcome> {
  const self = await deps.self();
  if (!self) return { kind: "not-provisioned" };
  if (!deps.clock.measuredWithin(FRESH_SERVER_TIME_MS)) {
    return { kind: "deferred", why: "no-fresh-server-time" };
  }
  const serverNowMs = deps.clock.nowMs();
  const facts = await deps.barrier.factsFor([SELF]);
  const synced = facts.get(`${SELF}|synced`);
  if (synced === undefined) return { kind: "deferred", why: "never-synced" };
  const owed = facts.get(`${SELF}|mailbox-drained`);
  if (owed === undefined) return { kind: "deferred", why: "owed-never-drained" };

  // ONE CUTOFF HOLDS 2. AND 3. TOGETHER: a chain whose two stamps are at or
  // before it had its window end before the server's now AND before both
  // passes began.
  const windowEndMs = Math.min(serverNowMs, Date.parse(synced), Date.parse(owed));
  const cutoffIso = new Date(windowEndMs - PEER_EPOCH_KEEP_MS).toISOString();

  const candidates = await deps.db.runInTransaction(tx =>
    deps.senderKeys.listRetiredPeerChains(self.userId, self.deviceId, cutoffIso, tx),
  );
  const byConversation = new Map<string, RetiredPeerChain[]>();
  for (const c of candidates) {
    const list = byConversation.get(c.conversation_id) ?? [];
    list.push(c);
    byConversation.set(c.conversation_id, list);
  }

  let deleted = 0;
  const deletedBy: Record<PeerChainEnd, number> = {
    superseded: 0,
    "member-left": 0,
    "device-revoked": 0,
  };
  const kept: KeptPeerEpochs[] = [];
  for (const [conversationId, chains] of byConversation) {
    // One transaction per conversation: the unopened rows are read and the
    // chains deleted on one view, and a long pass never holds the write lane
    // across every group.
    const outcome = await deps.db.runInTransaction(async tx => {
      const rows = await deps.messages.listUnopenedGroupVerdicts(
        conversationId,
        GROUP_V2_ENCRYPTION_VERSION,
        SEALED_MESSAGE_PREFIX,
        tx,
      );
      const needed = epochsNeededBy(rows, conversationId);
      if (needed === "unreadable") {
        return { gone: [], kept: chains.length, why: "unreadable-unopened" as const };
      }
      const gone: PeerChainEnd[] = [];
      let stay = 0;
      for (const chain of chains) {
        if (needed.has(chainKey(chain.sender_user_id, chain.sender_device_id, chain.epoch))) {
          stay += 1;
          continue;
        }
        if (await deps.senderKeys.deleteRetiredPeerChain(chain, self, cutoffIso, tx)) {
          gone.push(chain.ended_by);
        }
      }
      return { gone, kept: stay, why: "named-by-unopened" as const };
    });
    deleted += outcome.gone.length;
    for (const by of outcome.gone) deletedBy[by] += 1;
    if (outcome.kept > 0) {
      kept.push({ conversationId, chains: outcome.kept, why: outcome.why });
    }
  }
  return { kind: "pruned", cutoffIso, deleted, deletedBy, kept };
}
