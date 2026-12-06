/**
 * Re-hands this device's CURRENT sender key to the member devices still owed it, without
 * waiting for the next send.
 *
 * The send path hands a reused epoch to the devices that hold no record of it
 * (`groupBodySealer`, `owedKeyDevices`). That is the only place the question was asked, so a
 * member whose roster arrived AFTER the epoch was minted (an introduced co-member, whose door
 * and roster come late) waited for the author's next send; a quiet author, or a send whose
 * answer is `reused` and found nothing owed, never handed it. The member then kept every
 * message of the author `awaiting-key`.
 *
 * ONE RULE, TWO ASKERS: `owedKeyDevices` decides who is owed; this reconcile and the send both
 * ask it. It steps NO chain: the key is read as it stands (`loadOwn`), its distribution built
 * from its public half exactly as `sendGroupMessage` builds `current`, and the copies are
 * queued and recorded in this reconcile's own transaction. A key bound to a head the chain has
 * left, or due for rotation, is not handed out: the next send mints a new epoch and
 * distributes that one.
 *
 * WHEN IT RUNS (the composition root): a door arrives for a user, a peer's roster lands, the
 * account goes live. Single flight per conversation: a request that arrives while one runs
 * runs once more after it, because the one running may have read before the change.
 */

import type { Tx } from "@/infrastructure/db";
import type { SenderKeyRecipientRepository } from "@/data/repositories/SenderKeyRecipientRepository";
import { senderKeyPublicHalf } from "@/data/crypto/v2/senderKey";
import type { SenderKeyDistribution } from "@/data/crypto/v2/senderKeyDistribution";
import { senderKeyRotationDue } from "@/data/crypto/v2/senderKeyRotation";
import { senderKeyRotationThresholds } from "@/config/senderKeyRotation";
import { distributeSenderKey } from "@/core/use-cases/groups/distributeSenderKey";
import type { MemberTrust, PrivateGroupChain } from "@/core/use-cases/groups/distributeSenderKey";
import { queueSenderKeyDistribution } from "@/core/use-cases/groups/queueSenderKeyDistribution";
import { localMemberTrust } from "@/core/use-cases/deviceIdentity/memberTrust";
import type { LocalMemberTrustDeps } from "@/core/use-cases/deviceIdentity/memberTrust";
import { recordHandOver } from "@/infrastructure/crypto/GroupMessageCryptoAdapter";
import {
  owedKeyDevices,
  wantTrust,
  type GroupBodySealerDeps,
} from "@/infrastructure/crypto/groupBodySealer";
import { logger } from "@/infrastructure/logger";
import { DOORS_CHANGED } from "@/infrastructure/delivery/doorKeeper";
import { SENDER_TRUST_REVIEWED } from "@/infrastructure/delivery/wireDelivery";
import { PEER_ROSTER_ADVANCED } from "@/data/crypto/v2/peerTrust";

export interface SenderKeyRehanderDeps extends GroupBodySealerDeps {
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
  senderKeyRecipients: GroupBodySealerDeps["senderKeyRecipients"] &
    Pick<SenderKeyRecipientRepository, "forgetRefusedOf">;
  /** The private groups this device holds an own sender key for. */
  conversationIds: () => Promise<string[]>;
}

export interface SenderKeyRehander {
  /** One conversation, or every one this device holds an own key for. */
  rehand(conversationId?: string): Promise<void>;
  /**
   * A roster review of `userId` (a device its list did not name may be named now): the refused
   * hand-overs to its devices are owed again at once, and the re-hand runs.
   */
  peerReviewed(userId: string): Promise<void>;
  /**
   * One conversation re-handed for a device that asked (`group.key-want`): answers whether
   * that device (`userId:deviceId`) was handed the key. False when the re-hand's guards handed
   * nothing (a rotation due, the head moved, the server clock unmeasured, no trust).
   */
  rehandAnswering(conversationId: string, device: string): Promise<boolean>;
}

