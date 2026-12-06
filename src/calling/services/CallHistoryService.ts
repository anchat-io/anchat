/**
 * Call History Service: this device's own call history.
 *
 * The history is LOCAL to the device the call was on: no
 * server table, no sync, no outbox op and no record carries it, and a new or
 * recovered device starts empty. `saveCallToHistory` is the writer of a 1:1
 * call's row on every device the call was on: the caller's placing device, the
 * callee's answering device, every rung device of an unanswered call (MISSED),
 * the declining device (DECLINED). A Space's row is its join and leave's
 * (`@/core/use-cases/spaces`). Hiding one call and deleting all are local
 * deletes; there is no other copy.
 *
 * Callers:
 *   - `src/features/calls/hooks/useCallHistory.ts`
 *   - `src/calling/components/GlobalCallOverlay.tsx` (saveCallToHistory)
 */

import { dismissMissedCallNotices, noticeMissedCallUnlessSeen } from "@/calling/missedCallNotice";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { now } from "@/shared/database/timestamps";
import type { Call } from "../types/CallTypes";
import {
  isPartyOfCall,
  type CallHistoryRow,
  type CallStatus,
  type CallType,
} from "@/data/repositories/PendingTxCallHistoryRepositories";
import { hideCall, recordCallLocal } from "@/core/use-cases/calls";
import { queueMissedCallsSeen } from "@/calling/missedCallsSeen";
import { purgeCallsSeenElsewhere } from "@/data/repositories/callsSeenElsewhere";
import { meshHistoryEntry } from "@/calling/mesh/meshHistory";
import { GroupCallRepository } from "@/data/repositories/GroupCallRepository";
import { peerDisplayName } from "@/shared/formatters/userDisplay";
import { logger } from "@/infrastructure/logger";
import { holdBackgroundTimeUntil } from "@/calling/endBackgroundTime";
import type { OwnRingWord } from "@/calling/ownRingWord";

/** End reasons that mean the call was NOT answered. */
const UNANSWERED_REASONS = new Set([
  "REJECTED",
  "DECLINED",
  // Declined on another device of the account: the account's decline.
  "DECLINED_ELSEWHERE",
  "NO_ANSWER",
  "TIMEOUT",
  "CANCELLED",
  "BUSY",
  // Setup/connection failures — without these a call that died in setup
  // recorded (and synced) as COMPLETED with duration 0, polluting history.
  "ERROR",
  "CONNECTION_FAILED",
  // Nobody was rung: the person's ring budget was spent.
  "RING_LIMITED",
  // The device that rang (or answered) left its account before the call connected.
  "PEER_DEVICE_REMOVED",
]);

function tryGetInfra(): ReturnType<typeof getLocalFirstInfra> | null {
  try {
    return getLocalFirstInfra();
  } catch {
    return null;
  }
}

/**
 * Map a finished Call's endReason to the canonical history status. Exported:
 * the calling code names a call's end with the same status the history row
 * keeps, so the two never disagree.
 */
