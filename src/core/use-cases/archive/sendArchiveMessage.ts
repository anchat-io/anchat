/**
 * Encrypting one message for a public group's archive.
 *
 * The same question as the group send path asks, with a different consequence:
 * IS THE KEY IN MY HAND STILL THE RIGHT ONE?
 *
 *   - No key bound at all — first message from this device to this group.
 *     Mint, bind, send.
 *   - A key from a membership state that has since lost someone — removed, or
 *     left, or a device revoked. Mint a NEW one, bind it, send under
 *     it. The old key must not produce one more message: the member who was
 *     just removed still holds it, and will hold it forever.
 *   - A key from the current state, or from one the chain has since only
 *     ADDED members to (`writableArchiveEras`). Send. A newcomer is owed the
 *     current key, not a new one: the key rotates on removal.
 *   - NO KEY HELD AT ALL, for a conversation whose key exists. Do
 *     not mint: WAIT (`ArchiveKeyAwaitedError`) for the hand-over its admitter
 *     owes or for a key to land. A newcomer that minted its own for its first
 *     send made a key only it held, and every other member could read nothing of
 *     that message until it came back online.
 *
 * ROTATION HERE PROTECTS THE FUTURE, NOT THE PAST, AND THE DIFFERENCE IS THE
 * WHOLE DESIGN
 *
 * In a private group, rotating on removal protects both: the departing member
 * loses the future, and forward secrecy had already taken the past from anyone
 * who was not there. In a public group the past is deliberately permanent —
 * every member holds every key, and a new member is given all of them. So
 * rotation buys exactly one thing, and it is worth having: a removed member
 * cannot read what is said after they are gone.
 *
 * Anyone who is still a member keeps reading everything, before and after, by
 * design. That is what a public archive IS.
 *
 * NO COORDINATION IS NEEDED TO MINT
 *
 * Two members who mint at the same instant produce two different keys with two
 * different ids, and both are valid. Messages name the key they were written
 * under, and a reader fetches by id. There is no "active key" anyone has to
 * agree on, no election, and no admin who must be online for the group to carry
 * on talking. That is the property the content-addressed id buys.
 *
 * WHAT THIS RETURNS RATHER THAN DOES
 *
 * The key and its binding are handed back for the caller to commit in the same
 * transaction as the message, for the reason every other v2 write shares: a
 * binding saved without its message points at a key no message used, and a
 * message saved without its key is one nothing can open.
 */

import type { Tx } from "@/infrastructure/db";
import type { ArchiveKeyRepository, ArchiveKeyRow } from "@/data/repositories/ArchiveKeyRepository";
import {
  ARCHIVE_KEY_BYTES,
  mintArchiveKey,
  sealArchiveMessage,
  type ArchiveKey,
  type ArchiveMessage,
} from "@/data/crypto/v2/archiveKey";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";

interface SendArchiveMessageInput {
  conversationId: string;
  plaintext: Uint8Array;
  /** The head of the membership chain THIS device verified. */
  groupStateHash: Uint8Array;
  /**
   * The states whose keys may still write, newest first — the head, and those
   * the chain has only added members to since (`writableArchiveEras`).
   */
  writableEras: ReadonlyArray<string>;
  nowIso: string;
}

/**
 * The `failed_reason` of an outbox row held for the group's archive key — the
 * named wait, readable on the row and in the log, and what the key landing
 * releases it by.
 */
export const ARCHIVE_KEY_AWAITED_REASON = "ARCHIVE_KEY_AWAITED";

/**
 * This device holds no archive key of a conversation whose key exists, so it has
 * nothing to write with and must not make one. Typed, because it is
 * neither a failed send nor a final refusal: the key is on its way (a hand-over
 * the admitting member queued, or an answer to a want), and the outbox holds the
 * message — named, spending no attempt — until it lands.
 */
export class ArchiveKeyAwaitedError extends Error {
  constructor(
    readonly conversationId: string,
    /**
     * A key for the conversation landed while the attempt that threw this was
     * running — due again at once, not at the floor of the wait: the release
     * that key triggered could not reach a row that was in flight.
     */
    readonly retryNow = false,
  ) {
    super(
      `the archive key of ${conversationId} has not reached this device yet — ` +
        "the message waits for it" +
        (retryNow ? " (arrived meanwhile)" : ""),
    );
    this.name = "ArchiveKeyAwaitedError";
  }

  /** The same wait, for an attempt that a key landed during. */
  arrivedMeanwhile(): ArchiveKeyAwaitedError {
    return new ArchiveKeyAwaitedError(this.conversationId, true);
  }
}

