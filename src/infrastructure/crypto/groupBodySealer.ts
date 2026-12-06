/**
 * The author's half of a private group's sender-key adapter, as the delivery plane asks
 * for it (`GroupBodySealer`): step this device's chain ONCE for an act's framed
 * plaintext and hand back the group payload every member's deposit will wrap. It is the
 * mirror of `groupPayloadOpener.ts`, and like it is `sendGroupMessage` — the one place an
 * own chain is read, minted and stepped — behind the port, and nothing else.
 *
 * ONE STEP, THEN ONLY WRAPS. The planner runs this at PLAN time, in the plan's own
 * transaction, and the payload is kept on the row (`planRow`): every recipient's deposit
 * wraps the same ciphertext at its slot, and a retry or a re-seal past the accept window
 * wraps it again. Nothing after the plan reaches this module, so nothing after it can step
 * the chain a second time. A plan that is rolled back rolls the chain step back with it.
 *
 * THE KEY IS PART OF THE SAME TRANSACTION. When the head moved, the epoch is rotated or this
 * is the first send, `sendGroupMessage` mints a new epoch; its distribution is queued here as
 * one `group.sender-key` control row per recipient device (C3's `queueSenderKeyDistribution`,
 * the carrier plans each) together with the record of who now holds the epoch. A device owed
 * the epoch already in use (a new device, a refused hand-over) is handed it the same way.
 * The record and its rows commit with the chain, or none of them does.
 *
 * WHAT THIS DOES NOT DO, ON PURPOSE. No network: it runs inside a transaction, where a fetch
 * would hold the write lane across a round trip and any read not made through `tx` would queue
 * behind the transaction that waits for it. So the head is C1's local chain, a recipient is a
 * member whose roster this device already holds, and an unmeasured server clock stops the send
 * by name (`ServerTimeUnknownError`, retried) instead of stamping a key by the phone's clock. A
 * member this device holds no roster for is reported by name and handed the key at a later send
 * (it is not recorded as holding it). No profile grant rides the key: a co-member is given the
 * profile through the door, and a grant is read through a fresh connection.
 */

import type { Tx } from "@/infrastructure/db";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { encodeGroupPayload } from "@/data/crypto/v2/groupEnvelope";
import { liveDevices } from "@/data/crypto/v2/roster";
import type { SenderKeyStore } from "@/data/crypto/v2/senderKeyStore";
import { senderKeyRotationThresholds } from "@/config/senderKeyRotation";
import type { ChainVerdict } from "@/data/crypto/v2/groupState";
import { blockedByRecord } from "@/infrastructure/delivery/doorKeeper";
import type { GroupBodySealer } from "@/infrastructure/delivery/interfaces";
import { logger } from "@/infrastructure/logger";
import { ServerTimeUnknownError } from "@/infrastructure/time/ServerClock";
import {
  distributeSenderKey,
  keyRecipients,
  type MemberTrust,
  type PrivateGroupChain,
} from "@/core/use-cases/groups/distributeSenderKey";
import { owedSenderKeyDevices } from "@/core/use-cases/groups/owedSenderKeyDevices";
import { queueSenderKeyDistribution } from "@/core/use-cases/groups/queueSenderKeyDistribution";
import { sendGroupMessage } from "@/core/use-cases/groups/sendGroupMessage";
import {
  localMemberTrust,
  type LocalMemberTrustDeps,
} from "@/core/use-cases/deviceIdentity/memberTrust";
import { GroupStateUnsendableError } from "@/infrastructure/crypto/GroupMessageCrypto";
import { recordHandOver } from "@/infrastructure/crypto/GroupMessageCryptoAdapter";
import type { GroupMessageKeyRepository } from "@/data/repositories/RetryRecordRepositories";
import type { SenderKeyRecipientRepository } from "@/data/repositories/SenderKeyRecipientRepository";
import type { OutboxOpInput } from "@/infrastructure/sync/types";
import { keyNotOwedTo } from "@/data/repositories/groupMemberVanished";