export function deriveStatus(call: Call): CallStatus {
  // A call that never connected cannot be COMPLETED, whatever the reason says.
  //
  // The reason string alone decided this, and an unrecognised one fell through
  // to COMPLETED at the bottom. `endCallInternal` runs twice on a cancelled
  // call — once for the hangup, once for the echo about a second later — and it
  // MUTATES the shared Call. saveCallToHistory reads endReason after an await,
  // so when the echo lands inside that window the reason read here is
  // REMOTE_HANGUP, which is in no list, and the call was stored as answered.
  //
  // Both symptoms follow from that one value. call-push-handler returns early
  // and silently on COMPLETED, so no missed-call push is sent, and wasMissed is
  // false, so the row is not red. Pure timing, which is why it was intermittent
  // and why both observed failures happened while the app was backgrounding.
  //
  // connectedAt is the fact, not an interpretation of it: it is set when the
  // media actually connects. Checking it closes the whole class rather than the
  // one reason string that exposed it — REMOTE_HANGUP today, anything unlisted
  // tomorrow.
  if (call.connectedAt == null) {
    if (isDeclineReason(call.endReason)) return "DECLINED";
    // A block that ended it (and a calls-only block's):
    // nobody declined and nobody was left hanging — the status the server's
    // own end of it records (block-user, call-block-user).
    if (
      call.endReason === "BLOCKED_BY_YOU" ||
      call.endReason === "BLOCKED_BY_THEM" ||
      call.endReason === "CALLS_BLOCKED_BY_YOU"
    )
      return "FAILED";
    if (call.endReason && UNANSWERED_REASONS.has(call.endReason)) {
      if (
        call.endReason === "NO_ANSWER" ||
        call.endReason === "TIMEOUT" ||
        call.endReason === "CANCELLED"
      )
        return "MISSED";
      return "FAILED";
    }
    // Never connected and the reason is unrecognised. MISSED, because that is
    // what the callee experienced: it rang and nobody spoke. Falling through to
    // COMPLETED here is exactly the defect.
    return "MISSED";
  }

  if (call.endReason && UNANSWERED_REASONS.has(call.endReason)) {
    if (isDeclineReason(call.endReason)) return "DECLINED";
    // NO_ANSWER/TIMEOUT and a caller CANCEL-before-answer are all a MISSED
    // incoming call for the callee (red in history). CANCELLED is set only when
    // the CALLER hangs up during CALLING (pre-answer) — so for the callee it IS a
    // missed call; for the caller's own row (OUTGOING + non-COMPLETED) it renders
    // as "No Answer"/unanswered, not red. Without CANCELLED here it fell to FAILED
    // → wasMissed=false → the callee saw "Missed" text but no red.
    if (
      call.endReason === "NO_ANSWER" ||
      call.endReason === "TIMEOUT" ||
      call.endReason === "CANCELLED"
    )
      return "MISSED";
    return "FAILED";
  }
  return "COMPLETED";
}

/** A decline, this device's or another device's of the account. */
function isDeclineReason(reason: string | undefined): boolean {
  return reason === "DECLINED" || reason === "REJECTED" || reason === "DECLINED_ELSEWHERE";
}

function toCallType(value: string | undefined): CallType {
  if (value === "VIDEO" || value === "SPACE") return value;
  return "AUDIO";
}

/**
 * An incoming call this user ended here before it connected: answered on CallKit and hung up
 * before the media came, or hung up while it rang. Their own act, seen here: kept as today
 * (MISSED) but written seen, so no notice, no red dot and no `calls.seen`. Any
 * other unanswered end keeps the missed-call rules.
 */
function endedHereUnconnected(call: Call): boolean {
  return call.connectedAt == null && call.endReason === "LOCAL_HANGUP";
}

/**
 * Declined on another device of the account: this person's own act on that device,
 * kept here as the decline it was and written seen — no notice, no red dot.
 * MUTATION: written unseen — a call turned down on the other phone is badged here.
 */
function declinedElsewhere(call: Call): boolean {
  return call.endReason === "DECLINED_ELSEWHERE";
}

/**
 * Save a call that ended on this device to this device's history. Every device
 * the call was on writes its own row: placed here, answered here, rung here
 * and not answered (MISSED), declined here (DECLINED). Nothing is sent anywhere.
 *
 * `ringEndWord` (`CallManager.ringEndWord`): the ring was stopped by its caller's ring end, one
 * seal for a cancel and for "another device of yours answered / declined". The MISSED row is
 * written now, whatever the word: the OS may suspend the app at any moment after a ring stops on a
 * locked phone, and a missed call must never be lost. Only the notice waits for the
 * word, as a job of the stack the row was written in, with the OS's background time held on it;
 * the word takes the row back instead (answered), or keeps it as the decline it was (declined). Nothing of it touches a stack that came after (an account
 * switch): the deferred work holds the infra it began with and stops once that stack closes.
 */
