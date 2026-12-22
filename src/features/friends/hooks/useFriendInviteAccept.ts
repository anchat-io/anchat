/**
 * A scanned friend QR becomes a DM request.
 *
 * The confirm screen hands a parsed code (`parseFriendQr`); pressing its button
 * runs `requestByFriendQr`: ONE local transaction writes the relation
 * (`requested_out`, the QR's door held as the way in), the local chat and the
 * `dm.request` row carrying the code's secret. Nothing waits for the network:
 * the request is sent through the QR's door when the device can, as kind
 * `0x05` with a reply door.
 *
 * The screen waits ("Adding your friend") and follows the relation, never a
 * server answer: on each records change (`contacts_changed`) it reads the
 * relation with the code's owner. The phone that showed the code accepts at
 * once, and its accept turns the relation `active` here — the result. A relation
 * that ended instead is the other answer, by name: the request could not be
 * delivered (its row refused for good) or the person said no. The scan is no
 * request anyone sent: it is listed in no requests list
 * (`ContactBody.scanned_qr`), and if the screen is left the friendship still
 * completes in the background.
 *
 * The spinner is bounded by the request's own row (`dm_request_settled`): once
 * the request is in their mailbox ("delivered") or parked until the next start
 * ("held"), or held on this phone by the account's suspension ("suspended",
 * A request reaches someone new, sent at the lift), this phone's part
 * is done for now and the screen says so, by name, and keeps following the
 * relation. A new code scanned while an earlier request waits
 * unanswered starts over through it (`requestDm` supersedes the earlier one);
 * the same code scanned again follows the request already on its way. A code
 * of a friend already made is the result itself ("You're already friends"), when this phone
 * holds its chat; a friendship the account holds whose chat this phone does not hold is said as
 * that (`not-held`), never as friends, with "Start over" offered: it ends the
 * friendship on every device of the account and asks again (`startOver`).
 * It never spins with nothing left to wait for (a request
 * the other phone dropped left the scanner on "Adding your friend" for good).
 *
 * The in-person verification is told in the result: "verified" when the
 * code's door proved the identity the code shows and it was recorded,
 * "unverified" when it could not be compared or recorded. The scanner's own
 * fingerprint goes in the sealed request only after a match, so the phone that
 * showed the code can verify this one in turn.
 *
 * A code whose door answered closed (used, withdrawn or out of time) is said at once and
 * nothing is queued, unless it is a friend's already made (the result itself) or the request
 * this phone already sent through it (followed as it goes).
 *
 * A request refused on this phone (`requestDm`'s DomainError: the code is this
 * account's own, a contact's already, someone this account blocked) is told by
 * its name; a failed local write is "not queued".
 */

import { useCallback, useEffect, useRef, useState } from "react";

import { DomainError } from "@/core/use-cases/messages";
import { DM_ACTIVE_NOT_HELD, DM_ALREADY_CONTACT } from "@/core/use-cases/dm/requestDm";
import { DM_REQUEST_OP, readRelationHere } from "@/core/use-cases/dm/dmRelation";
import { requestByFriendQr, type FriendQr } from "@/core/use-cases/friends/friendQr";
import {
  doorsNotReady,
  friendQrDeclined,
  friendQrFingerprintMismatch,
  friendQrNoLongerWorks,
  friendQrNotDelivered,
  friendQrRequestNotQueued,
  friendQrRequestRefusal,
  type FriendlyError,
} from "@/shared/errorMessages";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { logger } from "@/infrastructure/logger";
import { DOOR_READY_WAIT_MS } from "@/config/deliveryTiming";

/** Whether this phone vouches for the friend's identity. */
export type FriendCodeVerification = "verified" | "unverified";

