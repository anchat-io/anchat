/**
 * A feed copy of a message says it exists; it does not carry it.
 *
 * `message.notice` (a new message) and `message.edit-notice` (a new version of
 * one) reach every member's feed instead of the message itself, which stays on
 * the conversation's own `message.new` / `message.edited` and in the row. Two
 * facts, two names: "here is the message" and "a message exists — take it from
 * where it is" are never one representation.
 *
 * A notice WRITES NO MESSAGE ROW. It decides, inside the feed page's
 * transaction, whether this device still lacks the body, and if so records
 * where it is: a public group (archive) gets one `message_fetches_owed` row, in
 * this transaction, read later by position from the conversation's history. (A
 * DM and a private group have no notices: they are deposits, .)
 * The ask is emitted with `tx.emit`, so it fires after the page commits; the
 * owed-drain wiring runs it (`owedDrainWiring.ts`). The body lands through
 * `writeSyncedMessage`, the writer that owes every rule the live apply owes —
 * and only then does the chat list re-sort (never on the notice: it would show
 * a newer position with an older preview).
 */

import { isConversationClosed } from "@/data/repositories/conversationWipes";
import { recordOwedFetch } from "@/data/repositories/MessageFetchesOwedRepository";
import type { MessageRepository } from "@/data/repositories/MessageRepository";
import type { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { isUserPurged } from "@/data/repositories/purgedUsers";
import type { Tx } from "@/infrastructure/db";
import type { ApplyHandler, SyncEngine } from "@/infrastructure/sync/SyncEngine";
import { canonicalSeq } from "./_seq";

/** Fired after a page whose notices recorded public-group fetches. */
export const MESSAGE_FETCHES_OWED = "message_fetches_owed";

export interface MessageNoticeDeps {
  messageRepo: Pick<MessageRepository, "findVersionById">;
  participantRepo: Pick<ConversationParticipantRepository, "mayHoldMessage">;
  selfUserId: () => string | null;
  /**
   * Whether this device follows `conversation/<id>` live (its chat is open, or a
   * snapshot subscribed it) and is not refused it: its own pull brings the
   * body, and a fetch from here would download it a second time.
   */
  followsConversation: (conversationId: string) => boolean;
}

/** What a notice says, read strictly: a notice that does not say it is a server bug, said. */
interface Notice {
  messageId: string;
  conversationId: string;
  cryptoModel: string;
  createdSeq: number;
  serverSeq: number;
}

function text(data: Record<string, unknown>, key: string, type: string): string {
  const v = data[key];
  if (typeof v !== "string" || v.length === 0) {
    throw new Error(`${type} without ${key}: ${JSON.stringify(data)}`);
  }
  return v;
}

function readNotice(type: string, data: Record<string, unknown>, serverSeq: number): Notice {
  const createdSeq = data.created_seq;
  if (typeof createdSeq !== "number" || !Number.isSafeInteger(createdSeq) || createdSeq < 1) {
    throw new Error(`${type} without a position: ${JSON.stringify(data)}`);
  }
  return {
    messageId: text(data, "message_id", type),
    conversationId: text(data, "conversation_id", type),
    cryptoModel: text(data, "crypto_model", type),
    createdSeq,
    serverSeq,
  };
}

/**
 * Record where the body of `n` is, in the page's transaction: a fetch row of the public
 * group's history. A notice of any other conversation cannot exist (a DM and a private group
 * are deposits, never server events): it is refused by name, not read as an owed body.
 */
async function owe(n: Notice, tx: Tx): Promise<void> {
  if (n.cryptoModel !== "archive") {
    throw new Error(
      `message notice for ${n.conversationId}, a conversation the server does not host (${n.cryptoModel})`,
    );
  }
  await recordOwedFetch(tx, n.conversationId, n.createdSeq);
  tx.emit(MESSAGE_FETCHES_OWED);
}

export const applyMessageNotice =
  (deps: MessageNoticeDeps): ApplyHandler =>
  async (data, tx, event) => {
    const n = readNotice("message.notice", data, canonicalSeq(data, event));
    // The live apply's guards, before anything is recorded: a purged sender's
    // message is never stored, and an erased conversation takes nothing more.
    if (await isUserPurged(tx, text(data, "sender_id", "message.notice"))) return;
    if (await isConversationClosed(tx, n.conversationId)) return;
    // Held at this version or a newer one: the sender's own echo, or an open
    // chat that already pulled it.
    const held = await deps.messageRepo.findVersionById(n.messageId, tx);
    if (held && held.server_seq !== null && held.server_seq >= n.serverSeq) return;
    // Its conversation's own pull brings the body.
    if (deps.followsConversation(n.conversationId)) return;
    await owe(n, tx);
  };

export const applyMessageEditNotice =
  (deps: MessageNoticeDeps): ApplyHandler =>
  async (data, tx, event) => {
    const n = readNotice("message.edit-notice", data, canonicalSeq(data, event));
    if (await isConversationClosed(tx, n.conversationId)) return;
    // AN EDIT NEVER PLACES A ROW: a message this device does not hold
    // arrives, at its current version, with the history if it is ever this
    // member's — the edit of one said before a member joined is not theirs.
    const held = await deps.messageRepo.findVersionById(n.messageId, tx);
    if (!held) return;
    if (held.server_seq !== null && held.server_seq >= n.serverSeq) return;
    const self = deps.selfUserId();
    if (
      !self ||
      !(await deps.participantRepo.mayHoldMessage(n.conversationId, self, n.createdSeq, tx))
    ) {
      return;
    }
    if (deps.followsConversation(n.conversationId)) return;
    await owe(n, tx);
  };

export function registerMessageNoticeHandlers(engine: SyncEngine, deps: MessageNoticeDeps): void {
  engine.registerHandler("message.notice", applyMessageNotice(deps));
  engine.registerHandler("message.edit-notice", applyMessageEditNotice(deps));
}
