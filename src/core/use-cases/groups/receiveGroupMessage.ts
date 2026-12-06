/**
 * Opening one group message.
 *
 * The receive path has a state the direct path never has: A MESSAGE CAN
 * ARRIVE BEFORE ITS KEY. Sender keys travel per device over the pairwise
 * sessions while the body is distributed once, so the two race, and on a
 * device that was away the key may not be in the queue at all any more — that
 * is what the key pull exists for.
 *
 * So "cannot open it" is not one outcome here, it is three, and they are kept
 * apart because the answers differ:
 *
 *   - `awaiting-key` — the chain for this epoch has not arrived. RETRYABLE:
 *     pull with `senderkey.fetch-shares`, then try again. The message is kept.
 *   - `retired-epoch` — we hold a LATER epoch for this sender, so this one was
 *     rotated away. Not retryable and not an error: the key is gone from the
 *     sender too, which is the post-compromise property working.
 *   - `refused` — the ratchet said no: a bad signature, a replay, a chain that
 *     is not this sender's. Something is wrong and it must be visible.
 *
 * Collapsing these into "failed" would make a message that needs one RPC look
 * the same as one that will never open, and the app would either retry forever
 * or give up instantly — both wrong.
 */

import type { Tx } from "@/infrastructure/db";
import type { SenderKeyStore } from "@/data/crypto/v2/senderKeyStore";
import { decryptGroupMessage, type GroupMessage } from "@/data/crypto/v2/senderKey";
import { parseGroupPayload } from "@/data/crypto/v2/groupEnvelope";

interface ReceiveGroupMessageInput {
  /** The `encrypted_content` as it arrived. */
  payload: string;
  conversationId: string;
  nowIso: string;
  /**
   * The transaction the result commits in — and the chain is read through it.
   *
   * Required, and never a read outside it. The commit writes the chain back at
   * the position this open reached; a read taken outside the transaction lets
   * a live apply step the same chain in between, and the commit then writes
   * the OLDER position over it — keys already spent become spendable again, so
   * a message re-sent under a new id opens twice.
   * Reading and writing in one transaction makes that impossible
   * rather than detected.
   */
  tx: Tx;
}

interface ReceiveGroupMessageDeps {
  keys: SenderKeyStore;
}

type ReceiveGroupMessageResult =
  | {
      ok: true;
      plaintext: Uint8Array;
      /** Which member's device wrote it — authenticated by the signature. */
      senderUserId: string;
      senderDeviceId: string;
      /** The suite the payload declared, which the key and the signature were bound to. */
      suite: number;
      /** Commit in the same transaction as the message row. */
      commit: (tx: Tx) => Promise<void>;
    }
  | {
      ok: false;
      reason: "awaiting-key";
      /** Everything `senderkey.fetch-shares` needs to go and get it. */
      senderUserId: string;
      senderDeviceId: string;
      epoch: number;
    }
  | { ok: false; reason: "retired-epoch"; senderUserId: string; epoch: number }
  | { ok: false; reason: "malformed" | "wrong-group"; detail?: string }
  | { ok: false; reason: "refused"; detail: string };

export async function receiveGroupMessage(
  input: ReceiveGroupMessageInput,
  deps: ReceiveGroupMessageDeps,
): Promise<ReceiveGroupMessageResult> {
  let message: GroupMessage;
  try {
    message = parseGroupPayload(input.payload);
  } catch (err) {
    return {
      ok: false,
      reason: "malformed",
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  const { context } = message;
  if (context.groupId !== input.conversationId) {
    // The payload names a group other than the conversation it was delivered
    // in. The group is bound into the key, so this would fail to open
    // anyway — refusing by name says WHY rather than leaving a decryption
    // failure to be misread as a lost key.
    return { ok: false, reason: "wrong-group" };
  }

  const key = await deps.keys.loadPeer(
    input.conversationId,
    context.senderUserId,
    context.senderDeviceId,
    context.epoch,
    input.tx,
  );

  if (!key) {
    // Tell "not yet" apart from "never again" by looking for a LATER epoch of
    // the same sender: holding one means we saw this sender rotate, so the
    // epoch in front of us is retired and no pull will ever produce it.
    const latest = await deps.keys.latestEpochFor(
      input.conversationId,
      context.senderUserId,
      context.senderDeviceId,
      input.tx,
    );
    if (latest !== null && latest > context.epoch) {
      return {
        ok: false,
        reason: "retired-epoch",
        senderUserId: context.senderUserId,
        epoch: context.epoch,
      };
    }
    return {
      ok: false,
      reason: "awaiting-key",
      senderUserId: context.senderUserId,
      senderDeviceId: context.senderDeviceId,
      epoch: context.epoch,
    };
  }

  const opened = decryptGroupMessage(key, message, Date.parse(input.nowIso));
  if (!opened.ok) {
    return { ok: false, reason: "refused", detail: opened.reason };
  }

  return {
    ok: true,
    plaintext: opened.plaintext,
    senderUserId: context.senderUserId,
    senderDeviceId: context.senderDeviceId,
    suite: context.suite,
    commit: async (tx: Tx) => {
      if (tx !== input.tx) {
        throw new Error(
          "receiveGroupMessage: commit must run in the transaction the chain was read in",
        );
      }
      return deps.keys.save({ role: "peer", key: opened.state }, tx, input.nowIso);
    },
  };
}