export type FriendInviteAcceptState =
  | { phase: "idle" }
  | { phase: "sending" }
  /** Queued, not yet out of this phone: the screen spins. */
  | {
      phase: "waiting";
      friendUserId: string;
      conversationId: string;
      verification: FriendCodeVerification;
    }
  /**
   * This phone's part is done and the accept has not come yet: the request is in
   * their mailbox, or parked until the next start.
   */
  | {
      phase: "pending";
      why: FriendRequestPending;
      friendUserId: string;
      conversationId: string;
      verification: FriendCodeVerification;
    }
  /** The relation is active: friends. No `verification` for a code of a friend already made. */
  | {
      phase: "done";
      friendUserId: string;
      conversationId: string;
      verification?: FriendCodeVerification;
      /** The code was a friend's already made: this scan wrote nothing, and says so. */
      alreadyFriends?: true;
    }
  /**
   * The account holds the friendship (`active` record) but this phone holds no chat of it: never drawn as "You are now friends", which it is not, on this phone.
   */
  | {
      phase: "not-held";
      friendUserId: string;
      /** The code to start over with (`accept(qr, { startOver: true })`), or null: none held. */
      qr: FriendQr | null;
    }
  /** Said no, by name: on this phone (`requestDm`) or by the person (declined). */
  | { phase: "refused"; error: FriendlyError }
  /** The request could not be written on this phone. */
  | { phase: "not-queued"; error: FriendlyError };

/**
 * Why a scan waits with nothing this phone can do now: on the other phone, out
 * of attempts until the next start, or held by the account's suspension.
 */
export type FriendRequestPending = "delivered" | "held" | "suspended";

/**
 * What the request's outbox row says, for a relation still `requested_out`.
 * `heldBySuspension`: the row is one the account's suspension holds now
 * (`OutboxRepository.isHeldBySuspension`).
 */
export function pendingOf(
  row: { status: string; terminal: number } | null,
  heldBySuspension: boolean,
): FriendRequestPending | null {
  if (!row) return null;
  if (row.status === "SYNCED") return "delivered";
  if (row.status === "PENDING" && heldBySuspension) return "suspended";
  // Parked (out of attempts): sent again at the next start. A refusal for good
  // closes the relation in the same commit, so it is never read here.
  if (row.status === "FAILED" && row.terminal === 0) return "held";
  return null;
}

