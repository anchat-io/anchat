/**
 * The reader's half of a private group's sender-key adapter, as the deposit transport
 * asks for it (`GroupPayloadOpener`): open one group payload under the sender's
 * accepted chain and commit the chain step in the deposit's own transaction.
 *
 * It is `receiveGroupMessage` — the one place a sender chain is read and stepped — behind
 * the port's three answers, and nothing else. Three outcomes are kept apart because the
 * transport does three different things with them:
 *
 *   opened   the chain stepped (committed in `tx`) and the plaintext is the event.
 *   wait     no key yet. NOTHING stepped, so the deposit waits unopened and opens later
 *            exactly as it would have now (`awaiting-key`).
 *   refused  it can never open here (a retired epoch, a bad signature, a payload of
 *            another group), named, and dropped by the transport.
 *
 * A MESSAGE BEHIND THE HELD CHAIN. A chain re-handed on a key want stands past
 * every message that waited for it. Before such a message is answered `replayed`, the one-shot
 * key its author handed for it (`group.message-keys`) is consulted: it opens the message under
 * the HELD chain's signing key (`openWithMessageKey`; the author's carried signing key is only
 * compared with it), and is deleted in this transaction. With no key, the message waits until
 * the author answered ITS number (`awaiting-key` with `behind`, so it is asked for at once) and is
 * refused `message_key_not_given` once the author answered that number without its key.
 *
 * The payload's own sender is judged again here against the certificate's, though the
 * deposit opener has already done it: this port is the only thing between a payload and a
 * chain step, and a port that steps a chain for a sender it was not told is the wrong one.
 */

import type { GroupPayloadOpener } from "@/infrastructure/delivery/interfaces";
import type { SenderKeyStore } from "@/data/crypto/v2/senderKeyStore";
import { parseGroupPayload } from "@/data/crypto/v2/groupEnvelope";
import { openWithMessageKey, type GroupMessage } from "@/data/crypto/v2/senderKey";
import { toBase64 } from "@/data/crypto/utils/encoding";
import type { Tx } from "@/infrastructure/db";
import type {
  GroupMessageOneShotKeyRepository,
  KeyChainRef,
} from "@/data/repositories/GroupMessageOneShotKeyRepository";
import { receiveGroupMessage } from "@/core/use-cases/groups/receiveGroupMessage";
import { logger } from "@/infrastructure/logger";

const utf8 = new TextDecoder("utf-8", { fatal: true });

export interface GroupPayloadOpenerDeps {
  keys: SenderKeyStore;
  /** The device's clock as an ISO instant: what the chain records a step at. */
  nowIso: () => string;
  /** The one-shot keys an author handed for messages behind its chain. */
  oneShot: Pick<GroupMessageOneShotKeyRepository, "find" | "remove" | "numberAnswered">;
  /** Opens a one-shot key from this device's own seal (`openArchiveKeyBytes`). */
  openKey: (sealed: string) => Uint8Array;
}

export function makeGroupPayloadOpener(deps: GroupPayloadOpenerDeps): GroupPayloadOpener {
  return {
    async open({ payload, sender }, tx) {
      let text: string;
      let groupId: string;
      let from: { userId: string; deviceId: string };
      let messageNumber: number;
      let message: GroupMessage;
      try {
        text = utf8.decode(payload);
        message = parseGroupPayload(text);
        const { context } = message;
        groupId = context.groupId;
        from = { userId: context.senderUserId, deviceId: context.senderDeviceId };
        messageNumber = context.messageNumber;
      } catch (err) {
        return {
          kind: "refused",
          reason: `GROUP_PAYLOAD_MALFORMED: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      // MUTATION: the payload's sender unchecked — a chain steps for a device the
      // certificate did not prove.
      if (from.userId !== sender.userId || from.deviceId !== sender.deviceId) {
        return { kind: "refused", reason: "GROUP_SENDER_MISMATCH" };
      }
      const r = await receiveGroupMessage(
        { payload: text, conversationId: groupId, nowIso: deps.nowIso(), tx },
        { keys: deps.keys },
      );
      if (r.ok) {
        await r.commit(tx);
        return { kind: "opened", plaintext: r.plaintext };
      }
      if (r.reason === "awaiting-key") {
        return {
          kind: "wait",
          reason: "awaiting-key",
          senderDeviceId: r.senderDeviceId,
          epoch: r.epoch,
          messageNumber,
        };
      }
      // The chain in hand is past this message, which holds no skipped key for it.
      if (r.reason === "refused" && r.detail === "replayed") {
        return behindChain(
          deps,
          message,
          {
            groupId,
            senderUserId: from.userId,
            senderDeviceId: from.deviceId,
            epoch: message.context.epoch,
          },
          tx,
        );
      }
      return {
        kind: "refused",
        reason: "detail" in r && r.detail ? `${r.reason}: ${r.detail}` : r.reason,
      };
    },
  };
}

/**
 * A message behind the held chain: opened with its one-shot key under the HELD chain's signing
 * key, else waiting while its NUMBER is unanswered, else refused by name.
 */
async function behindChain(
  deps: GroupPayloadOpenerDeps,
  message: GroupMessage,
  chain: KeyChainRef,
  tx: Tx,
): ReturnType<GroupPayloadOpener["open"]> {
  const n = message.context.messageNumber;
  const said = { conversationId: chain.groupId, epoch: chain.epoch, message_number: n };
  const key = await deps.oneShot.find(tx, chain, n);
  if (key) {
    const held = await deps.keys.loadPeer(
      chain.groupId,
      chain.senderUserId,
      chain.senderDeviceId,
      chain.epoch,
      tx,
    );
    // A `replayed` answer means the chain is held; read again here, in this transaction.
    if (!held) throw new Error("a message behind a chain this device does not hold");
    // Used either way: a one-shot key opens one message once, or is refused for good.
    await deps.oneShot.remove(tx, chain, n);
    // MUTATION: the carried signing key trusted — a key under a foreign signer opens a forgery.
    if (toBase64(held.signingPublicKey) !== key.signing_public) {
      logger.warn("groupCrypto.message_key_refused", { ...said, why: "foreign-signer" });
      return { kind: "refused", reason: "message_key_foreign_signer" };
    }
    // Verified under the HELD chain's signing key, exactly as a chain open verifies.
    const opened = openWithMessageKey(message, deps.openKey(key.sealed_key), held.signingPublicKey);
    if (!opened.ok) {
      logger.warn("groupCrypto.message_key_refused", { ...said, why: opened.reason });
      return { kind: "refused", reason: `message_key_refused: ${opened.reason}` };
    }
    logger.info("groupCrypto.message_key_opened", said);
    return { kind: "opened", plaintext: opened.plaintext };
  }
  // Judged per NUMBER: only a number the author answered without its key is refused. One no want
  // named waits behind the chain and is asked for at once (`behind`): the chain is held and past
  // it, so nothing else will ever bring its key (4..8, never asked, were
  // refused on the answer to 3).
  // MUTATION: refused at once — a message whose key is on its way is lost before the answer.
  // MUTATION: the chain's answer read — a number no want named is refused as if declined.
  if (!(await deps.oneShot.numberAnswered(tx, chain, n))) {
    return {
      kind: "wait",
      reason: "awaiting-key",
      senderDeviceId: chain.senderDeviceId,
      epoch: chain.epoch,
      messageNumber: n,
      behind: true,
    };
  }
  // The author answered without its key (below the entitlement, or no longer kept): the line
  // names which message and why, never "replayed".
  logger.warn("groupCrypto.message_before_handed_chain", said);
  return { kind: "refused", reason: "message_key_not_given" };
}