export async function saveCallToHistory(
  call: Call,
  userId: string,
  opts: { ringEndWord?: Promise<OwnRingWord | null> | null } = {},
): Promise<void> {
  try {
    // A Space's row is written by this device's own join (`@/core/use-cases/spaces`);
    // this device leaving it (a leave, a removal, a teardown, the Space's end)
    // closes it here. The Space goes on for the others.
    if (call.isGroupCall) {
      const infra = tryGetInfra();
      if (!infra) return;
      const leftAt = call.endedAt ? new Date(call.endedAt).toISOString() : now();
      await infra.db.runInTransaction(tx =>
        infra.callHistoryRepo.closeActiveLocal(call.callId, leftAt, "COMPLETED", tx),
      );
      return;
    }
    // A mesh call's history is its group call's, kept by its own rows.
    if (call.mesh) return;
    // Answered on another device of this account: that device keeps the call.
    // This one only rang, and a call that was answered is not missed.
    if (call.endReason === "ANSWERED_ELSEWHERE") return;
    const infra = tryGetInfra();
    if (!infra) return;

    const startedAt = new Date(call.startedAt).toISOString();
    const endedAt = call.endedAt ? new Date(call.endedAt).toISOString() : now();
    const durationSeconds = Math.round(call.duration ?? 0);
    const status = deriveStatus(call);

    const participantIds = Array.from(call.participants?.keys?.() ?? []);
    if (participantIds.length === 0 && call.calleeId) {
      participantIds.push(call.callerId, call.calleeId);
    }

    const recorded = await recordCallLocal(
      {
        callId: call.callId,
        conversationId: call.conversationId,
        callType: toCallType(call.callType),
        initiatorUserId: call.callerId,
        participants: participantIds,
        startedAt,
        endedAt,
        durationSeconds,
        status: status === "ACTIVE" ? "COMPLETED" : status,
        // A call that rang here is badged until the Calls tab is opened (a
        // MISSED one is all the badge counts); one placed here never is, nor a
        // ring this user ended here (`endedHereUnconnected`).
        seenAt:
          call.callerId === userId || endedHereUnconnected(call) || declinedElsewhere(call)
            ? endedAt
            : null,
      },
      {
        db: infra.db,
        callHistoryRepo: infra.callHistoryRepo,
        conversationRepo: infra.conversationRepo,
      },
    );
    // A ring missed here is told here: no server sends a missed-call wake. Not one
    // another device of the account already saw (`calls.seen`): its row was written seen.
    if (status !== "MISSED" || call.callerId === userId) return;
    const caller = call.participants?.get?.(call.callerId);
    const notice = () =>
      noticeMissedCallUnlessSeen({ callId: call.callId, callerName: caller?.displayName }, () =>
        infra.db.runInTransaction(tx => infra.callHistoryRepo.isUnseenMissed(call.callId, tx)),
      );
    const word = opts.ringEndWord;
    if (!word) {
      if (recorded.noticeOwed) await notice();
      return;
    }
    // MUTATION: awaited before the write — the app suspended inside the wait loses the call.
    const held = infra.holdMissedNotice(async stackGone => {
      const said = await word;
      if (said === "answered") {
        // MUTATION: kept — a call answered on the other phone stays missed here.
        if (!stackGone()) await retractMissedRing(call.callId, infra);
        return;
      }
      if (said === "declined") {
        // MUTATION: kept as missed — a call declined on the other phone posts a notice here.
        if (!stackGone()) await declineMissedRing(call.callId, infra);
        return;
      }
      if (recorded.noticeOwed) await notice();
    });
    // MUTATION: not held — iOS suspends the app inside the wait and the call goes untold.
    holdBackgroundTimeUntil("missed-call-notice", held, { callId: call.callId });
  } catch (err) {
    logger.error("call.history_save_failed", err instanceof Error ? err : new Error(String(err)));
  }
}

/**
 * Take back a ring kept here as missed that another device of this account answered (its word
 * came after the row was written): the unseen MISSED row goes, and its notice with it. A row
 * already seen stays. `infra`: the stack the row was written in; absent, the one running now
 * (the call manager's late word, which is of the account this manager serves).
 */
export async function retractMissedRing(
  callId: string,
  infra: Pick<
    ReturnType<typeof getLocalFirstInfra>,
    "db" | "callHistoryRepo"
  > | null = tryGetInfra(),
): Promise<void> {
  if (!infra) return;
  const removed = await infra.db.runInTransaction(tx =>
    infra.callHistoryRepo.deleteUnseenMissed(callId, tx),
  );
  // Whatever the row: a notice posted a moment ago must not stay for a call answered elsewhere.
  await dismissMissedCallNotices(new Set([callId]));
  logger.info("call.missed_taken_back", { removed });
}