export interface GroupBodySealerDeps {
  keys: SenderKeyStore;
  selfUserId: string;
  selfDeviceId: string;
  /** A removed or displaced device seals nothing, as the deposit seal refuses. */
  refuseIfStopped: (tx: Tx) => Promise<void>;
  /** The group log's membership for a group or its room, read through `tx` (`privateChainVerdict`). */
  chainFor: (conversationId: string, tx: Tx) => Promise<ChainVerdict>;
  /** Judging time and a minted key's stamp: the SERVER's clock, measured or refused. */
  serverClock: { measured(): boolean; nowMs(): number };
  nowIso: () => string;
  /** The rosters this device holds, read through `tx`. */
  trust: Omit<LocalMemberTrustDeps, "selfUserId"> &
    Partial<Pick<LocalMemberTrustDeps, "selfUserId">>;
  senderKeyRecipients: Pick<
    SenderKeyRecipientRepository,
    "sessionsFor" | "record" | "retireBefore"
  >;
  groupMessageKeys: Pick<GroupMessageKeyRepository, "save">;
  outbox: { enqueue(tx: Tx, op: OutboxOpInput): Promise<{ outbox_id: string }> };
  /** Seals bytes under this device's own key (a key row waits in the outbox for its door). */
  sealKeyBytes: (bytes: Uint8Array) => string;
  /** Seals a sender-key distribution copy under this device's own key (`sealSenderKeyCopy`). */
  sealSenderKeyCopy: (copy: Uint8Array) => string;
  /** Fresh chain key and signing seed, behind the RNG health check. */
  freshChainMaterial: () => { chainKey: Uint8Array; signingSeed: Uint8Array };
  newDistributionId: () => string;
  /**
   * Key recipients this device holds no verified roster for: asked for after `tx` commits
   * (never inside it: a roster read is the network). Required, not optional: a member left
   * without trust reads nothing of this device's epoch.
   */
  trustWanted: (conversationId: string, userIds: readonly string[], tx: Tx) => void;
}

/** Name the members a key is owed to and not addressable, and have their trust asked for. */
export function wantTrust(
  deps: Pick<GroupBodySealerDeps, "trustWanted">,
  conversationId: string,
  userIds: readonly string[],
  tx: Tx,
): void {
  for (const user of userIds) {
    logger.warn("groupCrypto.key_owed_no_trust", { conversationId, user });
  }
  deps.trustWanted(conversationId, userIds, tx);
}

/**
 * The chain as the key is owed from it: without the members whose vanish this device VERIFIED
 * (globally, or through this group's own pin: `keyNotOwedTo`). A head can go on
 * listing a vanished account (a vanished owner nobody may remove, a removal on its way); it is
 * handed nothing and its trust is never asked for. The server's word alone (`isUserPurged`)
 * removes nobody here: that member's door is asked for the proof (`vanishedMembersPass`).
 * The binding stays the chain's own head, as for a blocked member.
 */
export async function keyOwedChain(
  conversationId: string,
  chain: PrivateGroupChain,
  tx: Tx,
): Promise<PrivateGroupChain> {
  const gone = await keyNotOwedTo(
    tx,
    conversationId,
    chain.members.map(m => m.userId),
  );
  if (gone.size === 0) return chain;
  return {
    ...chain,
    members: chain.members.filter(
      m => !gone.has(m.userId),
    ) as unknown as PrivateGroupChain["members"],
  };
}

/**
 * The devices of the accepted members that hold no record of this epoch (or whose hand-over
 * was refused long enough ago), and the members whose devices cannot be listed at all
 * because this device holds no trust for them. ONE rule for the send that reuses its key and
 * the reconcile that re-hands it without a send; a member whose vanish this device verified is
 * neither (`keyOwedChain`, the same rule the send's minted epoch is addressed from). `chain` is
 * the chain it judged: the distribution of what is owed is addressed from it, never from the
 * whole head (a vanished member there would be named as holding no trust).
 */