function sameHash(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function makeSenderKeyRehander(deps: SenderKeyRehanderDeps): SenderKeyRehander {
  const trustDeps: LocalMemberTrustDeps = { selfUserId: deps.selfUserId, ...deps.trust };
  /**
   * conversation → whether another run was asked while this one ran, and the devices its runs
   * handed the key to.
   */
  const running = new Map<
    string,
    { again: boolean; handed: Set<string>; done: Promise<Set<string>> }
  >();

  /** One re-hand of one conversation; answers the devices (`userId:deviceId`) it handed to. */
  async function rehandOnce(conversationId: string): Promise<ReadonlySet<string>> {
    const none: ReadonlySet<string> = new Set();
    return deps.db.runInTransaction(async tx => {
      await deps.refuseIfStopped(tx);
      const verdict = await deps.chainFor(conversationId, tx);
      if (verdict.kind !== "verified") return none;
      if (!verdict.members.every(m => (m as { status?: unknown }).status !== undefined))
        return none;
      const chain = verdict as PrivateGroupChain;
      if (!deps.serverClock.measured()) return none;
      const nowMs = deps.serverClock.nowMs();
      const nowIso = deps.nowIso();

      const loaded = await deps.keys.loadOwn(
        conversationId,
        deps.selfUserId,
        deps.selfDeviceId,
        tx,
      );
      if (!loaded) return none;
      const key = loaded.key;
      // A key for a head the chain has left, or one a send is about to replace, is nobody's
      // to be handed: that send mints and distributes its own.
      if (!sameHash(key.groupStateHash, chain.head)) return none;
      if (senderKeyRotationDue(key, nowMs, senderKeyRotationThresholds()) !== null) return none;
      // A rotation the log owes (a departure since the key was minted) is a send about to
      // replace it too. A membership hash recurs: a member removed and invited back makes the
      // head the key was bound to again, and the key the departed held would be handed back.
      // MUTATION: not asked — the re-admitted member is handed the key in use at its removal.
      if (await deps.keys.rotationOwed(conversationId, tx)) return none;

      const half = senderKeyPublicHalf(key);
      const current: SenderKeyDistribution = {
        groupId: conversationId,
        epoch: key.epoch,
        senderUserId: deps.selfUserId,
        senderDeviceId: deps.selfDeviceId,
        chainKey: half.chainKey,
        signingPublicKey: half.signingPublicKey,
        messageNumber: half.messageNumber,
        groupStateHash: chain.head,
        // Bound at the tail now: the key's hash is the membership in force there (checked above).
        ...(chain.log ? { groupStateRev: chain.log.headRev } : {}),
      };

      const trusts = new Map<string, MemberTrust | null>();
      const trustOf = async (userId: string): Promise<MemberTrust | null> => {
        if (!trusts.has(userId)) trusts.set(userId, await localMemberTrust(userId, trustDeps, tx));
        return trusts.get(userId) ?? null;
      };
      const owing = await owedKeyDevices(
        { conversationId, epoch: key.epoch, chain, nowMs },
        deps,
        trustOf,
        tx,
      );
      const owed = owing.owed;
      if (owing.noTrust.length > 0) wantTrust(deps, conversationId, owing.noTrust, tx);
      if (owed.size === 0) return none;

      const fanOut = await distributeSenderKey(
        { distribution: current, chain: owing.chain, onlyDevices: owed, nowIso, nowMs },
        {
          selfUserId: deps.selfUserId,
          selfDeviceId: deps.selfDeviceId,
          nowMs: () => nowMs,
          trustFor: trustOf,
        },
      );
      await recordHandOver(
        conversationId,
        { mintReason: null, epoch: key.epoch, distribution: null, current },
        fanOut,
        tx,
        nowIso,
        { senderKeyRecipients: deps.senderKeyRecipients },
      );
      if (fanOut.copies.size > 0) {
        await queueSenderKeyDistribution(
          conversationId,
          { distributionId: deps.newDistributionId(), copies: fanOut.copies },
          tx,
          deps.outbox,
          deps.sealSenderKeyCopy,
        );
      }
      logger.info("groupCrypto.rehanded_key", {
        conversationId,
        epoch: key.epoch,
        owed: owed.size,
        queued: fanOut.copies.size,
        by: "reconcile",
      });
      return new Set(fanOut.copies.keys());
    });
  }

  function rehandConversation(conversationId: string): Promise<Set<string>> {
    const flight = running.get(conversationId);
    if (flight) {
      flight.again = true;
      return flight.done;
    }
    const entry: { again: boolean; handed: Set<string>; done: Promise<Set<string>> } = {
      again: false,
      handed: new Set(),
      done: Promise.resolve(new Set()),
    };
    entry.done = (async () => {
      try {
        do {
          entry.again = false;
          for (const d of await rehandOnce(conversationId)) entry.handed.add(d);
        } while (entry.again);
        return entry.handed;
      } finally {
        running.delete(conversationId);
      }
    })();
    running.set(conversationId, entry);
    return entry.done;
  }

  return {
    async peerReviewed(userId) {
      // MUTATION: the refusals kept — a re-hand refused for a device not listed yet waits out
      //   the hour's backoff, or a door that never comes, after the review that lists it.
      const forgot = await deps.db.runInTransaction(tx =>
        deps.senderKeyRecipients.forgetRefusedOf(userId, deps.nowIso(), tx),
      );
      if (forgot > 0) await this.rehand();
    },
    async rehandAnswering(conversationId, device) {
      return (await rehandConversation(conversationId)).has(device);
    },
    async rehand(conversationId) {
      const ids = conversationId ? [conversationId] : await deps.conversationIds();
      const failures: unknown[] = [];
      for (const id of ids) {
        try {
          await rehandConversation(id);
        } catch (err) {
          // One group's failure is named and does not stop the others; the first is rethrown
          // after them so the caller's own failure handler sees it.
          logger.warn("groupCrypto.rehand_failed", {
            conversationId: id,
            error: err instanceof Error ? err.message : String(err),
          });
          failures.push(err);
        }
      }
      if (failures.length > 0) throw failures[0];
    },
  };
}

/**
 * What asks for a re-hand: a door arrived (a copy that waited for a contact door can go, and a
 * member's roster may be readable through it), or a peer's roster landed (a member who was not
 * addressable now is). Returns the unsubscribe.
 */
export function wireSenderKeyRehand(input: {
  emitter: { on(topic: string, handler: (payload: unknown) => void): () => void };
  rehander: Pick<SenderKeyRehander, "rehand" | "peerReviewed">;
  /** Runs one re-hand under the stack's lifetime, naming a failure. */
  run: (label: string, work: () => Promise<void>) => void;
}): () => void {
  const offDoors = input.emitter.on(DOORS_CHANGED, () =>
    input.run("group.rehand_doors", () => input.rehander.rehand()),
  );
  const offRoster = input.emitter.on(PEER_ROSTER_ADVANCED, () =>
    input.run("group.rehand_roster", () => input.rehander.rehand()),
  );
  // A review of a member's roster, whatever it found: what was refused for that member is
  // owed again (`peerReviewed`).
  const offReview = input.emitter.on(SENDER_TRUST_REVIEWED, payload => {
    const userId = (payload as { userId?: unknown } | undefined)?.userId;
    if (typeof userId !== "string" || userId === "") return;
    input.run("group.rehand_review", () => input.rehander.peerReviewed(userId));
  });
  return () => {
    offDoors();
    offRoster();
    offReview();
  };
}