/**
 * Keep a ring kept here as missed as the decline it was: another device of this account declined
 * it, and its word came after the row was written. The unseen MISSED row becomes a
 * seen DECLINED one, and a notice posted for it goes. A row already seen stays. `infra` as for
 * `retractMissedRing`.
 */
export async function declineMissedRing(
  callId: string,
  infra: Pick<
    ReturnType<typeof getLocalFirstInfra>,
    "db" | "callHistoryRepo"
  > | null = tryGetInfra(),
): Promise<void> {
  if (!infra) return;
  const changed = await infra.db.runInTransaction(tx =>
    infra.callHistoryRepo.declineUnseenMissed(callId, now(), tx),
  );
  await dismissMissedCallNotices(new Set([callId]));
  logger.info("call.missed_kept_as_declined", { changed });
}

/**
 * Boot reconcile for dangling local ACTIVE rows (12h rule, FAILED outcome). At
 * boot no call can be live on THIS device, but a row can be stuck ACTIVE when
 * the app died while it sat in a Space (its leave never ran and its end never
 * reached here). Rows younger than 12h are left alone: a Space still live is
 * closed by its own `space.ended` when that arrives.
 */
export async function reconcileDanglingActiveCalls(): Promise<void> {
  try {
    const infra = tryGetInfra();
    if (!infra) return;
    const cutoffIso = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString();
    const result = await infra.db.execute(
      `UPDATE call_history
       SET status = 'FAILED',
           ended_at = COALESCE(ended_at, ?),
           duration_seconds = COALESCE(duration_seconds, 0)
       WHERE status = 'ACTIVE' AND started_at < ?`,
      [now(), cutoffIso],
    );
    if (result.rowsAffected > 0) {
      console.log(
        `[CallHistory] Reconciled ${result.rowsAffected} dangling ACTIVE call rows to FAILED`,
      );
      infra.emitter.emit("call_history_changed");
    }
  } catch (err) {
    console.error("[CallHistory] Failed to reconcile dangling ACTIVE rows:", err);
  }
}

/**
 * Boot purge of the missed-call ids a sibling sent (`calls.seen`, local 0339) past their 7 days:
 * an account that receives none for a while keeps none (the applier purges only when one comes).
 */
export async function purgeExpiredCallsSeenElsewhere(): Promise<void> {
  try {
    const infra = tryGetInfra();
    if (!infra) return;
    const purged = await infra.db.runInTransaction(tx => purgeCallsSeenElsewhere(tx, Date.now()));
    if (purged > 0) logger.info("call.seen_elsewhere_purged", { count: purged });
  } catch (err) {
    logger.warn("call.seen_elsewhere_purge_failed", {
      error: err instanceof Error ? err.name : "unknown",
      kind: purgeFailureKind(err),
    });
  }
}

/**
 * What kind of failure stopped the boot purge, coarse and data-free: the log keeps this, never the
 * error's text (the Pixel: only `{"error":"Error"}`, which says nothing of the
 * cause). `missing_table`: the local 0339 table is not in this file (a build that ran before its
 * migration, a hot reload); `locked`: the write lock was held past SQLite's wait; `closed`: the
 * database was closed or not open yet under the purge.
 * MUTATION: the error's message logged — a statement's text (and what it names) in the log.
 */
export function purgeFailureKind(err: unknown): "missing_table" | "locked" | "closed" | "other" {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  if (/no such table/i.test(message)) return "missing_table";
  if (/database is locked|SQLITE_BUSY|database table is locked/i.test(message)) return "locked";
  if (
    /not initialized|access to closed resource|already released|is shutting down|closed/i.test(
      message,
    )
  ) {
    return "closed";
  }
  return "other";
}

/**
 * Count missed *incoming* calls this device hasn't surfaced yet (feeds the
 * Calls tab red-dot badge): the 1:1 calls, and the group calls this account
 * was rung into and missed. Returns 0 if infra isn't up yet.
 */
