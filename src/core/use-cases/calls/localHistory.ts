/**
 * The call history's writes: LOCAL to the device the call was on.
 *
 * No server table, no sync, no outbox op and no record carries a call: the
 * caller's placing device, the callee's answering device, every rung device of
 * an unanswered call (MISSED) and the declining device (DECLINED) each write
 * their own row, and a new or recovered device starts empty. Hiding one call
 * and deleting all are deletes of this device's rows; there is no other copy.
 */

import type { LocalDb } from "@/infrastructure/db";
import type {
  CallHistoryRepository,
  CallStatus,
  CallType,
} from "@/data/repositories/PendingTxCallHistoryRepositories";
import { isPartyOfCall } from "@/data/repositories/PendingTxCallHistoryRepositories";
import type { ConversationRepository } from "@/data/repositories/ConversationRepository";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";

interface RecordCallInput {
  callId: string;
  conversationId: string;
  callType: CallType;
  initiatorUserId: string;
  participants: string[];
  startedAt: string; // ISO
  endedAt: string; // ISO
  durationSeconds: number;
  status: Exclude<CallStatus, "ACTIVE">;
  /** Null when the call rang on this device (a MISSED one is badged), a time otherwise. */
  seenAt: string | null;
}

interface HistoryDeps {
  db: Pick<LocalDb, "runInTransaction">;
  callHistoryRepo: Pick<
    CallHistoryRepository,
    "findById" | "insertLocal" | "updateEndedLocal" | "deleteLocal" | "deleteAllLocal"
  > &
    Partial<Pick<CallHistoryRepository, "isUnseenMissed">>;
}

/** What a 1:1 call's row is named by when its ring named no conversation. */
type ConversationLookup = Pick<ConversationRepository, "findDirectBetween">;

interface RecordDeps extends HistoryDeps {
  conversationRepo: ConversationLookup;
}

/**
 * The conversation a 1:1 call's row names. A ring over doors names none
 * (`conversationId` ""), and a row without one could not be called back from the
 * Calls list. The two parties of a 1:1 call are contacts — an
 * accepted DM — so the row is named by that DM, read in the row's own
 * transaction. No DM between them (closed since): the row keeps none, said.
 */
async function conversationOfCall(
  given: string,
  parties: readonly string[],
  callId: string,
  conversations: ConversationLookup,
  tx: Tx,
): Promise<string> {
  if (given) return given;
  const two = Array.from(new Set(parties));
  if (two.length !== 2) {
    logger.warn("call.history_conversation_unresolved", { callId, why: "not_two_parties" });
    return "";
  }
  const found = await conversations.findDirectBetween(two[0], two[1], tx);
  if (found) return found;
  logger.info("call.history_conversation_unresolved", { callId, why: "no_direct_conversation" });
  return "";
}

/**
 * This device's row of a 1:1 call that ended here. Decided in one transaction:
 * a row already ended (the hang-up and its echo both end the call) stays as the
 * first pass wrote it; an ACTIVE row is ended; no row is made.
 *
 * Answers whether a missed-call notice is owed: the row is MISSED and unseen. A ring
 * recorded missed after another device of the account said it saw that call
 * (`calls.seen`; the repository writes it seen) owes none.
 */
export async function recordCallLocal(
  input: RecordCallInput,
  deps: RecordDeps,
): Promise<{ noticeOwed: boolean }> {
  const owed = async (tx: Tx): Promise<boolean> =>
    input.status === "MISSED" &&
    (deps.callHistoryRepo.isUnseenMissed
      ? await deps.callHistoryRepo.isUnseenMissed(input.callId, tx)
      : true);
  return deps.db.runInTransaction(async tx => {
    const existing = await deps.callHistoryRepo.findById(input.callId, tx);
    if (existing && existing.status !== "ACTIVE") return { noticeOwed: await owed(tx) };
    if (existing) {
      await deps.callHistoryRepo.updateEndedLocal(
        input.callId,
        input.endedAt,
        input.durationSeconds,
        input.status,
        tx,
      );
      return { noticeOwed: await owed(tx) };
    }
    // MUTATION: `input.conversationId` written as given — a ring over doors leaves "" and the
    // Calls list's call back has nothing to call.
    const conversationId = await conversationOfCall(
      input.conversationId,
      input.participants,
      input.callId,
      deps.conversationRepo,
      tx,
    );
    await deps.callHistoryRepo.insertLocal(
      {
        call_id: input.callId,
        conversation_id: conversationId,
        call_type: input.callType,
        initiator_user_id: input.initiatorUserId,
        participants: input.participants.length > 0 ? JSON.stringify(input.participants) : null,
        started_at: input.startedAt,
        ended_at: input.endedAt,
        duration_seconds: input.durationSeconds,
        status: input.status,
      },
      input.seenAt,
      tx,
    );
    // MUTATION: owed whatever the row says — a ring a sibling already saw posts its notice.
    return { noticeOwed: await owed(tx) };
  });
}

