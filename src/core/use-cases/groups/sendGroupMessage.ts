/**
 * Encrypting one message for a group.
 *
 * The send path's whole job is to get one question right before it encrypts:
 * IS THE KEY IN MY HAND STILL THE RIGHT ONE? The protocol makes that question
 * synchronous, and the answer has three shapes:
 *
 *   - No key at all — first message to this group. Mint, then send.
 *   - A key minted for a group state that has since moved — a member joined,
 *     left, or had a device revoked. Mint a NEW one and discard the old, then
 *     send. The old key must not produce one more message: the member who was
 *     just removed still holds it.
 *   - A key for the current state that has grown old: 7 days by the server's
 *     clock, or 1000 messages sealed. Mint a NEW
 *     one and discard the old, exactly as for a membership change — the same
 *     mint, the same distribution to every standing device of every current
 *     member. Nothing runs on a timer: this question is asked here, by a send,
 *     so a group nobody writes in rotates nothing.
 *   - A key for the current state, still young. Send.
 *
 * Only the DISTRIBUTION of a freshly minted key is backgroundable. The
 * minting and the discarding are not, which is why they happen here, inline,
 * before any ciphertext exists.
 *
 * WHAT THIS RETURNS RATHER THAN DOES
 *
 * The advanced chain is handed back for the caller to commit in the same
 * transaction as the message, for the reason every other v2 write shares: a
 * chain saved without its message re-spends a key, a message saved without its
 * chain is readable twice.
 *
 * A fresh key also comes back as a DISTRIBUTION to be sealed per recipient
 * device. That sealing needs the pairwise sessions, which are the
 * direct-message machinery's business, not this module's — and keeping it out
 * is what lets this run without a network.
 */

import type { ReadVia, Tx } from "@/infrastructure/db";
import type { SenderKeyStore } from "@/data/crypto/v2/senderKeyStore";
import {
  encryptGroupMessage as encryptWithChain,
  mintSenderKey,
  senderKeyPublicHalf,
  type GroupMessage,
  type OwnSenderKey,
} from "@/data/crypto/v2/senderKey";
import type { SenderKeyDistribution } from "@/data/crypto/v2/senderKeyDistribution";
import {
  senderKeyAgeMs,
  senderKeyRotationDue,
  type SenderKeyRotationReason,
  type SenderKeyRotationThresholds,
} from "@/data/crypto/v2/senderKeyRotation";

export interface SendGroupMessageInput {
  conversationId: string;
  plaintext: Uint8Array;
  /** The head of the group state chain THIS device verified. */
  groupStateHash: Uint8Array;
  /**
   * A private group's log rev the binding is made at: the tail this device applied.
   * Carried by the distribution, so a receiver judges the membership in force THERE (a membership
   * hash recurs). Absent for a group of links.
   */
  groupStateRev?: number;
  nowIso: string;
  /**
   * The SERVER's time in ms (`ServerClock`), never the device's: a key's age is
   * measured by it, and a minted key is stamped with it. The
   * caller makes sure it was measured; nothing here falls back to a clock.
   */
  serverNowMs: number;
  /**
   * How the chain and the epoch floor are read. "fresh" (the default) is for a send
   * made outside any transaction. The delivery plane seals INSIDE the plan's
   * transaction, where the only way to the database is that `tx`: a
   * "fresh" read there queues behind the transaction that is waiting for it.
   */
  via?: ReadVia;
}

export interface SendGroupMessageDeps {
  keys: SenderKeyStore;
  selfUserId: string;
  /** This device's roster id — the chain is per (member, DEVICE). */
  selfDeviceId: string;
  /** Fresh chain key and signing seed, behind the RNG health check. */
  freshChainMaterial: () => { chainKey: Uint8Array; signingSeed: Uint8Array };
  /** When a key is replaced for age or use. Production's, or a dev build's lowered ones. */
  rotation: SenderKeyRotationThresholds;
}

export interface SendGroupMessageResult {
  message: GroupMessage;
  /** This message's chain key — kept by its author for a retry. */
  messageKey: Uint8Array;
  /** Commit in the same transaction as the message row. */
  commit: (tx: Tx) => Promise<void>;
  /**
   * Set when this send minted a new epoch. The caller seals it to each
   * recipient device's pairwise session and queues the fan-out.
   *
   * Null on an ordinary send: distributing on every message would turn an
   * O(1) send into O(members × devices).
   */
  distribution: SenderKeyDistribution | null;
  /** Null when the stored key was reused; otherwise why a new one was minted. */
  mintReason:
    "no-existing-key" | "group-state-changed" | "rotation-owed" | SenderKeyRotationReason | null;
  /**
   * What the replaced key looked like, when a periodic rotation replaced it —
   * for the log. `ageMs` is null when the key's age is not known, never 0.
   */
  rotated: { messages: number; ageMs: number | null } | null;
  /** The epoch this message was sealed under. */
  epoch: number;
  /** The key in use as a distribution — for a device owed it after a new session. */
  current: SenderKeyDistribution;
}