export async function countUnseenMissedCalls(userId: string): Promise<number> {
  const infra = tryGetInfra();
  if (!infra) return 0;
  const [direct, group] = await Promise.all([
    infra.callHistoryRepo.countUnseenMissed(userId),
    infra.groupCallRepo.countUnseenMissed(userId),
  ]);
  return direct + group;
}

/**
 * Mark all currently-unseen missed incoming calls as seen on THIS device
 * (clears the Calls tab badge). Emits so the badge hook re-reads. No-op emit
 * when nothing changed. When something was marked, the account's other devices
 * are told in the same transaction (`calls.seen`, `missedCallsSeen.ts`), so the
 * calls are seen there too and their notices go.
 */
export async function markMissedCallsSeen(userId: string): Promise<void> {
  // Seen here, so their notices leave the tray (and the Android launcher badge with them).
  await dismissMissedCallNotices();
  const infra = tryGetInfra();
  if (!infra) return;
  // Mark + emit inside ONE transaction so tx.emit fires POST-COMMIT, and the
  // badge hook is never told about a write that has not landed.
  //
  // Post-commit is necessary but NOT sufficient, and this comment used to claim
  // otherwise — that it "guarantees the seen_at write is visible to the badge
  // hook's countUnseenMissed". It does not. countUnseenMissed reads the separate
  // read connection, which SQLite does not promise has caught up with another
  // connection's commit, and on device it repeatedly had not:
  //
  //   callbadge.mark {"before":1, "updated":1, "after":1}   ← committed, still unseen
  //
  // The emit below fires only when a row actually changed — correctly, or the
  // Calls screen's own re-mark on that event would loop forever. So the one
  // notification the badge gets arrives while its reader is still stale, and
  // nothing asks again once the reader catches up: a red dot that only an app
  // restart could clear.
  //
  // The fix is on the reading side, where the wrong assumption lived:
  // countUnseenMissed now uses LocalDb.getFresh, which reads the WRITE handle
  // and therefore does see this commit.
  await infra.db.runInTransaction(async tx => {
    const seenAt = now();
    const flipped = [
      ...(await infra.callHistoryRepo.markMissedSeen(userId, seenAt, tx)),
      ...(await infra.groupCallRepo.markMissedSeen(userId, seenAt, tx)),
    ];
    if (flipped.length === 0) return;
    tx.emit("call_history_changed");
    // Exactly the calls this mark flipped, and only when it flipped one: a focus with nothing
    // unseen, and the re-mark a sibling's `calls.seen` sets off here while the tab is open,
    // send nothing — no ping-pong. Ids only; the history itself never leaves this device.
    // MUTATION: sent on every focus — an own-device deposit and a quiet wake per tab visit.
    await queueMissedCallsSeen(tx, infra.outboxRepo, { selfUserId: userId, callIds: flipped });
  });
}

/**
 * Get call history for a user. Returns rows where they are initiator OR participant,
 * hydrated with the OTHER user's display name + avatar.
 */
