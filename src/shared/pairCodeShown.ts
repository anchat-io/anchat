/**
 * What Settings shows of the account's pair code: EVERY device shows the
 * same code, the one the server holds now — the settings row as it took it in the server's order
 * (an ack, a sibling's mail). A code drawn on this device is never shown: it lives in its
 * rotation's outbox row until the server accepts it, and then it reaches every device together.
 *
 * Pure: the row, the account's oldest unsettled write of the code (`oldestUnsettledOfKey`), and
 * the clock. The note says one thing, the first that holds:
 *  - a write of this device's waits on the server's budget: when the new code comes (PROF-008);
 *  - a write of this device's is on its way: a new code is coming (PROF-010);
 *  - another device changed the code and its mail has not arrived (`invite_code_awaited`): the
 *    code is on its way from that device (PROF-011) — the server holds only its tag, so this
 *    device has no code to show and makes none up.
 */
import {
  pairCodeComing,
  pairCodeOnItsWay,
  pairCodeWaitingNote,
  type FriendlyError,
} from "@/shared/errorMessages";

export interface PairCodeSettings {
  invite_code: string | null;
  invite_code_awaited?: number | null;
}

export interface PairCodeWrite {
  status: string;
  failed_reason: string | null;
  next_attempt_at: string | null;
}

export function pairCodeShown(
  settings: PairCodeSettings | null,
  codeWrite: PairCodeWrite | null,
  nowMs: number,
): { code: string | null; note: FriendlyError | null } {
  // MUTATION (the draw shown): a code the server may refuse, or another device outrun, is
  // handed out from this screen.
  const code = settings?.invite_code ?? null;
  const note =
    pairCodeWaitingNote(codeWrite, nowMs) ??
    (codeWrite ? pairCodeComing : null) ??
    (settings?.invite_code_awaited === 1 ? pairCodeOnItsWay : null);
  return { code, note };
}

/** Whether a tap on "new code" can be taken now: not while this device's rotation is being sent. */
export function pairCodeRotatable(codeWrite: PairCodeWrite | null): boolean {
  return codeWrite?.status !== "INFLIGHT";
}