export async function owedKeyDevices(
  input: { conversationId: string; epoch: number; chain: PrivateGroupChain; nowMs: number },
  deps: Pick<GroupBodySealerDeps, "selfUserId" | "selfDeviceId" | "senderKeyRecipients">,
  trustOf: (userId: string) => Promise<MemberTrust | null>,
  tx: Tx,
): Promise<{ owed: Set<string>; noTrust: string[]; chain: PrivateGroupChain }> {
  const self = `${deps.selfUserId}:${deps.selfDeviceId}`;
  const recipients: string[] = [];
  const noTrust: string[] = [];
  // MUTATION: the whole chain — a vanished member is named `key_owed_no_trust` and its trust
  // asked for at every send, for as long as the head lists it.
  const chain = await keyOwedChain(input.conversationId, input.chain, tx);
  for (const userId of keyRecipients(chain.members)) {
    const trust = await trustOf(userId);
    // MUTATION: skipped without a word (`continue` only) — a member whose roster never
    // arrives is never named, never asked for, and reads nothing of the epoch.
    if (!trust) {
      noTrust.push(userId);
      continue;
    }
    for (const d of liveDevices(trust.roster, input.nowMs)) {
      if (`${userId}:${d.deviceId}` !== self) recipients.push(`${userId}:${d.deviceId}`);
    }
  }
  const owed = owedSenderKeyDevices(
    recipients,
    await deps.senderKeyRecipients.sessionsFor(input.conversationId, input.epoch, tx),
    input.nowMs,
  );
  return { owed, noTrust, chain };
}

/** The chain as a private group's key recipients read it: every member says if it accepted. */
function privateChainOf(chain: ChainVerdict, conversationId: string): PrivateGroupChain {
  if (chain.kind !== "verified") throw new GroupStateUnsendableError(conversationId, chain.kind);
  if (!chain.members.every(m => (m as { status?: unknown }).status !== undefined)) {
    throw new GroupStateUnsendableError(conversationId, "members-without-status");
  }
  return chain as PrivateGroupChain;
}