interface SendArchiveMessageDeps {
  keys: ArchiveKeyRepository;
  /**
   * Whether a key of this conversation EXISTS somewhere, whether or not this
   * device holds it. A public group's key is minted with the group
   * (`mintArchiveKeyForState`), so a group's always does; a room's is minted by
   * the first message written there, so a room's does once one has been seen.
   * Absent and unknown are two facts: this is only ever asked when nothing is
   * held, and a false here lets the send be the one that mints.
   */
  keyExists: (conversationId: string) => Promise<boolean>;
  selfUserId: string;
  /** This device's roster id — a message is signed by the DEVICE that wrote it. */
  selfDeviceId: string;
  /** Ed25519 secret key of this device, for the per-message signature. */
  signingSecretKey: Uint8Array;
  /** Opens a stored key. Sealing lives where the wrap key is, not here. */
  openSealedKey: (sealed: string) => Uint8Array;
  /** Seals a key for storage. Same boundary, other direction. */
  sealKey: (key: Uint8Array) => string;
  /** Fresh key material and nonce, behind the RNG health check. */
  freshBytes: (length: number) => Uint8Array;
}

interface SendArchiveMessageResult {
  message: ArchiveMessage;
  /** Commit in the same transaction as the message row. */
  commit: (tx: Tx) => Promise<void>;
  /**
   * How this send chose its key.
   *
   * `null` — the key this device was already bound to.
   * `"adopted"` — a key this device HOLDS, minted by someone else for the head
   *   we verified. The common case for a member who has just joined, and the
   *   reason it matters: adopting means no new key exists, so nothing has to be
   *   handed to anyone and the per-device sealing path is never entered.
   * `"no-existing-key"` / `"group-state-changed"` — genuinely new key: the
   *   caller queues its hand-over to every member (`queueMintedKeyHandOver`).
   */
  mintReason: "no-existing-key" | "group-state-changed" | "adopted" | null;
  /**
   * The key this message was written under.
   *
   * Handed back on EVERY send, not only on a mint — unlike the group path,
   * where a reused chain has nothing new to give anyone. Here a member may be
   * missing this key for reasons that have nothing to do with rotation (they
   * joined after it was minted and have not scrolled back to it yet), so the
   * caller can always answer a want with it.
   */
  key: ArchiveKey;
}

