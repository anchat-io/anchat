/**
 * rollbackRefusedPrivacyException — undo, on this device, an exception grant the
 * server refused for good (Wallet Cloak exceptions included).
 *
 * The grant is written locally before the server sees it. When the server
 * refuses — a lapsed subscription, a room, a Wallet Cloak exception outside a
 * direct chat — the device would otherwise list an exposure the server never
 * accepted, and the exceptions screen exists to answer "where am I exposed?".
 *
 * Only the flags the refused write turned ON are cleared, and only on a TERMINAL
 * refusal. A write names just the flag it changes, so the other flags in the row
 * were never part of it and stay. A row left with nothing on is deleted by the
 * repository, as always. A write that ran out of retries is revived on the next
 * boot and may still land, so it is left alone.
 *
 * Known edge: a write that re-sent a flag the server already held, refused for
 * another reason (say, after leaving the chat), clears that flag here while the
 * server keeps it. The next sync of the feed restores the truth; nothing is
 * exposed by it, since the local row only over- or under-reports.
 */

import type { LocalDb } from "@/infrastructure/db";
import {
  EXCEPTION_FLAG_COLUMN,
  type ConversationPrivacyExceptionRepository,
} from "@/data/repositories/ConversationPrivacyExceptionRepository";

/**
 * The server's `details.reason` for a grant that did not know of another
 * device's later decision (serverless/conversation-privacy-exception-set).
 * A different fact from a room, a tier gate or a lapsed device: the user is told
 * the exception was changed elsewhere, not that it "could not be saved".
 */
export const GRANT_DECIDED_ELSEWHERE = "decided_on_another_device";

interface RollbackRefusedPrivacyExceptionDeps {
  db: LocalDb;
  privacyExceptionRepo: ConversationPrivacyExceptionRepository;
}

const asString = (value: unknown): string | null =>
  typeof value === "string" && value ? value : null;

/** Returns whether a local grant was undone. */
export async function rollbackRefusedPrivacyException(
  outboxId: string,
  deps: RollbackRefusedPrivacyExceptionDeps,
): Promise<boolean> {
  return deps.db.runInTransaction(async tx => {
    const outbox = await tx.get<{ payload: string }>(
      `SELECT payload FROM outbox
        WHERE outbox_id = ? AND op = 'conversation.privacy-exception-set'
          AND status = 'FAILED' AND terminal = 1`,
      [outboxId],
    );
    if (!outbox) return false;
    const payload = JSON.parse(outbox.payload) as Record<string, unknown>;
    const conversationId = asString(payload.conversation_id);
    const userId = asString(payload.user_id);
    if (!conversationId || !userId) return false;
    const granted = Object.values(EXCEPTION_FLAG_COLUMN).filter(c => Number(payload[c]) === 1);
    if (granted.length === 0) return false;

    const stored = await deps.privacyExceptionRepo.findInTx(conversationId, userId, tx);
    if (!stored) return false;
    const next = { ...stored };
    for (const column of granted) next[column] = 0;
    await deps.privacyExceptionRepo.upsertLocal(next, tx);
    return true;
  });
}