export function useFriendInviteAccept(): {
  state: FriendInviteAcceptState;
  /** `startOver`: the person confirmed ending a friendship this phone cannot show. */
  accept: (qr: FriendQr, opts?: { startOver?: boolean }) => Promise<void>;
} {
  const infra = useInfra();
  const [state, setState] = useState<FriendInviteAcceptState>({ phase: "idle" });
  // The relation followed after the request was queued; its request row is the
  // conversation's `dm.request` (this scan's, or the one already on its way).
  const [followed, setFollowed] = useState<{
    peer: string;
    conversationId: string;
    verification: FriendCodeVerification;
  } | null>(null);
  const busy = useRef(false);
  // The code last scanned: what "Start over" asks with.
  const lastQr = useRef<FriendQr | null>(null);

  useEffect(() => {
    if (!infra || !followed) return;
    let gone = false;
    // Reads overlap (an emit while one is in flight): only the newest read's answer is
    // drawn. Seen on a device: a read started on `dm_request_settled` saw the request
    // still out, the accept landed and a later read drew the result, then the older
    // read finished and drew "pending" over it — the scanner never left the waiting text.
    let latest = 0;
    const read = async () => {
      const mine = ++latest;
      const rel = await readRelationHere(infra.relations.relation, followed.peer);
      if (gone || mine !== latest || !rel) return;
      if (rel.state === "active" && !rel.conversationHeld) {
        logger.warn("friend_qr.relation_active_not_held", { followed: true });
        setState({ phase: "not-held", friendUserId: followed.peer, qr: lastQr.current });
        return;
      }
      if (rel.state === "active") {
        setState({
          phase: "done",
          friendUserId: followed.peer,
          conversationId: rel.conversationId,
          verification: followed.verification,
        });
        return;
      }
      const row = await infra.outboxRepo.findLatestOfOpIn(DM_REQUEST_OP, followed.conversationId);
      if (gone || mine !== latest) return;
      if (rel.state !== "requested_out" || rel.conversationId !== followed.conversationId) {
        // The request ended without a friendship: closed, or the co-membership a
        // co-member's record goes back to (`closedRecord`). Said by what ended it.
        // MUTATION: only `closed` read as an end — a co-member's refused request spins for good.
        const undelivered = row?.status === "FAILED" && row.terminal === 1;
        setState({
          phase: "refused",
          error: undelivered ? friendQrNotDelivered : friendQrDeclined,
        });
        return;
      }
      if (!row) {
        // The request's row is gone while its relation waits: nothing can say
        // whether it left this phone, so the screen goes on waiting, by name.
        logger.warn("friend_qr.request_row_missing", {});
        return;
      }
      const held =
        row.status === "PENDING" && (await infra.outboxRepo.isHeldBySuspension(row.outbox_id));
      if (gone || mine !== latest) return;
      const why = pendingOf(row, held);
      if (why) {
        setState({
          phase: "pending",
          why,
          friendUserId: followed.peer,
          conversationId: followed.conversationId,
          verification: followed.verification,
        });
      } else {
        // The lift freed a held request: it is on its way again, and the screen waits.
        setState(prev =>
          prev.phase === "pending" && prev.why === "suspended"
            ? {
                phase: "waiting",
                friendUserId: followed.peer,
                conversationId: followed.conversationId,
                verification: followed.verification,
              }
            : prev,
        );
      }
    };
    const look = () => {
      read().catch((err: unknown) => logger.error("friend_qr.relation_read_failed", err));
    };
    const offContacts = infra.emitter.on("contacts_changed", look);
    // The request's row settled (sent, parked, refused): read it with the relation.
    const offSettled = infra.emitter.on("dm_request_settled", look);
    // The suspension laid or lifted: the request held, or freed.
    const offSuspension = infra.emitter.on("account_suspension_changed", look);
    // The accept, or the row's settling, may have landed before these subscriptions.
    look();
    return () => {
      gone = true;
      offContacts();
      offSettled();
      offSuspension();
    };
  }, [infra, followed]);

  const accept = useCallback(
    async (qr: FriendQr, opts: { startOver?: boolean } = {}) => {
      if (!infra || busy.current) return;
      busy.current = true;
      setState({ phase: "sending" });
      try {
        // Nothing is read or sent until this phone's account is ready to answer: its relations
        // built, then its first doors landed when they are on their way. Waited for only while
        // they are coming, under one deadline for both; with no connection, or nothing coming,
        // the person is told at once, and nothing left.
        // MUTATION: the code checked first — its door is read before the account can answer.
        // MUTATION: the relations waited for offline — a scan with no connection spins 15 s.
        const until = Date.now() + DOOR_READY_WAIT_MS;
        if (!(await infra.whenRelationsComing(until))) {
          logger.info("friend_qr.scan_result", { outcome: "not-ready" });
          setState({ phase: "refused", error: doorsNotReady });
          return;
        }
        await infra.relations.doors.doorReady(until);
        // The in-person verification: the identity the code's door
        // proves, against the fingerprint the code shows. A mismatch sends
        // nothing; a check that could not run lets the request go, unverified.
        const check = await infra.relations.friendQr.check(qr);
        logger.info("friend_qr.check_outcome", {
          kind: check.kind,
          ...(check.kind === "unavailable" ? { reason: check.reason } : {}),
        });
        if (check.kind === "fingerprint-mismatch") {
          setState({ phase: "refused", error: friendQrFingerprintMismatch });
          return;
        }
        if (check.kind === "closed") {
          const rel = await readRelationHere(infra.relations.relation, qr.userId).catch(
            (readErr: unknown) => {
              logger.error("friend_qr.relation_read_failed", readErr);
              return null;
            },
          );
          if (rel?.state === "active" && rel.conversationHeld) {
            // A friend's code, used already: the friendship is the result, and the scan is the
            // way back to a friend gone silent, as for any friend's code.
            void infra.relations.reconnect(qr.userId).then(
              outcome => logger.info("friend_qr.reconnect", { outcome }),
              (e: unknown) => logger.error("friend_qr.reconnect_failed", e),
            );
            logger.info("friend_qr.scan_result", { outcome: "already-friends" });
            setState({
              phase: "done",
              friendUserId: qr.userId,
              conversationId: rel.conversationId,
              alreadyFriends: true,
            });
            return;
          }
          // The request this phone sent through the code is on its way (its use closed the
          // door): the request below follows it. Anything else is a dead code: nothing is sent.
          // MUTATION: queued anyway — a request through a closed door, refused minutes later.
          if (rel?.state !== "requested_out") {
            logger.info("friend_qr.scan_result", { outcome: "code-closed" });
            setState({ phase: "refused", error: friendQrNoLongerWorks });
            return;
          }
        }
        // Sent only after a match: a scan that could not compare vouches for no
        // one, and the phone that showed the code verifies nothing from it.
        const ownFingerprint =
          check.kind === "matched" ? await infra.relations.friendQr.ownFingerprint() : null;
        if (check.kind === "matched" && ownFingerprint === null) {
          logger.warn("friend_qr.own_fingerprint_unavailable", {});
        }
        lastQr.current = qr;
        const res = await requestByFriendQr(qr, infra.relations.relation, ownFingerprint, {
          startOver: opts.startOver === true,
        });
        let verification: FriendCodeVerification = "unverified";
        if (check.kind === "matched") {
          // The request is written whatever this does: a verification that
          // could not be recorded is said, and the contact stays unverified.
          const recorded = await infra.relations.friendQr
            .markVerified(qr.userId)
            .catch((err: unknown) => {
              logger.error("friend_qr.verify_failed", err);
              return false;
            });
          if (recorded) verification = "verified";
        }
        logger.info("friend_qr.scan_result", { verification, outcome: res.outcome });
        if (res.outcome === "accepted") {
          // They had asked us: the scan accepted their request.
          setState({
            phase: "done",
            friendUserId: qr.userId,
            conversationId: res.conversationId,
            verification,
          });
          return;
        }
        setState({
          phase: "waiting",
          friendUserId: qr.userId,
          conversationId: res.conversationId,
          verification,
        });
        setFollowed({ peer: qr.userId, conversationId: res.conversationId, verification });
      } catch (err) {
        if (err instanceof DomainError && err.code === DM_ACTIVE_NOT_HELD) {
          // The account holds the friendship and this phone holds no chat of it: the
          // person decides whether to start over, which ends it on every device of the account.
          // MUTATION: drawn as friends or as a refusal — the friend can never be added again.
          logger.info("friend_qr.scan_result", { outcome: "active-not-held" });
          setState({ phase: "not-held", friendUserId: qr.userId, qr });
          return;
        }
        if (err instanceof DomainError && err.code === DM_ALREADY_CONTACT) {
          // Friends already: the scan is also the way back when this phone holds no open door
          // of theirs (`reachNow`: the record's intro door or the name it verified; the QR's own
          // door is minted for a request, never used for this). With a door open, nothing.
          // MUTATION: not asked — a friend gone silent stays silent after an in-person scan.
          void infra.relations.reconnect(qr.userId).then(
            outcome => logger.info("friend_qr.reconnect", { outcome }),
            (e: unknown) => logger.error("friend_qr.reconnect_failed", e),
          );
          // Friends already: the scan's result is the friendship itself.
          // A relation that cannot be read is said, and the refusal's own words
          // ("You're already friends.") stand in for the result.
          const rel = await readRelationHere(infra.relations.relation, qr.userId).catch(
            (readErr: unknown) => {
              logger.error("friend_qr.relation_read_failed", readErr);
              return null;
            },
          );
          if (rel?.state === "active" && rel.conversationHeld) {
            logger.info("friend_qr.scan_result", { outcome: "already-friends" });
            // No verification line: this scan wrote nothing, and what this phone
            // holds about the friend is their profile's to show.
            setState({
              phase: "done",
              friendUserId: qr.userId,
              conversationId: rel.conversationId,
              alreadyFriends: true,
            });
            return;
          }
        }
        if (err instanceof DomainError) {
          logger.info("friend_qr.request_refused", { code: err.code });
          setState({ phase: "refused", error: friendQrRequestRefusal(err.code) });
          return;
        }
        logger.error("friend_qr.request_failed", err);
        setState({ phase: "not-queued", error: friendQrRequestNotQueued });
      } finally {
        busy.current = false;
      }
    },
    [infra],
  );

  return { state, accept };
}