export async function getCallHistory(userId: string, limit: number = 50): Promise<unknown[]> {
  try {
    const infra = tryGetInfra();
    if (!infra) return [];

    const rows = await infra.callHistoryRepo.listRecent(limit);
    // Group calls (local): one entry each, an origin
    // party's starting at the 1:1 call it grew from (which writes no row of its
    // own). Over the same database handle as every read here: the history is one
    // read of the account's own tables.
    const groupCalls = new GroupCallRepository(infra.db);
    const meshRows = await groupCalls.listForUser(userId, limit);
    const meshParties = await groupCalls.partiesOf(meshRows.map(r => r.call_id));
    const involving = rows.filter(row => isPartyOfCall(row, userId));

    // Hydrate users (id → displayName/avatar) in one batch. Callee is derived
    // from the `participants` array (the row doesn't carry `callee_user_id`).
    const otherIdFor = (row: (typeof rows)[number]): string | null => {
      if (row.initiator_user_id !== userId) return row.initiator_user_id;
      if (!row.participants) return null;
      try {
        const ids = JSON.parse(row.participants) as string[];
        if (!Array.isArray(ids)) return null;
        const other = ids.find(id => id !== userId);
        return other ?? null;
      } catch {
        return null;
      }
    };

    // A Space is not between two people: its row names the host as initiator and
    // no one else, so "the other user" below would be nobody — an unknown
    // contact. What identifies it is the group it was held in.
    const spaceRows = involving.filter(row => row.call_type === "SPACE");
    const groups = await spaceGroupsOf(
      infra,
      spaceRows.map(row => row.conversation_id),
    );

    const ids = new Set<string>(meshParties.map(p => p.user_id));
    for (const r of meshRows) if (r.added_by) ids.add(r.added_by);
    for (const row of involving) {
      if (row.call_type === "SPACE") continue;
      ids.add(row.initiator_user_id);
      const other = otherIdFor(row);
      if (other) ids.add(other);
    }
    const users =
      ids.size > 0
        ? await infra.db.getAll<{
            user_id: string;
            display_name: string | null;
            username: string | null;
            handle_verified_for: string | null;
            profile_state: string | null;
            profile_picture_url: string | null;
            avatar_encryption_key: string | null;
          }>(
            // The profile's state and the handle's verification too: a caller whose
            // profile has not reached this device is named by that state, never
            // "Unknown".
            `SELECT user_id, display_name, username, handle_verified_for, profile_state,
                    profile_picture_url, avatar_encryption_key
             FROM users WHERE user_id IN (${Array.from(ids)
               .map(() => "?")
               .join(",")})`,
            Array.from(ids),
          )
        : [];
    const userMap = new Map(users.map(u => [u.user_id, u]));

    const personOf = (id: string) => {
      const u = userMap.get(id);
      return {
        name: peerDisplayName(u),
        avatar: u?.profile_picture_url ?? null,
        avatarEncryptionKey: u?.avatar_encryption_key ?? null,
      };
    };
    const meshEntries = meshRows.map(r => meshHistoryEntry(r, meshParties, userId, personOf));
    const oneToOne = involving.map(row => {
      if (row.call_type === "SPACE") {
        return spaceEntryOf(row, row.conversation_id ? groups.get(row.conversation_id) : undefined);
      }
      const iAmInitiator = row.initiator_user_id === userId;
      const otherId = otherIdFor(row);
      const other = otherId ? userMap.get(otherId) : null;
      const otherName = peerDisplayName(other);
      const otherAvatar = other?.profile_picture_url ?? null;

      // Avatar decryption context for the Calls list. CANONICAL COLUMN ONLY:
      // the legacy `preferences.avatar_encryption_key` blob was explicitly
      // DROPPED (the maintainers' notes on legacy behaviours Drop #4/#5) — no pre-column
      // rows exist (zero real users), so a fallback would be a forbidden
      // dual-path.
      const otherAvatarEncryptionKey: string | null = other?.avatar_encryption_key ?? null;
      const otherIsUserAvatar = !!other?.profile_picture_url && !!otherAvatarEncryptionKey;

      const direction = iAmInitiator ? "OUTGOING" : "INCOMING";
      const wasAnswered = row.status === "COMPLETED";
      // Two facts, two fields: a call nobody answered and a
      // call the callee refused are stored apart (status MISSED / DECLINED, and
      // the badge counts only MISSED), and the list says which one happened.
      // The decline used to fold into wasMissed, so the callee read their own
      // refusal as a red "Missed".
      const wasMissed = direction === "INCOMING" && row.status === "MISSED";
      const wasDeclined = direction === "INCOMING" && row.status === "DECLINED";

      return {
        // Legacy callers expect logId in addition to callId. Use call_id for both.
        logId: row.call_id,
        callId: row.call_id,
        conversationId: row.conversation_id,
        callType: row.call_type,
        direction,
        // Legacy schema had isGroupCall + participantCount; derive from participants.
        // (A Space is answered above, before this.)
        isGroupCall: row.participants ? safeJsonLen(row.participants) > 2 : false,
        participantCount: row.participants ? safeJsonLen(row.participants) : 2,
        startedAt: row.started_at,
        duration: row.duration_seconds ?? 0,
        wasAnswered,
        wasMissed,
        wasDeclined,
        endReason: row.status,
        otherUserId: otherId,
        otherName,
        otherAvatar,
        otherAvatarEncryptionKey,
        otherIsUserAvatar,
      };
    });
    return [...oneToOne, ...meshEntries]
      .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
      .slice(0, limit);
  } catch (err) {
    console.error("[CallHistory] Failed to get history:", err);
    return [];
  }
}

