/**
 * The author's clock of a direct conversation.
 *
 * A DM has no server topic any more, so nothing on the server assigns its
 * order. The order is the AUTHOR's: every content event carries a position
 * from a hybrid logical clock kept per conversation, sealed inside the event,
 * so every device of both parties places a message where its author did.
 *
 *   position = max(now_ms × 1024, last_position + 1)
 *   on applying any event at p: last_position = max(last_position, p)
 *
 * Wall time leads (positions read as time, to the millisecond), the counter
 * breaks ties within a millisecond (up to 1024 acts), and observing the peer's
 * positions keeps this device's next one above everything it has seen — so a
 * reply always sorts after what it answers, whichever phone's clock is behind.
 * The largest value (≈ 1.8 × 10¹⁵ in this century) is a safe integer and an
 * SQLite INTEGER.
 *
 * The clock is a row (`dm_clock`, local migration 0207) written in the
 * transaction of the act it places, so a position is never handed out twice.
 */

import type { Tx } from "@/infrastructure/db";
import { ACCEPT_WINDOW_MS } from "@/data/crypto/v2/senderCert";

/** Positions per millisecond: the counter's room. */
export const POSITION_PER_MS = 1024;

/** The millisecond a position stands for. */
export function positionMs(position: number): number {
  return Math.floor(position / POSITION_PER_MS);
}

/**
 * The next position of `conversationId` on this device, recorded as the clock's
 * last in the caller's transaction (the transaction that writes the act it
 * places). `nowMs` is this device's clock.
 */
export async function nextPosition(
  tx: Pick<Tx, "get" | "execute">,
  conversationId: string,
  nowMs: number,
): Promise<number> {
  if (!Number.isSafeInteger(nowMs) || nowMs <= 0) {
    throw new Error(`dmClock: ${nowMs} is not a time`);
  }
  const row = await tx.get<{ last_position: number }>(
    `SELECT last_position FROM dm_clock WHERE conversation_id = ?`,
    [conversationId],
  );
  const position = Math.max(nowMs * POSITION_PER_MS, (row?.last_position ?? 0) + 1);
  if (!Number.isSafeInteger(position)) {
    throw new Error(`dmClock: position ${position} of ${conversationId} is past a safe integer`);
  }
  await tx.execute(
    `INSERT INTO dm_clock (conversation_id, last_position) VALUES (?, ?)
     ON CONFLICT(conversation_id) DO UPDATE SET last_position = excluded.last_position`,
    [conversationId, position],
  );
  return position;
}

/**
 * An event at `position` was applied: the clock never hands out a position at
 * or below it again. Monotonic: an older position changes nothing.
 */
export async function observePosition(
  tx: Pick<Tx, "execute">,
  conversationId: string,
  position: number,
): Promise<void> {
  if (!Number.isSafeInteger(position) || position <= 0) {
    throw new Error(`dmClock: ${position} is not a position`);
  }
  await tx.execute(
    `INSERT INTO dm_clock (conversation_id, last_position) VALUES (?, ?)
     ON CONFLICT(conversation_id) DO UPDATE
       SET last_position = MAX(dm_clock.last_position, excluded.last_position)`,
    [conversationId, position],
  );
}

/**
 * A position whose time is past what the deposit could have been sealed at:
 * the minute the server accepted it, plus that minute, plus the
 * window a sealed deposit may wait. Such an event is refused
 * (`POSITION_AHEAD`): a position far in the future would pin every later
 * message of the conversation below it. An older position is accepted — a
 * message sent late sorts where its author placed it.
 */
export function isPositionAhead(position: number, depositedMin: number): boolean {
  return positionMs(position) > depositedMin * 60_000 + 60_000 + ACCEPT_WINDOW_MS;
}