export async function sendGroupMessage(
  input: SendGroupMessageInput,
  deps: SendGroupMessageDeps,
): Promise<SendGroupMessageResult> {
  // Fresh: the previous send committed this chain moments ago, and the plain
  // read connection may still hand back the state before it — the iteration
  // that send already used.
  const loaded = await deps.keys.loadOwn(
    input.conversationId,
    deps.selfUserId,
    deps.selfDeviceId,
    input.via ?? "fresh",
  );
  const existing = loaded?.key ?? null;

  // A key is usable only for the state it was minted for. Comparing here as
  // well as inside `encryptWithChain` is not belt-and-braces: this is where we
  // can DO something about it, and that function can only refuse.
  // BAN, REMOVAL, LEAVE AND A FORK ALL ROTATE HERE. None of them
  // is a trigger of its own: each is a link that moves the head, and a key is
  // bound to the head it was minted for. What cuts the removed member off is the
  // next send's mint (and the door revocations), not the old key's age. A key
  // minted on the losing branch of a fork names a head the winner never had, so
  // it reads as "state moved" the same way.
  // MUTATION: always current — a removed member keeps the key it holds and every
  // later message of the epoch stays readable to it.
  const stateCurrent = existing !== null && sameHash(existing.groupStateHash, input.groupStateHash);
  // A key for the current state is still replaced when it is old or full. The
  // state check comes first: a membership change is the stronger reason, it
  // asks for a different follow-up (the head author's roster is refreshed
  // before the key is handed out), and it is the one a log reader looks for.
  // A rotation the group's log asked for (a co-member's device revoked, a block,
  // a departure the membership hash already shows): owed whatever the key's age.
  const owed =
    existing !== null && stateCurrent
      ? await deps.keys.rotationOwed(input.conversationId, input.via ?? "fresh")
      : null;
  const periodic =
    existing !== null && stateCurrent
      ? owed
        ? ("rotation-owed" as const)
        : senderKeyRotationDue(existing, input.serverNowMs, deps.rotation)
      : null;
  const usable = existing !== null && stateCurrent && periodic === null ? existing : null;
  // WHY a key is minted is the fact that matters when one is minted on EVERY
  // send — which is what a member does when either their stored key never
  // lands or the head they bind to keeps moving. The two look identical from
  // the outside (a fresh distribution per message) and have opposite fixes.
  const mintReason: SendGroupMessageResult["mintReason"] = usable
    ? null
    : existing === null
      ? "no-existing-key"
      : !stateCurrent
        ? "group-state-changed"
        : periodic;
  const rotated =
    periodic !== null && existing !== null
      ? {
          messages: existing.messageNumber,
          ageMs: senderKeyAgeMs(existing, input.serverNowMs),
        }
      : null;

  // No chain of our own: a first send — or a re-join of a conversation this
  // device erased, whose old chain the other members still hold. The epoch
  // starts above the one recorded at the erase (migration 0091), so it reads
  // to them as a rotation, not a replay of what they already read.
  const floor = existing
    ? 0
    : await deps.keys.ownEpochFloor(input.conversationId, deps.selfDeviceId, input.via ?? "fresh");

  const minted = usable
    ? null
    : mintSenderKey({
        groupId: input.conversationId,
        senderUserId: deps.selfUserId,
        senderDeviceId: deps.selfDeviceId,
        // A rotation is the NEXT epoch, so a recipient can tell the two apart
        // and refuse the retired one. Starting over at zero would make
        // a rotated key indistinguishable from the key it replaced.
        epoch: existing ? existing.epoch + 1 : floor + 1,
        groupStateHash: input.groupStateHash,
        mintedAtMs: input.serverNowMs,
        ...deps.freshChainMaterial(),
      });

  const key = usable ?? minted!;
  const sent = encryptWithChain(key, input.plaintext, input.groupStateHash);

  // The distribution carries the chain as it was BEFORE this message, so a
  // recipient can open this one too. Taking it after encrypting would hand
  // over a chain already stepped past it.
  const published = minted ? senderKeyPublicHalf(minted) : null;
  // The key in use, as a distribution, whether minted or reused — taken BEFORE
  // encrypting for the same reason as `published`. A device that just
  // re-established a session with us is owed exactly this, and a reused key
  // has no other way out.
  const currentHalf = senderKeyPublicHalf(key);
  const current: SenderKeyDistribution = {
    groupId: input.conversationId,
    epoch: key.epoch,
    senderUserId: deps.selfUserId,
    senderDeviceId: deps.selfDeviceId,
    chainKey: currentHalf.chainKey,
    signingPublicKey: currentHalf.signingPublicKey,
    messageNumber: currentHalf.messageNumber,
    groupStateHash: input.groupStateHash,
    ...(input.groupStateRev !== undefined ? { groupStateRev: input.groupStateRev } : {}),
  };

  return {
    message: sent.message,
    messageKey: sent.messageKey,
    mintReason,
    rotated,
    epoch: key.epoch,
    current,
    commit: async (tx: Tx) => {
      if (minted) {
        // Mint and discard together: a mint that forgets to retire leaves the
        // superseded key on disk, and a device whose state leaked still holds
        // what opens the next message.
        await deps.keys.rotateOwn(sent.state, tx, input.nowIso);
      } else {
        // Only if nobody stepped it since we loaded it (migration 0061): two
        // sends from one state would seal two messages under one key.
        await deps.keys.save({ role: "own", key: sent.state }, tx, input.nowIso, {
          version: loaded!.version,
        });
      }
    },
    distribution: published
      ? {
          groupId: input.conversationId,
          epoch: minted!.epoch,
          senderUserId: deps.selfUserId,
          senderDeviceId: deps.selfDeviceId,
          chainKey: published.chainKey,
          signingPublicKey: published.signingPublicKey,
          messageNumber: published.messageNumber,
          groupStateHash: input.groupStateHash,
          ...(input.groupStateRev !== undefined ? { groupStateRev: input.groupStateRev } : {}),
        }
      : null,
  };
}

function sameHash(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