type SpaceGroup = { name: string | null; avatar_url: string | null };

/**
 * The group each Space was held in, in one batch. A Space's history row is
 * identified by its group's name and avatar, which the row does not carry — the
 * local conversation does, so a fresh device (sync-backfill) and a live one
 * (`space.started`) show the same entry from the same two local tables.
 */
async function spaceGroupsOf(
  infra: ReturnType<typeof getLocalFirstInfra>,
  conversationIds: (string | null)[],
): Promise<Map<string, SpaceGroup>> {
  const unique = Array.from(new Set(conversationIds.filter((id): id is string => id !== null)));
  if (unique.length === 0) return new Map();
  const rows = await infra.db.getAll<SpaceGroup & { conversation_id: string }>(
    `SELECT conversation_id, name, avatar_url FROM conversations
     WHERE conversation_id IN (${unique.map(() => "?").join(",")})`,
    unique,
  );
  const groups = new Map(rows.map(r => [r.conversation_id, r]));
  for (const id of unique) {
    // Said, not silent: a Space whose group is not stored here (the history of
    // an erased conversation is erased with it) would otherwise draw as an
    // unnamed group with no way to tell it from one that never had a name.
    if (!groups.has(id)) logger.warn("calls.space_group_missing", { conversationId: id });
  }
  return groups;
}

/**
 * A Space's entry in the call history. It carries the group (name, avatar) and
 * NO other user, call-back target or head-count: a Space is not called back,
 * and the row holds only its host, so a count read from it would be 1 on a
 * device that saw it start and a guessed 2 on one that restored it.
 */
function spaceEntryOf(row: CallHistoryRow, group: SpaceGroup | undefined) {
  return {
    logId: row.call_id,
    callId: row.call_id,
    conversationId: row.conversation_id,
    callType: row.call_type,
    // No direction, answered or missed: those are facts about a call between
    // people, and a Space has none of them.
    isGroupCall: true,
    isSpace: true,
    participantCount: null,
    startedAt: row.started_at,
    duration: row.duration_seconds ?? 0,
    endReason: row.status,
    groupName: group?.name ?? null,
    groupAvatar: group?.avatar_url ?? null,
    otherUserId: null,
    otherName: null,
    otherAvatar: null,
    otherAvatarEncryptionKey: null,
    otherIsUserAvatar: false,
  };
}

function safeJsonLen(json: string): number {
  try {
    const arr = JSON.parse(json);
    return Array.isArray(arr) ? arr.length : 0;
  } catch {
    return 0;
  }
}

/**
 * Delete a single call entry from this device's history: any row the user is a
 * party of, whoever started the call. There is no other copy:
 * the history is this device's own.
 */
export async function deleteCallEntry(callIdOrLogId: string, userId: string): Promise<void> {
  const infra = tryGetInfra();
  if (!infra) return;
  // A mesh call's entry is its group call: deleted by its own id.
  const { hideGroupCall } = await import("@/core/use-cases/groupCalls");
  const meshHidden = await hideGroupCall(
    { userId, callId: callIdOrLogId },
    { db: infra.db, groupCallRepo: new GroupCallRepository(infra.db) },
  );
  if (meshHidden) return;
  await hideCall(
    { userId, callId: callIdOrLogId },
    { db: infra.db, callHistoryRepo: infra.callHistoryRepo },
  );
}

/**
 * Delete all call history visible to this user, from this device. There is no
 * other copy: the history is this device's own.
 */
export async function deleteAllCallHistory(userId: string): Promise<void> {
  try {
    const infra = tryGetInfra();
    if (!infra) return;
    const { deleteAllCallHistory: deleteAllUseCase } = await import("@/core/use-cases/calls");
    await deleteAllUseCase({ userId }, { db: infra.db, callHistoryRepo: infra.callHistoryRepo });
    await infra.db.runInTransaction(tx =>
      new GroupCallRepository(infra.db).deleteAllLocal(userId, tx),
    );
  } catch (err) {
    logger.error(
      "call.history_delete_all_failed",
      err instanceof Error ? err : new Error(String(err)),
    );
  }
}
