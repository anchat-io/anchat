/**
 * "Send now" on a parked message.
 *
 * A PARKED message was tried the whole of its attempt budget without an answer
 * and nothing sends it again until the next start (`isParkedRow`). This is that
 * start, on the user's word: the same revive boot runs (`OutboxRepository.
 * sendParkedNow`), then the chats that drew the pause draw a clock, and the
 * flusher is kicked. No second retry path: the flusher sends the revived rows
 * like any other.
 *
 * It revives every parked row of the account, not only the tapped message's: a
 * budget spent on an outage is spent for all of them, and boot does the same.
 */

import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { ChangeEmitter } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";

interface SendParkedNowDeps {
  outbox: Pick<OutboxRepository, "sendParkedNow">;
  emitter: Pick<ChangeEmitter, "emit">;
  /** The flusher's kick: it picks up what was just made due. */
  kick: () => void;
}

/** Returns the number of outbox rows made due. */
export async function sendParkedNow(deps: SendParkedNowDeps): Promise<number> {
  const { revived, conversationIds } = await deps.outbox.sendParkedNow();
  // Payload-less: a full re-read of the window, the chat's drift safety net,
  // because the rows that changed are every parked message of the account.
  for (const conversationId of conversationIds) {
    deps.emitter.emit(`messages_changed:${conversationId}`);
    deps.emitter.emit("messages_changed_global", { conversationId });
  }
  deps.emitter.emit("outbox_changed", { changedRows: revived });
  deps.kick();
  logger.info("sendParkedNow.done", { revived, conversations: conversationIds.length });
  return revived;
}