interface RecordCallDeclinedInput {
  callId: string;
  /** ISO — the moment of the decline. */
  declinedAt: string;
  /**
   * The call as the ring named it (its opened seal): what the row needs. Without
   * it, the decline is recorded only on a row this device already holds of the
   * call; a ring this device knows nothing of leaves no row (said, by count).
   */
  call?: {
    conversationId: string;
    callerUserId: string;
    selfUserId: string;
    callType: CallType;
    /** ISO — when the ring reached this device; the decline's moment when absent. */
    rangAt?: string;
  };
}

/**
 * This device's DECLINE of a call (pressed on the phone's own call
 * surface, with or without a call object): its own row, DECLINED, never badged.
 * The decline the caller hears is sent by the calling code (a `call.reject`);
 * this writes the history only, on this device only.
 */
export async function recordCallDeclined(
  input: RecordCallDeclinedInput,
  deps: Pick<HistoryDeps, "db"> &
    (
      | { callHistoryRepo?: undefined }
      | { callHistoryRepo: HistoryDeps["callHistoryRepo"]; conversationRepo: ConversationLookup }
    ),
): Promise<void> {
  if (!deps.callHistoryRepo) {
    // The calling code handed no history writer: the decline is still sent, and
    // nothing is recorded here. Named, not silent.
    logger.warn("call.history_decline_no_writer", { count: 1 });
    return;
  }
  const repo = deps.callHistoryRepo;
  const conversations = deps.conversationRepo;
  await deps.db.runInTransaction(async tx => {
    const existing = await repo.findById(input.callId, tx);
    if (existing) {
      if (existing.status === "ACTIVE") {
        await repo.updateEndedLocal(input.callId, input.declinedAt, 0, "DECLINED", tx);
      }
      return;
    }
    const call = input.call;
    if (!call) {
      logger.info("call.history_decline_unrecorded", { count: 1 });
      return;
    }
    const conversationId = await conversationOfCall(
      call.conversationId,
      [call.callerUserId, call.selfUserId],
      input.callId,
      conversations,
      tx,
    );
    await repo.insertLocal(
      {
        call_id: input.callId,
        conversation_id: conversationId,
        call_type: call.callType,
        initiator_user_id: call.callerUserId,
        participants: JSON.stringify([call.callerUserId, call.selfUserId]),
        started_at: call.rangAt ?? input.declinedAt,
        ended_at: input.declinedAt,
        duration_seconds: 0,
        status: "DECLINED",
      },
      input.declinedAt,
      tx,
    );
  });
}

/**
 * Delete ONE call from this device's history: any row the user is a party of,
 * whoever started the call. A row that is gone is already
 * deleted; a row of a call the user is no party of is the caller's bug, and
 * says so.
 */
export async function hideCall(
  input: { userId: string; callId: string },
  deps: HistoryDeps,
): Promise<void> {
  await deps.db.runInTransaction(async tx => {
    const row = await deps.callHistoryRepo.findById(input.callId, tx);
    if (!row) return;
    if (!isPartyOfCall(row, input.userId)) {
      throw new Error("the call is not in this account's history");
    }
    await deps.callHistoryRepo.deleteLocal(input.callId, tx);
  });
}

/** Delete every call of the user from this device's history. There is no other copy. */
export async function deleteAllCallHistory(
  input: { userId: string },
  deps: HistoryDeps,
): Promise<void> {
  await deps.db.runInTransaction(async tx => {
    await deps.callHistoryRepo.deleteAllLocal(input.userId, tx);
  });
}