export async function sendArchiveMessage(
  input: SendArchiveMessageInput,
  deps: SendArchiveMessageDeps,
): Promise<SendArchiveMessageResult> {
  const headB64 = toBase64(input.groupStateHash);
  const writable = new Set(input.writableEras);
  const binding = await deps.keys.findBinding(input.conversationId);

  // A binding whose key is gone from the key table is not a usable binding.
  // Treated as no key rather than repaired: minting is cheap and always
  // correct, while sending under a key we cannot produce is not possible at all.
  //
  // Judged by the KEY's era, not the binding's: the binding moves with every
  // send, the key's era is the membership it was minted for, and every link
  // since then has to have only added someone.
  const boundKey = binding ? await deps.keys.find(input.conversationId, binding.key_id) : null;
  const boundRow =
    boundKey && boundKey.group_state_hash !== null && writable.has(boundKey.group_state_hash)
      ? boundKey
      : null;

  // ADOPT BEFORE MINTING, AND THIS IS THE LINE THAT MATTERS MOST HERE.
  //
  // A member who has just joined holds the group's key — they were handed it to
  // read with — but have no binding of their own. Minting produces a SECOND key
  // for the very same membership state, which every other member then has to be
  // handed: the one path in this design that seals per device, entered on the
  // first message a new member sends. It is also the path that failed on a
  // device, and it should never have been on the common route at all.
  //
  // Writing with the key already held means no new key exists, so there is
  // nothing to deliver and nothing to fail. It also converges the group on one
  // key per era rather than one per sender per era.
  //
  // GATED ON THE ERA, NOT MERELY ON HOLDING IT. A key from before a removal
  // still opens its own messages and must never write new ones — the removed
  // member holds it, permanently, by the archive's own design. Adopting one
  // would spend the only thing rotation buys in a public group. A key from
  // before a JOIN is the current key: the newcomer was handed it.
  const held = boundRow ? null : await deps.keys.listForConversation(input.conversationId);
  const adoptable = held ? newestWritable(held, input.writableEras) : null;

  // NOTHING HELD, AND A KEY EXISTS: WAIT, DO NOT MINT. A device that
  // holds no key of the conversation at all has not been handed the one that
  // exists yet — a newly admitted member, before the hand-over its admitter owes
  // it lands. Holding some key from before a removal is NOT this case: that key
  // cannot write, somebody has to mint the next era's, and any current member
  // may. Only a device with no key whatever, in a conversation that has one,
  // would be inventing a second key for a membership state that has its own.
  if (held && held.length === 0 && (await deps.keyExists(input.conversationId))) {
    throw new ArchiveKeyAwaitedError(input.conversationId);
  }

  const mintReason: SendArchiveMessageResult["mintReason"] = boundRow
    ? null
    : adoptable
      ? "adopted"
      : binding === null
        ? "no-existing-key"
        : "group-state-changed";

  const source = boundRow ?? adoptable;
  const key: ArchiveKey = source
    ? {
        groupId: input.conversationId,
        keyId: fromBase64(source.key_id),
        key: deps.openSealedKey(source.sealed_key),
      }
    : mintArchiveKey({
        groupId: input.conversationId,
        key: deps.freshBytes(ARCHIVE_KEY_BYTES),
      });

  const message = sealArchiveMessage({
    key,
    senderUserId: deps.selfUserId,
    senderDeviceId: deps.selfDeviceId,
    plaintext: input.plaintext,
    signingSecretKey: deps.signingSecretKey,
    nonce: deps.freshBytes(24),
  });

  const keyIdB64 = toBase64(key.keyId);
  const commit = async (tx: Tx): Promise<void> => {
    // The key first: a binding that points at a row which does not exist is the
    // one state this path cannot recover from without minting again.
    if (mintReason === "no-existing-key" || mintReason === "group-state-changed") {
      await deps.keys.save(
        {
          conversation_id: input.conversationId,
          key_id: keyIdB64,
          sealed_key: deps.sealKey(key.key),
          created_at: input.nowIso,
          // Recorded at the one moment it is known for certain: we are the ones
          // minting, for the head we just verified.
          group_state_hash: headB64,
        },
        tx,
      );
    }
    await deps.keys.saveBinding(
      {
        conversation_id: input.conversationId,
        key_id: keyIdB64,
        group_state_hash: headB64,
        updated_at: input.nowIso,
      },
      tx,
    );
  };

  return { message, commit, mintReason, key };
}

/**
 * The held key of the newest writable era — the later minted of two at one
 * era (either opens it). Null when none of them may write.
 */
export function newestWritable(
  held: ReadonlyArray<ArchiveKeyRow>,
  erasNewestFirst: ReadonlyArray<string>,
): ArchiveKeyRow | null {
  for (const era of erasNewestFirst) {
    let best: ArchiveKeyRow | null = null;
    for (const row of held) {
      if (row.group_state_hash !== era) continue;
      if (!best || row.created_at >= best.created_at) best = row;
    }
    if (best) return best;
  }
  return null;
}

/**
 * Mint a group's archive key with the group, before anything is sent.
 *
 * A public group whose key was minted by its first message existed for a while
 * as a group with no key — and the members invited at creation were admitted
 * in that window: the push that hands a newcomer the current key found nothing
 * to push, the first send then minted a key on that one device and gave it to
 * nobody, and the invitees could read nothing until that device was open again
 * (seen on a phone). Minted here, for the state the genesis records —
 * which names every invitee — the key exists before anyone is admitted, and the
 * first send adopts it like any other bound key.
 *
 * Commit in the transaction that creates the group, as `commit` above is
 * committed with its message: a key with no group, or a group born without its
 * key, is the half-created state this exists to remove.
 */
export async function mintArchiveKeyForState(
  input: { conversationId: string; groupStateHash: Uint8Array; nowIso: string },
  deps: Pick<SendArchiveMessageDeps, "keys" | "sealKey" | "freshBytes">,
  tx: Tx,
): Promise<ArchiveKey> {
  const key = mintArchiveKey({
    groupId: input.conversationId,
    key: deps.freshBytes(ARCHIVE_KEY_BYTES),
  });
  const keyIdB64 = toBase64(key.keyId);
  const headB64 = toBase64(input.groupStateHash);
  await deps.keys.save(
    {
      conversation_id: input.conversationId,
      key_id: keyIdB64,
      sealed_key: deps.sealKey(key.key),
      created_at: input.nowIso,
      group_state_hash: headB64,
    },
    tx,
  );
  await deps.keys.saveBinding(
    {
      conversation_id: input.conversationId,
      key_id: keyIdB64,
      group_state_hash: headB64,
      updated_at: input.nowIso,
    },
    tx,
  );
  return key;
}
