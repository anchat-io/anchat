/**
 * A RING ANSWERED OR DECLINED ON ONE DEVICE OF THE ACCOUNT IS SO ON ALL OF THEM.
 *
 * A call rings every device of the account. When one of them answers or declines, the caller ends
 * the ring on the others — with one seal for "cancelled", "answered elsewhere" and "declined
 * elsewhere" alike — so a sibling cannot tell from the caller's end what happened; it waits a
 * moment for the ACCOUNT's own word (`CallManager.ringEndWord`) and, with none, keeps a missed call
 * and posts its notice. Declined on the Pixel, the iPhone kept a missed call; answered on the
 * iPhone, the Pixel did.
 *
 * The word used to ride the call's own seal (`call.taken` under the own ring key). It never left
 * the answering device: a call seal claims the recipient's prekey through a CONTACT door, and an
 * account holds none of its own (`NoDoorForCallError`, both phones). It now rides what a
 * chat's read and `calls.seen` ride: a control to this account's OWN other devices (`dm.control`,
 * peer = self), sealed device to device, with a QUIET wake (`quietWakeOf`) so a sibling that is
 * asleep pulls it at once.
 *
 *   `call.ring-word {call_id, word: "answered" | "declined"}`
 *
 * Only the call's id and what became of it: nothing of the caller, the time or the media leaves
 * the device (the history stays local), and nothing goes to the caller beyond the decline or
 * the answer it already gets.
 *
 * SAID only for what the person did here: the device's answer once the call CONNECTS (the caller
 * bound it — an answer the caller's cancel overtook is no answer, and a sibling keeps its missed
 * call), and the person's own decline (`rejectCall`'s decline, a decline tapped before the ring
 * opened). Never for a ring this device ended by itself — its own ring timeout, an error, a failed
 * connection: nobody answered or declined, and a sibling keeps its missed call and its notice. It is
 * queued BEFORE the caller's frame, whatever becomes of that frame, with background time held on
 * its delivery (`sayOwnRingWord`).
 *
 * APPLIED twice over. In the deposit's transaction, whatever runs (a headless pull included): a
 * missed row this device already kept for the call is taken back (answered: no row, as for any
 * call answered elsewhere — and a decline an earlier word of a third device made goes too: the
 * answer wins) or kept as the decline it was (declined, seen), and the word is kept with the id
 * (local 0340), so a ring this device records only later is written as what the account did — no
 * row for an answer, a seen decline for a decline — with no notice. After
 * the commit (`OWN_RING_WORD`): a ring still sounding here ends as answered or declined elsewhere,
 * a ring end waiting for the word settles with it, and a notice already posted goes.
 *
 * AN OLDER BUILD does not know the label: its opener refuses it `DM_EVENT_UNKNOWN_LABEL`, the
 * deposit is acked and dropped with a warning. It goes on as before (the caller's end alone).
 */

import type { Tx } from "@/infrastructure/db";
import type { OutboxOpInput } from "@/infrastructure/sync/types";
import type { OpenedControlFields } from "@/infrastructure/delivery/interfaces";
import { DM_CONTROL_OP, newEventId } from "@/infrastructure/delivery/doorKeeper";
import { DM_CONTROL_ID_MAX } from "@/data/crypto/v2/dmControlBounds";
import { ownRingWordHeld, rememberOwnRingWord } from "@/data/repositories/callsSeenElsewhere";
import { logger } from "@/infrastructure/logger";
import { holdBackgroundTimeUntil } from "@/calling/endBackgroundTime";

/** What another device of the account did with a ring. */
export type OwnRingWord = "answered" | "declined";

/** The command an applied `call.ring-word` raises after its commit: `{ callId, word }`. */
export const OWN_RING_WORD = "own_ring_word";

type Outbox = { enqueue(tx: Tx, op: OutboxOpInput): Promise<{ outbox_id: string }> };

function isWord(v: unknown): v is OwnRingWord {
  return v === "answered" || v === "declined";
}

/** Queue the word for this account's other devices, in `tx`. */
export async function queueOwnRingWord(
  tx: Tx,
  outbox: Outbox,
  input: { selfUserId: string; callId: string; word: OwnRingWord },
): Promise<void> {
  const eventId = newEventId();
  await outbox.enqueue(tx, {
    op: DM_CONTROL_OP,
    idempotency_key: `call-ring-word:${eventId}`,
    payload: {
      type: "call.ring-word",
      // Addressed to this account itself: the planner sends it to the OTHER devices alone.
      peer_user_id: input.selfUserId,
      event_id: eventId,
      own_copy: false,
      // MUTATION: the call's caller or time sent too — a sibling learns more than the ring's end.
      body: { call_id: input.callId, word: input.word },
    },
  });
}

/**
 * How long the word's delivery holds the OS's background time: under the ~30 s iOS grants, and
 * long enough for the outbox to send what is due on a slow network.
 */
export const OWN_RING_WORD_DELIVERY_MS = 20_000;

/** What sends the queued word: the outbox's drain of what is due (`OutboxFlusher.drainDue`). */
type Sender = { drainDue(timeoutMs: number): Promise<unknown> };

