/**
 * The real parts of the headless stack's call judge (`headlessRing.ts`): the
 * account's own call crypto, contacts, blocks, call history and the missed-call notice — the
 * same ones `CallSignaling` and `CallManager` read on the app's path — the table a ring that
 * may still be live is kept in for the app (`call_rings_held`), and for a ring declined on the
 * notification: the ledger that holds the decline (`callDeclineLedger.ts`), the caller's door the
 * decline goes through, and the account's word to its other devices, queued in this stack's
 * outbox (the app's own path reaches the app's stack only, `ownRingWord.ts`).
 */

import { recordCallDeclined, recordCallLocal } from "@/core/use-cases/calls/localHistory";
import { queueOwnRingWord } from "@/calling/ownRingWord";
import { pendingRingDeclines, settleCallDecline } from "@/calling/native/callDeclineLedger";
import { logger } from "@/infrastructure/logger";
import { answerDeclinedRing } from "./declinedRingAnswer";
import { sha256 } from "@/data/crypto/core";
import { toBase64, toHex } from "@/data/crypto/utils/encoding";
import { HeldCallRingRepository } from "@/data/repositories/HeldCallRingRepository";
import type { LocalFirstInfra } from "@/infrastructure/CompositionRoot";
import {
  readContact,
  readRecordBody,
  type RecordReader,
} from "@/infrastructure/delivery/doorKeeper";
import { knownPeerName } from "@/shared/formatters/userDisplay";
import { HeadlessCallJudge } from "./headlessRing";

/** The kept rings of `infra`'s account, as the judge reads them (`answerKeptDeclines`). */
export function keptRingsOf(infra: LocalFirstInfra): HeldCallRingRepository {
  return new HeldCallRingRepository(infra.db);
}

export function headlessCallJudgeFor(infra: LocalFirstInfra, userId: string): HeadlessCallJudge {
  // The ring's gates on the WRITE connection, as `CallSignaling.freshRecords`.
  const fresh: RecordReader = { get: (sql, args) => infra.db.getFresh(sql, args) };
  return new HeadlessCallJudge({
    callCrypto: infra.callCrypto,
    selfUserId: userId,
    activeContactConversation: async peer => {
      const contact = await readContact(fresh, peer);
      return contact?.state === "active" ? contact.conversation_id : null;
    },
    blocked: async peer => {
      const [general, calls] = await Promise.all([
        infra.blockRepo.isUserBlocked(userId, peer),
        infra.blockRepo.isCallBlocked(userId, peer),
      ]);
      return general || calls;
    },
    callsOff: async () => {
      const body = (await readRecordBody(fresh, "calls-off", "self")) as {
        off?: unknown;
      } | null;
      return body?.off === true;
    },
    callerName: async peer => {
      const user = await infra.userRepo.findById(peer);
      return user ? (knownPeerName(user) ?? null) : null;
    },
    recordMissed: async ring => {
      const at = new Date(ring.startedAtMs).toISOString();
      return recordCallLocal(
        {
          callId: ring.callId,
          conversationId: ring.conversationId,
          callType: ring.media,
          initiatorUserId: ring.callerUserId,
          participants: [ring.callerUserId, userId],
          startedAt: at,
          endedAt: at,
          durationSeconds: 0,
          status: "MISSED",
          seenAt: null,
        },
        {
          db: infra.db,
          callHistoryRepo: infra.callHistoryRepo,
          conversationRepo: infra.conversationRepo,
        },
      );
    },
    // Every ring this judge records missed was over before this device saw it: its notice waits
    // for the mailbox read that may bring a sibling's `calls.seen`, as `CallManager`'s late ring
    // does — the tip of the pull whose page brought the ring, when one runs.
    // Not awaited: the page it is judged in would wait for its own pull's end. The headless run
    // awaits it (`lateMissedNoticesSettled`) before its stack goes.
    // MUTATION: awaited here — every late ring holds its page for the whole bound.
    noticeMissed: n => {
      void infra.noticeLateMissedCall(n, { orRunning: true });
    },
    holdForApp: (frame, firstSeenMs) =>
      new HeldCallRingRepository(infra.db).hold({
        envelope_digest: toHex(sha256(frame.envelope)),
        sender_user_id: frame.senderUserId,
        sender_device_id: frame.senderDeviceId,
        envelope: toBase64(frame.envelope),
        deposited_min: frame.depositedMin ?? 0,
        first_seen_ms: firstSeenMs,
        depositId: frame.depositId ?? null,
      }),
    pendingDeclines: () => pendingRingDeclines(userId),
    answerDeclined: ring =>
      answerDeclinedRing({ callCrypto: infra.callCrypto, callDoors: infra.callDoors }, ring),
    sayDeclined: async callId => {
      try {
        await infra.db.runInTransaction(tx =>
          queueOwnRingWord(tx, infra.outboxRepo, { selfUserId: userId, callId, word: "declined" }),
        );
      } catch (err) {
        logger.warn("call.ring_word_failed", {
          word: "declined",
          error: err instanceof Error ? err.name : "unknown",
        });
      }
    },
    recordDeclined: ring =>
      recordCallDeclined(
        {
          callId: ring.callId,
          declinedAt: new Date().toISOString(),
          call: {
            conversationId: ring.conversationId,
            callerUserId: ring.callerUserId,
            selfUserId: userId,
            callType: ring.media,
            rangAt: new Date(ring.startedAtMs).toISOString(),
          },
        },
        {
          db: infra.db,
          callHistoryRepo: infra.callHistoryRepo,
          conversationRepo: infra.conversationRepo,
        },
      ),
    settleDecline: callId => settleCallDecline(callId),
  });
}