export function makeGroupBodySealer(deps: GroupBodySealerDeps): GroupBodySealer {
  const trustDeps: LocalMemberTrustDeps = { selfUserId: deps.selfUserId, ...deps.trust };

  return {
    async seal(tx, { conversationId, plaintext, message, logAt }) {
      await deps.refuseIfStopped(tx);
      const bound = privateChainOf(await deps.chainFor(conversationId, tx), conversationId);
      // A member is a member once its accept LANDED. Before that the head lists this
      // account INVITED and the membership hash leaves it out: a key bound there is a key of a
      // non-member, which the members refuse. A send while the accept is on its way waits for it
      // (`OutboxRepository`'s AWAITS_OWN_ACCEPT); one with no accept to wait for is refused here.
      // MUTATION: sealed anyway — the invitee's first key is bound to a membership without it.
      if (!keyRecipients(bound.members).includes(deps.selfUserId)) {
        throw new GroupStateUnsendableError(conversationId, "not-a-member");
      }
      // A member this account blocked is handed no key (the block also marked a rotation,
      // so the epoch it may hold ends at this send). The binding stays the membership's.
      const blocked = new Set<string>();
      for (const m of bound.members) {
        if (m.userId !== deps.selfUserId && (await blockedByRecord(tx, m.userId))) {
          blocked.add(m.userId);
        }
      }
      const chain: PrivateGroupChain =
        blocked.size === 0
          ? bound
          : {
              ...bound,
              members: bound.members.filter(
                m => !blocked.has(m.userId),
              ) as unknown as PrivateGroupChain["members"],
            };
      if (!deps.serverClock.measured()) throw new ServerTimeUnknownError();
      const nowIso = deps.nowIso();
      const nowMs = deps.serverClock.nowMs();

      const sent = await sendGroupMessage(
        {
          conversationId,
          plaintext,
          groupStateHash: chain.head,
          // The tail the binding is made at: the membership hash recurs, the rev does not.
          ...(chain.log ? { groupStateRev: chain.log.headRev } : {}),
          nowIso,
          serverNowMs: nowMs,
          via: tx,
        },
        {
          keys: deps.keys,
          selfUserId: deps.selfUserId,
          selfDeviceId: deps.selfDeviceId,
          freshChainMaterial: deps.freshChainMaterial,
          rotation: senderKeyRotationThresholds(),
        },
      );
      logger.info("groupCrypto.send", {
        conversationId,
        epoch: sent.epoch,
        minted: sent.mintReason ?? "reused",
        head: toBase64(chain.head).slice(0, 8),
      });

      const trusts = new Map<string, MemberTrust | null>();
      const trustOf = async (userId: string): Promise<MemberTrust | null> => {
        if (!trusts.has(userId)) trusts.set(userId, await localMemberTrust(userId, trustDeps, tx));
        return trusts.get(userId) ?? null;
      };

      // A minted epoch goes to every ACCEPTED member device; a reused one only to the devices
      // still owed it, so an ordinary send stays O(1) once everyone holds the key.
      let fanOut: Awaited<ReturnType<typeof distributeSenderKey>> | null = null;
      let owedNoTrust: string[] = [];
      if (sent.distribution) {
        // A minted epoch is addressed by the same rule a reused one is owed by (`owedKeyDevices`).
        const owedChain = await keyOwedChain(conversationId, chain, tx);
        fanOut = await distributeSenderKey(
          { distribution: sent.distribution, chain: owedChain, nowIso, nowMs },
          {
            selfUserId: deps.selfUserId,
            selfDeviceId: deps.selfDeviceId,
            nowMs: () => nowMs,
            trustFor: trustOf,
          },
        );
      } else {
        const owing = await owedKeyDevices(
          { conversationId, epoch: sent.epoch, chain, nowMs },
          deps,
          trustOf,
          tx,
        );
        const owed = owing.owed;
        owedNoTrust = owing.noTrust;
        if (owed.size > 0) {
          fanOut = await distributeSenderKey(
            { distribution: sent.current, chain: owing.chain, onlyDevices: owed, nowIso, nowMs },
            {
              selfUserId: deps.selfUserId,
              selfDeviceId: deps.selfDeviceId,
              nowMs: () => nowMs,
              trustFor: trustOf,
            },
          );
          logger.info("groupCrypto.rehanded_key", {
            conversationId,
            epoch: sent.epoch,
            owed: owed.size,
            queued: fanOut.copies.size,
          });
        }
      }
      // Never silent, and never left for a send that may not come: a key recipient this
      // device holds no trust for is named, and its trust is asked for (`trustWanted`, after
      // this transaction commits). What lands re-hands the key (`senderKeyRehander`).
      const noTrust = [...new Set([...owedNoTrust, ...(fanOut?.unverifiedMembers ?? [])])];
      if (noTrust.length > 0) wantTrust(deps, conversationId, noTrust, tx);
      if (fanOut && fanOut.unverifiedMembers.length > 0) {
        // Never silent: a member who got no key reads nothing sent under it.
        logger.warn("groupCrypto.distribution_incomplete", {
          conversationId,
          unverified: fanOut.unverifiedMembers.join(","),
        });
      }

      await sent.commit(tx);
      if (message) {
        // The key to this message's ciphertext, kept by its author: after the chain
        // step that spent it, so a member never handed this position can be answered.
        await deps.groupMessageKeys.save(
          {
            message_id: message.messageId,
            version_id: message.versionId,
            conversation_id: conversationId,
            epoch: sent.epoch,
            message_number: sent.message.context.messageNumber,
            sealed_key: deps.sealKeyBytes(sent.messageKey),
            signing_public: toBase64(sent.current.signingPublicKey),
            group_state_hash: toBase64(sent.current.groupStateHash),
            created_at: nowIso,
            log_rev: logAt?.rev ?? null,
            log_hash: logAt?.entryHash ?? null,
          },
          tx,
        );
      }
      await recordHandOver(conversationId, sent, fanOut, tx, nowIso, {
        senderKeyRecipients: deps.senderKeyRecipients,
      });
      if (fanOut && fanOut.copies.size > 0) {
        await queueSenderKeyDistribution(
          conversationId,
          { distributionId: deps.newDistributionId(), copies: fanOut.copies },
          tx,
          deps.outbox,
          deps.sealSenderKeyCopy,
        );
      }

      return {
        payload: new TextEncoder().encode(encodeGroupPayload(sent.message)),
        epoch: sent.epoch,
        messageNumber: sent.message.context.messageNumber,
      };
    },
  };
}