/**
 * Tell this account's other devices that this device answered or declined `callId`. Best effort:
 * with no stack of `account` running (an account switch, a cold start), or an id no control holds,
 * it is said and dropped; the siblings then go by the caller's end alone, as before. Answers what
 * sends it once queued, or null when nothing was queued.
 */
export async function tellOwnDevicesRingWord(
  account: string,
  callId: string,
  word: OwnRingWord,
): Promise<Sender | null> {
  try {
    if (callId === "" || callId.length > DM_CONTROL_ID_MAX) {
      logger.warn("call.ring_word_unsendable", { word });
      return null;
    }
    // Fetched when it runs: the composition root is the whole app, and the call specs fake it.
    const { tryGetLocalFirstInfra } = await import("@/infrastructure/CompositionRoot");
    const infra = tryGetLocalFirstInfra();
    // MUTATION: any stack — the word of one account lands on the devices of the next.
    if (!infra || infra.selfUserId() !== account) {
      logger.warn("call.ring_word_no_stack", { word });
      return null;
    }
    await infra.db.runInTransaction(tx =>
      queueOwnRingWord(tx, infra.outboxRepo, { selfUserId: account, callId, word }),
    );
    logger.info("call.ring_word_queued", { word });
    return (infra.outboxFlusher as Sender | undefined) ?? null;
  } catch (err) {
    logger.warn("call.ring_word_failed", {
      word,
      error: err instanceof Error ? err.name : "unknown",
    });
    return null;
  }
}

/**
 * Say the word (`tellOwnDevicesRingWord`) and hold the OS's background time until it has left:
 * a decline on the iPhone's CallKit runs with the app in the background, and iOS suspends it
 * within moments of the tap — the queued word would then wait in the outbox until the phone is
 * next opened, long after the sibling kept its missed call. The time is asked for
 * at once, before the word is queued. Resolves once the word is queued (or dropped), never
 * rejects: the caller sends its own frame after it, whatever became of the word.
 * MUTATION: no background time held — a CallKit decline is suspended with its word unsent.
 */
export function sayOwnRingWord(account: string, callId: string, word: OwnRingWord): Promise<void> {
  const queued = tellOwnDevicesRingWord(account, callId, word);
  const delivered = queued.then(sender => sender?.drainDue(OWN_RING_WORD_DELIVERY_MS));
  holdBackgroundTimeUntil("own-ring-word", delivered, { word });
  return queued.then(() => undefined);
}

export interface ApplyOwnRingWordDeps {
  selfUserId: string;
  callHistoryRepo: {
    retractAnsweredElsewhere(callId: string, declinedBySibling: boolean, tx: Tx): Promise<boolean>;
    declineUnseenMissed(callId: string, seenAtIso: string, tx: Tx): Promise<boolean>;
  };
  now?: () => number;
}

export type OwnRingWordOutcome = "applied" | "not-own" | "malformed";

/** `call.ring-word` from an own device, in the deposit's transaction. */
export async function applyOwnRingWord(
  e: OpenedControlFields,
  tx: Tx,
  deps: ApplyOwnRingWordDeps,
): Promise<OwnRingWordOutcome> {
  // The pipeline already holds it to `own-devices`; said again where the rows are written.
  // MUTATION: any sender — a contact's deposit takes this account's missed calls away.
  if (e.sender.userId !== deps.selfUserId) return "not-own";
  const callId = e.body?.call_id;
  const word = e.body?.word;
  if (
    typeof callId !== "string" ||
    callId === "" ||
    callId.length > DM_CONTROL_ID_MAX ||
    !isWord(word)
  ) {
    return "malformed";
  }
  const nowMs = (deps.now ?? Date.now)();
  // Read before this word is kept: a DECLINED row here is a sibling's decline only if a word
  // said so, never this device's own.
  const before = await ownRingWordHeld(tx, callId, nowMs);
  // A ring this device records later (a headless pull, a ring opened late) is written as what the
  // account did, with no notice: none for an answer, a seen decline for a decline (local 0340).
  // MUTATION: not kept — a word ahead of the ring leaves a missed-call notice for it.
  const held = await rememberOwnRingWord(tx, callId, word, nowMs);
  if (held === "answered") {
    await deps.callHistoryRepo.retractAnsweredElsewhere(callId, before === "declined", tx);
  } else {
    await deps.callHistoryRepo.declineUnseenMissed(callId, new Date(nowMs).toISOString(), tx);
  }
  // What the account did as this device now holds it: an answer already in wins over a decline.
  tx.emit(OWN_RING_WORD, { callId, word: held });
  return "applied";
}

/** The `{ callId, word }` of an `OWN_RING_WORD` command, or null when it names none. */
export function ownRingWordOf(payload: unknown): { callId: string; word: OwnRingWord } | null {
  const p = payload as { callId?: unknown; word?: unknown } | undefined;
  if (typeof p?.callId !== "string" || p.callId === "" || !isWord(p.word)) return null;
  return { callId: p.callId, word: p.word };
}
