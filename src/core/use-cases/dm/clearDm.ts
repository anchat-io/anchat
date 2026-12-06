/**
 * Clear chat in a direct conversation: delete, for everyone, every
 * message this account sent in the DM, with every file it sent.
 *
 * Nothing new travels. It is the existing delete for everyone (`dm.delete`)
 * over every own message this device holds, through the one bulk delete
 * (`deleteMessages`), so it owes and keeps exactly what a delete does:
 *
 * - a message that never left this phone is taken back, its sealed files
 *   removed and its claimed files released;
 * - the rest are marked deleted here and named in `dm.delete` deposits to the
 *   peer's devices and this account's other devices (`ownCopy`), one row per
 *   control's worth of ids (`dmDeleteIdsPerControl`: one control
 *   cannot carry more, so "one row" for a long chat would be refused at its
 *   plan), never one per message; a message whose send is still on its way is
 *   deleted by a row chained behind that send;
 * - each row releases the files this account stored for its messages
 *   (`attachment.release`, a child of the row: a delete the peer was refused
 *   releases nothing and the messages are restored);
 * - the delete stands at a position on the author's clock, so a later copy of
 *   a deleted message loses to it on every device.
 *
 * Only this account's messages (the peer's are the peer's), never the
 * friendship, never a group (a private group's delete is `grp.delete`; a group
 * clear is a separate decision). A server notice (`SYSTEM`) is nobody's
 * message and is not cleared.
 *
 * In CHUNKS, each its own transaction (`clearChunkSize`): a delete is about
 * eight statements a message, and one transaction over thousands of them held
 * the write lane past `LANE_TURN_BOUND_MS`, failing the clear and everything
 * queued behind it. A chunk is the delete of its messages whole — the rows
 * marked, their deposits and releases queued, `message_ranges` kept by the
 * delete's own writers in that transaction — so a clear interrupted between
 * two chunks (the app killed, a chunk refused) leaves every chunk before it
 * delivered and every message after it untouched, and Clear chat again goes on
 * from there: it reads the own messages still live. Every chunk deletes at the
 * clear's one moment.
 */

import type { LocalDb } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { DomainError } from "@/core/use-cases/messages/sendMessage";
import { deleteMessages } from "@/core/use-cases/messages/deleteMessage";
import { dmDeleteIdsPerControl } from "@/data/crypto/v2/dmControlBounds";
import { DM_DELETE_MAX_IDS, dmControlCapacity } from "@/data/crypto/v2/dmEvent";
import { dmPeerOf } from "./sendDm";

/** Clear chat was asked of a conversation that is not a DM on this device. */
export const DM_CLEAR_NOT_A_DM = "DM_CLEAR_NOT_A_DM";

type ClearDeps = Parameters<typeof deleteMessages>[1];

/**
 * The messages one transaction of a clear deletes. A sync page's size (at most
 * 100 events, `DELTA_PAGE_LIMIT`) is the largest turn this app is known to hold
 * well inside the lane's bound, at about the statements a message here costs;
 * cut to a whole number of `dm.delete` rows (the ids one control carries, as
 * `deleteMessages` cuts them), so no chunk leaves a part-filled row but the
 * clear's last.
 */
export function clearChunkSize(): number {
  const perControl = Math.min(
    DM_DELETE_MAX_IDS,
    dmDeleteIdsPerControl(dmControlCapacity("message.deleted")),
  );
  return Math.max(perControl, Math.floor(100 / perControl) * perControl);
}

/**
 * The messages Clear chat deletes: this account's, live, not a server notice.
 * Read on the write connection: the dialog's count and the clear must see the
 * send the person made a moment ago.
 */
export async function ownClearableDmMessageIds(
  db: Pick<LocalDb, "getAllFresh">,
  conversationId: string,
  userId: string,
): Promise<string[]> {
  const rows = await db.getAllFresh<{ message_id: string }>(
    `SELECT message_id FROM messages
      WHERE conversation_id = ? AND sender_id = ? AND deleted_at IS NULL
        AND content_type != 'SYSTEM'
      ORDER BY sent_at, message_id`,
    [conversationId, userId],
  );
  return rows.map(r => r.message_id);
}

/**
 * Delete every own message of the DM for everyone. Works offline: every row it
 * writes is queued. Returns what was deleted (taken back or queued) and what was
 * not (gone or deleted meanwhile). Idempotent: a second clear finds nothing;
 * after an interrupted one it finds what the interruption left.
 */
export async function clearOwnDmMessages(
  input: { conversationId: string; userId: string },
  deps: ClearDeps,
): Promise<{ deleted: string[]; skipped: string[] }> {
  // A DM is the only place this is offered: a group's delete reaches members, not a peer.
  if ((await dmPeerOf(deps.db, input.conversationId, input.userId)) === null) {
    throw new DomainError(DM_CLEAR_NOT_A_DM);
  }
  const ids = await ownClearableDmMessageIds(deps.db, input.conversationId, input.userId);
  if (ids.length === 0) {
    logger.info("dm.clear", { count: 0 });
    return { deleted: [], skipped: [] };
  }
  // One moment for the whole clear, whichever chunk carries a message.
  const at = deps.now?.() ?? new Date();
  const chunkDeps: ClearDeps = { ...deps, now: () => at };
  const size = clearChunkSize();
  const result = { deleted: [] as string[], skipped: [] as string[] };
  let chunks = 0;
  for (let i = 0; i < ids.length; i += size) {
    // Own messages only, so the role grants nothing more than authorship does.
    const part = await deleteMessages(
      {
        conversationId: input.conversationId,
        messageIds: ids.slice(i, i + size),
        userId: input.userId,
        userRole: "MEMBER",
      },
      chunkDeps,
    );
    result.deleted.push(...part.deleted);
    result.skipped.push(...part.skipped);
    chunks++;
  }
  logger.info("dm.clear", {
    count: ids.length,
    chunks,
    deleted: result.deleted.length,
    skipped: result.skipped.length,
  });
  return result;
}
