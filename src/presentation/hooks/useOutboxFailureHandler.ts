/**
 * useOutboxFailureHandler — app-level compensation for outbox ops that the
 * server permanently rejected.
 *
 * The OutboxFlusher emits `outbox_op_failed` when it marks a non-retryable
 * business rejection FAILED. This handler decides, per op, how to compensate
 * the optimistic local state that will now never sync — keeping the local DB a
 * faithful projection of what the server accepted (no divergence).
 *
 * Each op it compensates has its own branch here — the flusher stays generic. A
 * DM has no server create (its writes are deposits), so no
 * DM is taken back here.
 */

import { useEffect } from "react";
import { showAlert } from "@/shared/alert";

import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { rollbackFailedGroupConversation } from "@/core/use-cases/conversations/rollbackFailedGroupConversation";
import { rollbackRefusedRoomCreate } from "@/core/use-cases/groups/rollbackRefusedRoomCreate";
import { countUnsentMessages } from "@/core/use-cases/conversations/countUnsentMessages";
import {
  JOIN_REQUEST_CREATE_OP,
  isDefinitiveJoinRejection,
  rollbackRejectedJoinRequest,
} from "@/core/use-cases/groups/rollbackRejectedJoinRequest";
import { reconcileConversationParticipants } from "@/infrastructure/sync/reconcileConversations";
import { refusesServerOpForDeviceOnly } from "@/infrastructure/sync/deviceOnlyConversation";
import {
  CHAIN_POSITION_TAKEN,
  LINK_ADDS_CURRENT_MEMBER,
  SIGNED_ADMISSION_OPS,
} from "@/core/use-cases/groupState/admissionSigning";
import { OWNER_MUST_TRANSFER_OR_DELETE } from "@/core/use-cases/groupState/departureSigning";
import { NOT_AN_ADMIN, ONLY_OWNER_REMOVES_ADMIN, OWNER_NOT_REMOVABLE } from "@/domain/group/owner";
import { joinRequirement, subscriptionService } from "@/features/subscription";
import { copyFor } from "@/features/subscription/components/upgradeCopy";
import {
  FREE_GROUP_MEMBER_LIMIT,
  PUBLIC_GROUP_MAX_MEMBERS,
} from "@/features/subscription/constants";

import {
  attachmentNotRegistered,
  avatarUploadRefusal,
  denyRefused,
  formatUserError,
  recoveryCancelRefused,
  groupAddInviteeBlocked,
  groupAtMaxMembers,
  groupFull,
  groupFullToJoin,
  groupSlugTaken,
  groupUpdateNotAllowed,
  groupAddInviteeBanned,
  groupBanRefused,
  groupUpdateRefused,
  memberRoleChangeRefused,
  pairCodeNotAvailable,
  profilePublishRefusal,
  usernameChangeRefused,
  humanizeError,
  privacyExceptionDecidedElsewhere,
  privateGroupChangeRefused,
  privateGroupCreateRefused,
  privateGroupLeaveRefused,
  PRIVATE_GROUP_TOLD_CHANGES,
  roomDeleteRefused,
  unsentMessagesNote,
} from "@/shared/errorMessages";
import { GROUP_LOG_APPEND_OP } from "@/infrastructure/grouplog/GroupLogWriter";
import {
  USER_BANNED_FROM_GROUP,
  USER_BLOCKED,
  rollbackRefusedAdmission,
} from "@/core/use-cases/groups/rollbackRefusedAdmission";
import { isGroupFirstAdmission } from "@/core/use-cases/groups/firstAdmission";
import { tellCreateInvitationsNotSent } from "@/features/chats/services/createInvitationsNotice";
import { authStore } from "@/state/stores/authStore";
import {
  DEVICE_DENY_OP,
  RECOVERY_CANCEL_OP,
} from "@/core/use-cases/deviceAdmission/answerProgress";
import {
  DEVICE_APPROVE_OP,
  refusedApproveRestoresTo,
  restoreRefusedApprove,
  restoreRefusedDeny,
} from "@/core/use-cases/deviceAdmission/answerJoinRequest";
import { isLostRosterRace } from "@/core/use-cases/deviceIdentity/rebuildLostRosterChange";
import { accountRecoveryTopic } from "@/infrastructure/sync/applyHandlers/deviceAdmission";
import { logger } from "@/infrastructure/logger";
import { useInfraTick } from "./useInfraReactivity";
import { tellClockAheadOnce } from "@/features/settings/services/clockAheadNotice";
import { restoreRefusedRoomDelete } from "@/core/use-cases/groups/restoreRefusedRoomDelete";
import {
  GRANT_DECIDED_ELSEWHERE,
  rollbackRefusedPrivacyException,
} from "@/core/use-cases/conversations/rollbackRefusedPrivacyException";
import { endExceptionsOfLeftMember } from "@/data/repositories/ConversationPrivacyExceptionRepository";
import { isBlockOp } from "@/core/use-cases/blocks";
import { JOIN_REQUEST_NOT_ACCEPTED_MESSAGE } from "@/shared/groupBanCopy";
import { GROUP_BAN_OP, isGroupBanOp } from "@/data/repositories/GroupBanRepository";
import { JOIN_REQUEST_NOT_ACCEPTED } from "@/core/use-cases/blocks/blockOps";
import { rollbackRefusedGroupAccept } from "@/core/use-cases/conversations/rollbackRefusedGroupAccept";
import { handleRefusedBlock, onGroupBlockKeptMembership } from "./handleRefusedBlock";
import { tellRosterRefusalOnce } from "@/features/settings/services/rosterRefusalNotice";
import { STALE_WRITE } from "@/infrastructure/sync/outboxVersion";
import {
  PROFILE_PUBLISH_OP,
  USERNAME_SET_OP,
  readProfilePublishPayload,
} from "@/core/use-cases/profile/publishProfile";
import { AVATAR_UPLOAD_OP } from "@/core/use-cases/profile/queuedAvatarUpload";
import { restoreRefusedUsername } from "@/core/use-cases/profile/restoreRefusedUsername";
import { restoreRefusedProfile } from "@/core/use-cases/profile/restoreRefusedProfile";
import { restoreOwnProfileFields, restoreOwnUsername } from "@/infrastructure/profile/profileRows";
import {
  PAIR_CODE_ROTATE_OP,
  PAIR_CODE_TAKEN_REASON,
  replaceTakenPairCode,
} from "@/core/use-cases/settings/replaceTakenPairCode";

/** The ops that change this account's own roster. */
const ROSTER_REFUSAL_OPS = new Set(["roster.publish", "device.approve", "device.revoke"]);

/**
 * The final refusals of a stored file's registration (upload-meta) or claim
 * (attachment.claim): its reservation — none, past its expiry, or for
 * another size — or the stored object itself, as the server measured it: not held by the namespace, or not the size reserved.
 */
const RESERVATION_REFUSALS = new Set([
  "reservation_missing",
  "reservation_expired",
  "size_differs_from_reservation",
  "file_not_stored",
  "stored_size_differs",
]);

/** The ops that register or claim a stored file. */
const FILE_REGISTRATION_OPS = new Set(["attachment.upload-meta", "attachment.claim"]);

interface OutboxOpFailed {
  op: string;
  code: string;
  message: string;
  /** The server's machine-readable refusal (`details.reason`), when it sent one. */
  reason?: string | null;
  /**
   * The row ran out of attempts without an answer: PARKED,
   * sent again at the next boot. The server did not refuse it, so nothing it
   * wrote locally is undone — it may well hold the write.
   */
  exhausted?: boolean;
  conversationId: string | null;
  outboxId: string;
  /**
   * The group log's change kind (`grp.log-append`): the write loop says it, as its
   * overlay is gone with the refusal (`GroupLogWriter.onFailed`). Absent for every other op.
   */
  intent?: string | null;
}

/**
 * conversation.create-group was REFUSED for good (an exhausted
 * create never gets here). A Free user hit a
 * server tier gate (public group / 2nd private group — see
 * serverless/conversation-create-group/function.go), so the group was NEVER
 * created server-side. The client optimistically inserted a local phantom group
 * (OWNER + PENDING invites of its first admission) that can neither sync nor be
 * cancelled ("not a participant" on every op). Roll the phantom group back so
 * the chat list projects only what the server accepts, and tell the user WHY
 * with the matching upgrade copy. An invitee who can't be added no longer
 * refuses a creation: that refuses the group's first admission, and
 * the group stays (handleFailedParticipantOp).
 */
async function handleFailedGroupConversation(payload: OutboxOpFailed): Promise<void> {
  if (!payload.conversationId) return;
  const infra = getLocalFirstInfra();

  // Counted before the rollback deletes them, and told after: the
  // messages typed into the group while it waited for its answer go with it,
  // and the user is not left to find them gone.
  let unsent = 0;
  try {
    const messages = await countUnsentMessages(payload.conversationId, infra.db);
    const rolledBack = await rollbackFailedGroupConversation(payload.conversationId, {
      db: infra.db,
      outbox: infra.outboxRepo,
      groupLog: infra.groupLogStore,
    });
    if (rolledBack) unsent = messages;
  } catch (err) {
    logger.error("outbox_failure.group_rollback_error", err, {
      conversationId: payload.conversationId,
    });
  }
  const dropped = unsentMessagesNote(unsent);

  if (payload.op === GROUP_LOG_APPEND_OP) {
    // A private group's create, refused by its log: named by the write loop's code.
    logger.warn("outbox_failure.private_group_create_refused", {
      conversationId: payload.conversationId,
      code: payload.code,
    });
    showAlert("Couldn't create group", formatUserError(privateGroupCreateRefused) + dropped);
  } else if (payload.reason === "group_limit") {
    // The public groups this account owns are at its plan's limit (the server holds it in the
    // creation's commit). Not an upgrade prompt for VIP: there is no plan above it.
    const myTier = subscriptionService.peekTier(authStore.getState().userId ?? "") ?? "FREE";
    const body =
      myTier === "VIP"
        ? "VIP includes up to 50 public groups. Delete one or hand one over to create another."
        : "Premium includes up to 10 public groups. Delete one or hand one over, or upgrade to VIP for up to 50.";
    showAlert("Group limit reached", body + dropped);
  } else if (payload.reason === "group_create_budget") {
    // More creations in the last hour or day than an account makes: refused for good,
    // taken back above, made again later.
    showAlert(
      "Too many new groups",
      "You've created many groups in a short time. Try again later." + dropped,
    );
  } else if (payload.code === "TIER_GATE") {
    const myTier = subscriptionService.peekTier(authStore.getState().userId ?? "") ?? "FREE";
    // Map the server's reason to the matching upgrade copy.
    const msg = payload.message || "";
    const copy = /public group/i.test(msg)
      ? copyFor("public-group", myTier)
      : /member/i.test(msg)
        ? copyFor("member-cap", myTier)
        : {
            title: "Upgrade to create this group",
            body: msg || "This group exceeds your current plan. Upgrade to Premium or VIP.",
          };
    showAlert(copy.title, copy.body + dropped);
  } else {
    showAlert("Couldn't create group", (payload.message || "Please try again.") + dropped);
  }
}

/**
 * Ops that optimistically mutate a conversation's PARTICIPANT rows before the
 * server acks. A permanent failure of any of these strands
 * divergent local participant state — a target marked "left" the server still
 * has active, a role changed the server rejected, a member added the server
 * never created, an acceptance the server refused. The generic compensation is
 * identical for all: pull the server's authoritative participant snapshot for
 * that conversation and converge local to it (server truth wins — the op is
 * dead). One primitive, no per-op bespoke rollback.
 */
const PARTICIPANT_SCOPED_OPS = new Set<string>([
  "participant.remove",
  "participant.promote",
  "participant.demote",
  "participant.add",
  "join-request.approve",
  // An admin's rejection is written locally (DECLINED) before the server sees
  // it. If the op dies, only a reconcile brings the still-PENDING request back
  // into their inbox: a replay of the older request no longer revives a
  // DECLINED row, since DECLINED follows server_seq alone.
  "join-request.reject",
  "message-request.accept",
  "conversation.transfer-owner",
]);

// Ops where the caller writes into a conversation AS A MEMBER, so a server
// "not a participant" rejection is an authoritative statement that the CALLER no
// longer belongs there. Deliberately excludes participant.* (admin actions on
// OTHERS, where "not a participant" is ambiguous about who) and conversation
// metadata ops (may be owner-gated for reasons other than membership).
const MEMBERSHIP_WRITE_OPS = new Set<string>([
  "message.create",
  "message.delete",
  "message.delete-bulk",
  "message.edit",
  "message.pin",
  "message.unpin",
  "reaction.add",
  "reaction.remove",
  "receipt.cursor.update",
  "attachment.upload-meta",
]);

/**
 * Event-driven membership reconciliation (the "deleted group still shows" fix).
 *
 * A conversation the local DB still lists ACTIVE, but that the server has
 * deleted or removed the user from, lingers forever: the delete/removal event
 * was lost or ignored, and incremental sync never revisits it. The user keeps
 * seeing — and trying to act in — a group that is gone for them.
 *
 * The server already states the truth on every write into it: AUTH_FORBIDDEN
 * "not a participant of this conversation". Converge on that authoritative
 * rejection by marking THIS user left locally, which drops the conversation from
 * every membership-filtered read (chat list, badge, unread).
 *
 * Why this is safe and is NOT the earlier wrongful eviction:
 *  - It fires ONLY on an explicit server AUTH_FORBIDDEN during a user-initiated
 *    write — never on a missing / empty / failed response. That bug evicted on
 *    uncertainty (an incomplete membership snapshot); this evicts only on the
 *    server positively saying "you are not here".
 *  - message.create and the other writes here run on the Raft leader, so the
 *    participant check is authoritative, not a stale follower read.
 *  - It is reversible: left_at only, no tombstone. A genuine re-add later clears
 *    left_at via participants.added (upsertFromSync) and the conversation
 *    returns — the same re-invite-safe axis leaveOrDeleteGroup uses.
 *
 * This is the event-driven half of membership reconciliation. The proactive
 * half (cleaning a stale row at connect, before the user touches it) is a
 * separate, larger piece — designed so it repeats neither this nor that eviction.
 */
async function handleNotAParticipant(payload: OutboxOpFailed): Promise<void> {
  if (!payload.conversationId) return;
  const userId = authStore.getState().userId;
  if (!userId) return;
  const infra = getLocalFirstInfra();
  // A device-only conversation has no server membership to be refused: the owner of a private
  // group lost it this way. Nothing is touched.
  if (await refusesServerOpForDeviceOnly(() => infra.db, payload.op, payload.conversationId))
    return;
  try {
    const leftAt = new Date().toISOString();
    await infra.db.runInTransaction(async tx => {
      await infra.participantRepo.markLeftLocal(payload.conversationId!, userId, leftAt, tx);
      // The server said this user is not a member, so their exceptions end too.
      await endExceptionsOfLeftMember(tx, payload.conversationId!, userId);
    });
    logger.info("outbox_failure.left_stale_conversation", {
      op: payload.op,
      conversationId: payload.conversationId,
    });
  } catch (err) {
    logger.error("outbox_failure.leave_stale_error", err, {
      op: payload.op,
      conversationId: payload.conversationId,
    });
  }
}

/**
 * A public group at its ceiling: the server's refusal of a
 * seat (`oh.ReasonGroupMaxMembers`, CONFLICT), apart from the plan's `group_full`
 * (TIER_GATE): no upgrade lifts it, so none is offered.
 */
export const GROUP_MAX_MEMBERS_REASON = "group_max_members";

/**
 * message-request.accept refused because the group is full: on its owner's plan
 * (TIER_GATE: an invitation takes no seat, the accept does), or at
 * a public group's ceiling (`group_max_members`). The accept's own local writes are
 * undone as for a block — the participants reconcile cannot, the server answers a
 * pending member "not a participant" — and the user is told which, and that the
 * invitation still stands.
 */
async function handleFullGroupAccept(payload: OutboxOpFailed): Promise<void> {
  if (!payload.conversationId) return;
  const infra = getLocalFirstInfra();
  try {
    const row = await infra.outboxRepo.findById(payload.outboxId);
    const parsed = row?.payload ? (JSON.parse(row.payload) as { user_id?: unknown }) : {};
    if (typeof parsed.user_id !== "string") return;
    await rollbackRefusedGroupAccept(payload.conversationId, parsed.user_id, { db: infra.db });
  } catch (err) {
    logger.error("outbox_failure.full_group_accept_rollback_error", err, {
      conversationId: payload.conversationId,
    });
  }
  showAlert(
    "Group is full",
    formatUserError(
      payload.reason === GROUP_MAX_MEMBERS_REASON
        ? groupAtMaxMembers(PUBLIC_GROUP_MAX_MEMBERS, "public", true)
        : groupFullToJoin(FREE_GROUP_MEMBER_LIMIT),
    ),
  );
}

export async function handleFailedParticipantOp(payload: OutboxOpFailed): Promise<void> {
  if (!payload.conversationId) return;
  const infra = getLocalFirstInfra();
  // The reconcile below converges to the SERVER's participants, which a device-only
  // conversation has none of: it would take every member out.
  if (await refusesServerOpForDeviceOnly(() => infra.db, payload.op, payload.conversationId))
    return;
  if (
    payload.op === "participant.add" &&
    (payload.code === "PARENT_FAILED" || payload.code === "PARENT_MISSING")
  ) {
    // A new group's first admission whose creation was refused or is gone
    // (only that admission has a parent). The creation's own
    // compensation takes the group and every row of it
    // (rollbackFailedGroupConversation); there is no group left to reconcile.
    logger.info("outbox_failure.first_admission_closed_with_its_group", {
      code: payload.code,
      conversationId: payload.conversationId,
      outboxId: payload.outboxId,
    });
    return;
  }
  // An admission this device could not record on the group's chain was not sent
  // at all (admissionSigning): admitting someone the chain does not name is the
  // member every other device refuses. The admin is told it did not happen.
  if (
    payload.op === "participant.add" &&
    (payload.code === USER_BLOCKED || payload.code === USER_BANNED_FROM_GROUP)
  ) {
    // The server refused the admission because an invitee can't be added: none of them was added. The members this device wrote as
    // invited are taken back, then the reconcile below restores whatever the
    // server holds for a row that was not ours to delete.
    //
    // A new group's FIRST admission leaves the group standing, and
    // its creator is told that the people they chose with it were not invited
    // and where to add people — not that "nobody was added" to a group they
    // think they filled.
    let firstAdmission = false;
    try {
      firstAdmission = await isGroupFirstAdmission(payload.outboxId, infra.outboxRepo);
      await rollbackRefusedAdmission(payload.outboxId, {
        db: infra.db,
        outbox: infra.outboxRepo,
      });
    } catch (err) {
      logger.error("outbox_failure.admission_rollback_error", err, {
        conversationId: payload.conversationId,
      });
    }
    if (firstAdmission) tellCreateInvitationsNotSent(payload.conversationId);
    else if (payload.code === USER_BANNED_FROM_GROUP) {
      // A ban is the group's fact and is told to the admin, who lifts it first. A block is its blocker's to keep, and says nothing of who.
      showAlert("Couldn't add to the group", formatUserError(groupAddInviteeBanned));
    } else showAlert("Couldn't add to the group", formatUserError(groupAddInviteeBlocked));
  } else if (
    (payload.op === "participant.add" || payload.op === "join-request.approve") &&
    payload.reason === GROUP_MAX_MEMBERS_REASON
  ) {
    // The group holds as many as a public group may; no
    // plan lifts it. The members written locally are taken back by the
    // reconcile below, as for the plan's cap.
    showAlert(
      "Group is full",
      formatUserError(groupAtMaxMembers(PUBLIC_GROUP_MAX_MEMBERS, "public")),
    );
  } else if (
    (payload.op === "participant.add" || payload.op === "join-request.approve") &&
    payload.code === "TIER_GATE"
  ) {
    // The group is full on its OWNER's plan (the member cap, the one TIER_GATE
    // either function answers: an approval takes
    // a seat too). The screen said "added" when the write was queued, so this
    // says it was not. The members written locally are taken back by the
    // reconcile below.
    showAlert("Group is full", formatUserError(groupFull(FREE_GROUP_MEMBER_LIMIT)));
  } else if (
    (payload.op === "participant.promote" || payload.op === "participant.demote") &&
    payload.code === "AUTH_FORBIDDEN"
  ) {
    // Only the group's owner changes admin roles. The role this
    // device wrote ahead of the server is put back by the reconcile below, as
    // the server holds it; the user is told it did not happen.
    showAlert("Couldn't change the role", formatUserError(memberRoleChangeRefused));
  } else if (
    (payload.op === "participant.promote" || payload.op === "participant.demote") &&
    (payload.code === "CHAIN_UNSIGNABLE" || payload.code === "CHAIN_LINK_REFUSED")
  ) {
    // A role moves with its link on the group's chain or not at all
    // (roleChangeSigning): this one could not be recorded there. The reconcile
    // below puts the role back as the server holds it.
    showAlert(
      "Couldn't change the role",
      formatUserError({
        message:
          "This device couldn't record the change on the group's member list, so the role stayed as it was. Try again later.",
        code: "GRP-047",
      }),
    );
  } else if (payload.code === "CHAIN_UNSIGNABLE" && payload.op !== "conversation.transfer-owner") {
    showAlert(
      "Couldn't add to the group",
      formatUserError({
        message:
          "This device couldn't verify the group's member list, so nobody was added. Try again later.",
        code: "GRP-010",
      }),
    );
  } else if (payload.code === "CHAIN_LINK_REFUSED" && SIGNED_ADMISSION_OPS.has(payload.op)) {
    // The server refused the record of this admission: nobody
    // was added. Never the case for an honest device — the code says which.
    showAlert(
      "Couldn't add to the group",
      formatUserError({
        message: "The group's member list couldn't record this change, so nobody was added.",
        code: "GRP-012",
      }),
    );
  } else if (
    payload.op === "participant.remove" &&
    payload.reason === OWNER_MUST_TRANSFER_OR_DELETE
  ) {
    // The server refused an owner's leave as a member's: this
    // device thought someone else owned the group. The reconcile below brings
    // the owner back; the user is told how an owner leaves.
    showAlert(
      "Couldn't leave the group",
      formatUserError({
        message: "You're the group's owner. Hand it over to an admin, or delete the group.",
        code: "GRP-013",
      }),
    );
  } else if (payload.op === "participant.remove" && payload.reason === OWNER_NOT_REMOVABLE) {
    // The server refused an admin's removal of the group's owner:
    // terminal, never retried. This device's view of who owns the group was
    // wrong; the reconcile below puts the member back as the server holds it,
    // and the user is told why nothing was removed.
    showAlert(
      "Couldn't remove the member",
      formatUserError({
        message: "The group's owner can't be removed. They leave by handing the group over.",
        code: "GRP-018",
      }),
    );
  } else if (
    payload.op === "participant.remove" &&
    (payload.reason === NOT_AN_ADMIN || payload.reason === ONLY_OWNER_REMOVES_ADMIN)
  ) {
    // The server refused a removal for the caller's right: this device's view of the roles was behind — the caller is no admin
    // any more, or the target is an admin, whom only the owner removes. The
    // reconcile below puts the member back as the server holds it.
    showAlert(
      "Couldn't remove the member",
      formatUserError({
        message:
          payload.reason === ONLY_OWNER_REMOVES_ADMIN
            ? "Only the group's owner can remove an admin."
            : "You're no longer an admin of this group.",
        code: "GRP-030",
      }),
    );
  } else if (payload.op === "conversation.transfer-owner") {
    // Refused, or failed with the promotion it waited on. The
    // reconcile below puts back whatever the server holds — usually this user,
    // still the owner, in the group they thought they had left — said, so it is
    // not a mystery. Not "you're still the owner": a refusal because
    // ownership already moved some other way would make that untrue.
    showAlert(
      "Couldn't hand the group over",
      formatUserError({
        message: "The group couldn't be handed over. Check its members and owner, then try again.",
        code: "GRP-014",
      }),
    );
  } else if (payload.code === "CONFLICT" && payload.reason === LINK_ADDS_CURRENT_MEMBER) {
    // Signed again until it gave up (admissionSigning): each signature
    // still added someone the group holds as a current member, which the
    // admission leaves as they are. Nobody was added; the reconcile below shows
    // the membership as the server holds it.
    showAlert(
      "Couldn't add to the group",
      formatUserError({
        message:
          "Someone you added is already a member, so nobody was added. Check the members and try again.",
        code: "GRP-044",
      }),
    );
  } else if (payload.code === "CONFLICT" && payload.reason === CHAIN_POSITION_TAKEN) {
    // Signed again until it gave up (admissionSigning): other admins kept
    // changing the group at the same moment. Not silent — the member vanishing
    // from the screen would otherwise be the only sign.
    showAlert(
      "Couldn't add to the group",
      formatUserError({
        message: "The group was changing at the same time, so nobody was added. Try again.",
        code: "GRP-011",
      }),
    );
  }
  try {
    await reconcileConversationParticipants(infra, payload.conversationId);
  } catch (err) {
    // Best-effort — the divergence self-heals on the next reconnect reconcile or
    // a future participant event. Never mask; log the real error.
    logger.error("outbox_failure.participant_reconcile_error", err, {
      op: payload.op,
      conversationId: payload.conversationId,
    });
  }
}

/**
 * group.ban / group.unban died for good, refused as stale or for a
 * right this account no longer has. The ban row this device wrote ahead of the
 * server (the one it never got an answer for) goes — what the server holds comes
 * back with the group's events — and a member the ban took out locally is put
 * back by the participants reconcile, which reads the server's membership.
 * A refusal for the account's right is told; a stale one is the converged state
 * (handled before, in `handleOutboxOpFailed`) and tells nothing.
 */
async function handleRefusedGroupBan(p: OutboxOpFailed): Promise<void> {
  if (!p.conversationId) return;
  const infra = getLocalFirstInfra();
  if (p.op === GROUP_BAN_OP) {
    try {
      const row = await infra.outboxRepo.findById(p.outboxId);
      const parsed = row?.payload ? (JSON.parse(row.payload) as { user_id?: unknown }) : {};
      if (typeof parsed.user_id === "string") {
        const userId = parsed.user_id;
        await infra.db.runInTransaction(tx =>
          infra.groupBanRepo.dropRefusedIntent(p.conversationId!, userId, tx),
        );
      }
    } catch (err) {
      logger.error("outbox_failure.group_ban_drop_error", err, { outboxId: p.outboxId });
    }
    await handleFailedParticipantOp(p);
  }
  if (p.reason !== STALE_WRITE)
    showAlert("Couldn't change the ban list", formatUserError(groupBanRefused));
}

/** conversation-update's name for a slug another group holds. */
const GROUP_SLUG_TAKEN = "slug_taken";

/** Its tier refusals, each with the upgrade copy that names what is locked. */
const GROUP_UPDATE_TIER_REASONS = new Map<string, "group-management" | "vip-only-group">([
  ["vip_only_needs_vip", "vip-only-group"],
  ["screenshot_protection_needs_paid", "group-management"],
  ["background_needs_paid", "group-management"],
  ["free_limits", "group-management"],
]);

/**
 * conversation.update was refused for a fact of its own (a taken
 * slug, a tier gate, a right this account no longer has). The edit was written to
 * the local row before the server saw it, and a refused edit is never sent
 * again. The row is put back by the refusal itself: it hands the group over as
 * the server holds it and the flusher lays it back (OutboxFlusher.restoreFromRefusal,
 * conversation-update `refusedWithGroup`); a stale write converges the same way
 * and is handled before this (`STALE_WRITE`). What is left, here, is to say why —
 * each refusal by its own name, none as a bare "failed".
 */
function handleRefusedGroupUpdate(payload: OutboxOpFailed): void {
  logger.info("outbox_failure.group_update_refused", {
    code: payload.code,
    reason: payload.reason ?? null,
    conversationId: payload.conversationId,
    outboxId: payload.outboxId,
  });
  if (payload.code === "CONFLICT" && payload.reason === GROUP_SLUG_TAKEN) {
    showAlert("Group link taken", formatUserError(groupSlugTaken));
    return;
  }
  if (payload.code === "AUTH_FORBIDDEN") {
    showAlert("Couldn't update the group", formatUserError(groupUpdateNotAllowed));
    return;
  }
  const upgrade = payload.reason ? GROUP_UPDATE_TIER_REASONS.get(payload.reason) : undefined;
  if (payload.code === "TIER_GATE" && upgrade) {
    const myTier = subscriptionService.peekTier(authStore.getState().userId ?? "") ?? "FREE";
    const copy = copyFor(upgrade, myTier);
    showAlert(copy.title, copy.body);
    return;
  }
  showAlert("Couldn't update the group", formatUserError(groupUpdateRefused));
}

/**
 * join-request.create was refused. The user got a PENDING self-request
 * row and a "Cancel request" button before the server saw it; when the server
 * refuses — TIER_GATE on a group that does not admit their tier, or a group that
 * is gone or no longer public — nothing used to undo that: the owner never saw a
 * request and the user was told nothing.
 *
 * Withdraws the request (left_at, so it can be sent again after an upgrade) and
 * says why — but only when all of this holds:
 *   - the refusal is DEFINITIVE. Retries running out is not one: the request may
 *     be on the server with only the acks lost, and hiding it locally would take
 *     the only cancel button away from a request the owner can still see;
 *   - the failed row was sent by the account signed in NOW. A failure that
 *     surfaces after an account switch is not the new account's to undo;
 *   - something was actually withdrawn. rollbackRejectedJoinRequest leaves
 *     memberships, invitations and newer attempts alone, and then there is
 *     nothing to explain either.
 */
async function handleFailedJoinRequest(payload: OutboxOpFailed): Promise<void> {
  const conversationId = payload.conversationId;
  if (!conversationId || !isDefinitiveJoinRejection(payload.code)) return;
  const userId = authStore.getState().userId ?? "";
  if (!userId) return;
  const infra = getLocalFirstInfra();

  try {
    const failed = await infra.outboxRepo.findById(payload.outboxId);
    if (failed?.user_id !== userId) return;

    const withdrawn = await rollbackRejectedJoinRequest(conversationId, userId, {
      db: infra.db,
      participantRepo: infra.participantRepo,
    });
    if (withdrawn) await explainRefusedJoinRequest(payload, conversationId, userId);
  } catch (err) {
    logger.error("outbox_failure.join_request_rollback_error", err, { conversationId });
  }
}

/**
 * Tells the user why their request disappeared: for a tier gate, the upgrade the
 * GROUP asks for — its required tier read from the conversation row stored with
 * the request, so a Premium user refused by a VIP-only group is not told to
 * upgrade to the tier they already have — and otherwise a plain failure.
 */
async function explainRefusedJoinRequest(
  payload: OutboxOpFailed,
  conversationId: string,
  userId: string,
): Promise<void> {
  if (payload.reason === JOIN_REQUEST_NOT_ACCEPTED) {
    showAlert(
      "Couldn't send request",
      formatUserError({
        message: JOIN_REQUEST_NOT_ACCEPTED_MESSAGE,
        code: "GRP-026",
      }),
    );
    return;
  }
  if (payload.code !== "TIER_GATE") {
    showAlert(
      "Couldn't send request",
      formatUserError(
        humanizeError(payload.message, {
          message: "Couldn't send the request. Try again.",
          code: "GRP-004",
        }),
      ),
    );
    return;
  }
  const myTier = subscriptionService.peekTier(userId) ?? "FREE";
  const conversation = await getLocalFirstInfra().conversationRepo.findById(conversationId);
  const requiredTier = joinRequirement(conversation?.join_allowed_tiers, myTier)?.requiredTier;
  const copy = copyFor("join-tier", myTier, requiredTier);
  showAlert(copy.title, copy.body);
}

/**
 * conversation.privacy-exception-set died permanently.
 *
 * The grant is written locally and shipped through the outbox, so a server
 * refusal — a room, which is no longer a unit, or a tier gate on a lapsed
 * subscription — arrives long after the screen said "added". Left alone, the
 * device would list an exposure the server never accepted: the exceptions screen
 * exists to answer "where am I exposed?", and a row that only this phone knows
 * about is the one kind of wrong answer it must never give.
 *
 * Only the flags the refused write turned on are cleared — see
 * rollbackRefusedPrivacyException. A refused revoke restores nothing: the server
 * still holds that exception and the next sync of the feed says so.
 */
async function handleFailedPrivacyException(payload: OutboxOpFailed): Promise<void> {
  const infra = getLocalFirstInfra();
  try {
    const undone = await rollbackRefusedPrivacyException(payload.outboxId, {
      db: infra.db,
      privacyExceptionRepo: infra.privacyExceptionRepo,
    });
    if (!undone) return;
    if (payload.reason === GRANT_DECIDED_ELSEWHERE) {
      showAlert("Exception not added", formatUserError(privacyExceptionDecidedElsewhere));
      return;
    }
    showAlert(
      "Exception not saved",
      "That exception could not be saved, so it has been removed. Your protection still applies there.",
    );
  } catch (err) {
    logger.error("outbox_failure.privacy_exception_rollback_error", err, {
      outboxId: payload.outboxId,
    });
  }
}

/**
 * A room delete the server refused for good because this account may not
 * delete it: the room still exists there, so it comes back here
 * (restoreRefusedRoomDelete — the tombstone kept it).
 */
/**
 * room.create refused for good: the room exists nowhere else, so it goes from this
 * device with what was typed into it, and the admin is told why.
 */
async function handleFailedRoomCreate(payload: OutboxOpFailed): Promise<void> {
  const infra = getLocalFirstInfra();
  try {
    const taken = await rollbackRefusedRoomCreate(payload.outboxId, {
      db: infra.db,
      outbox: infra.outboxRepo,
      groupLog: infra.groupLogStore,
    });
    if (!taken) return;
    // The room's own sentence when it is the rooms limit; any other refusal is said plainly
    // (the server's words name an internal rule).
    const body =
      payload.reason === "room_limit" && payload.message
        ? payload.message
        : "The room could not be created. Please try again.";
    showAlert("Couldn't create room", body);
  } catch (err) {
    logger.error("outbox_failure.room_create_rollback_error", err, {
      outboxId: payload.outboxId,
    });
  }
}

async function handleFailedRoomDelete(payload: OutboxOpFailed): Promise<void> {
  const infra = getLocalFirstInfra();
  try {
    const restored = await restoreRefusedRoomDelete(payload.outboxId, {
      db: infra.db,
      roomRepo: infra.roomRepo,
    });
    if (!restored) return;
    showAlert("Room not deleted", formatUserError(roomDeleteRefused));
  } catch (err) {
    logger.error("outbox_failure.room_delete_restore_error", err, {
      outboxId: payload.outboxId,
    });
  }
}

/**
 * `username.set` was REFUSED (taken, reserved, a free account renaming): the optimistic name
 * `updateProfile` put on the row goes back to the one the server holds.
 * The dependent publish ends on its own as PARENT_FAILED.
 */
async function handleRefusedUsername(payload: OutboxOpFailed): Promise<void> {
  const infra = getLocalFirstInfra();
  try {
    const outcome = await restoreRefusedUsername(payload.outboxId, {
      db: infra.db,
      outbox: infra.outboxRepo,
      readOwnUsername: () => infra.profileSync.readOwnUsername(),
      restoreOwnUsername,
    });
    if (outcome.kind === "restored")
      showAlert("Username not changed", formatUserError(usernameChangeRefused));
  } catch (err) {
    logger.error("outbox_failure.username_restore_error", err, { outboxId: payload.outboxId });
  }
}

/**
 * Codes of a refused publish that are decided elsewhere: the child of a refused rename (the
 * rename's own restore gives the name back) and a root that exists on no device (the person
 * enters the profile again, PROF-001).
 */
const PUBLISH_ENDED_ELSEWHERE = new Set([
  "PARENT_FAILED",
  "PARENT_MISSING",
  "PROFILE_OWNER_KEY_LOST",
]);

/**
 * `profile.publish` was REFUSED for good (an avatar another owner holds, a lapsed signer, a
 * profile the server will not take): the fields it carried go back to what the server holds,
 * and the person is told by name. Before, nothing was said and the local row kept
 * values no contact would ever see.
 */
async function handleRefusedProfilePublish(payload: OutboxOpFailed): Promise<void> {
  const infra = getLocalFirstInfra();
  try {
    const outcome = await restoreRefusedProfile(payload.outboxId, payload.reason, {
      db: infra.db,
      outbox: infra.outboxRepo,
      readOwnContent: () => infra.profileSync.readOwnContent(),
      restoreOwnFields: restoreOwnProfileFields,
    });
    logger.info("outbox_failure.profile_publish_refused", {
      outboxId: payload.outboxId,
      reason: payload.reason ?? null,
      outcome: outcome.kind,
    });
    // A first publish queued for the person, not by them, is no change of theirs to report:
    // the rest of it goes on by itself, and it is not asked again over the same profile.
    // MUTATION: told — "Profile not changed" for a change nobody made, at every try.
    if (
      (outcome.kind === "restored" || outcome.kind === "nothing-published") &&
      !(await queuedForThePerson(payload.outboxId))
    ) {
      showAlert("Profile not changed", formatUserError(profilePublishRefusal(payload.reason)));
    }
  } catch (err) {
    logger.error("outbox_failure.profile_restore_error", err, { outboxId: payload.outboxId });
  }
}

/** Whether a refused publish was a first publish queued for the person (`if_unpublished`). */
async function queuedForThePerson(outboxId: string): Promise<boolean> {
  const row = await getLocalFirstInfra().outboxRepo.findById(outboxId);
  if (!row || row.op !== PROFILE_PUBLISH_OP) return false;
  return readProfilePublishPayload(row.payload).if_unpublished;
}

/**
 * A pair code another account already holds (`invite_code_taken`): the device draws another,
 * five times at most.
 */
async function handleTakenPairCode(payload: OutboxOpFailed): Promise<void> {
  const infra = getLocalFirstInfra();
  try {
    const outcome = await replaceTakenPairCode(payload.outboxId, {
      db: infra.db,
      outbox: infra.outboxRepo,
    });
    logger.info("outbox_failure.pair_code_taken", {
      outboxId: payload.outboxId,
      outcome: outcome.kind,
    });
    if (outcome.kind === "gave-up") showAlert("Invite code", formatUserError(pairCodeNotAvailable));
  } catch (err) {
    logger.error("outbox_failure.pair_code_replace_error", err, { outboxId: payload.outboxId });
  }
}

/**
 * A deny of a new phone's request, refused for good: the request is
 * put back (`denying` → still waiting, or not waiting when the server held none)
 * and the owner is told the server's reason by name. The card said "Denying…",
 * never "Denied"; this is what makes the difference reach the owner when the
 * card is long closed — the new phone may still be let in.
 */
async function handleRefusedDeny(payload: OutboxOpFailed): Promise<void> {
  const infra = getLocalFirstInfra();
  try {
    const restored = await restoreRefusedDeny(
      {
        outboxId: payload.outboxId,
        reason: payload.reason ?? null,
        nowIso: new Date().toISOString(),
      },
      { db: infra.db, outbox: infra.outboxRepo, joinRequests: infra.accountJoinRequestRepo },
    );
    logger.warn("outbox_failure.deny_refused", {
      outboxId: payload.outboxId,
      reason: payload.reason ?? null,
      restoredTo: restored?.restoredTo ?? null,
    });
  } catch (err) {
    logger.error("outbox_failure.deny_restore_failed", err, { outboxId: payload.outboxId });
  }
  showAlert("Not denied", formatUserError(denyRefused(payload.reason ?? null)));
}

/**
 * An approve of a new phone's request, refused for good: the request
 * leaves `approving` — waiting again, or not waiting when the server held none
 * (`refusedApproveRestoresTo`). What the owner is told stays the roster
 * refusal's (`tellRosterRefusalOnce`, the row); this only makes the list true.
 */
async function handleRefusedApprove(payload: OutboxOpFailed): Promise<void> {
  const infra = getLocalFirstInfra();
  const restoredTo = refusedApproveRestoresTo(payload.reason ?? null);
  try {
    const restored = await restoreRefusedApprove(
      { outboxId: payload.outboxId, restoredTo, nowIso: new Date().toISOString() },
      { db: infra.db, outbox: infra.outboxRepo, joinRequests: infra.accountJoinRequestRepo },
    );
    logger.warn("outbox_failure.approve_refused", {
      outboxId: payload.outboxId,
      code: payload.code,
      reason: payload.reason ?? null,
      restoredTo: restored?.restored ? restoredTo : null,
    });
  } catch (err) {
    logger.error("outbox_failure.approve_restore_failed", err, { outboxId: payload.outboxId });
  }
}

/**
 * A recovery cancel refused for good: the alert reads the row, so it
 * shows the warning again on its own; the owner is told why by name — above
 * all `recovery_completed`, where the other phone is now a device of the account.
 */
function handleRefusedRecoveryCancel(payload: OutboxOpFailed): void {
  logger.warn("outbox_failure.recovery_cancel_refused", {
    outboxId: payload.outboxId,
    reason: payload.reason ?? null,
  });
  const userId = authStore.getState().userId;
  if (userId) getLocalFirstInfra().emitter.emit(accountRecoveryTopic(userId));
  showAlert(
    "Recovery not cancelled",
    formatUserError(recoveryCancelRefused(payload.reason ?? null)),
  );
}

/**
 * What a write that died is owed, decided from the event the flusher emits for
 * every one of them. Exported for its spec; the hook only
 * subscribes.
 *
 * ONLY A REFUSAL IS COMPENSATED. Every branch below undoes what the
 * write did locally because the server said no — a conversation taken back, a
 * participant reconciled to the server's, a request put back, an exception
 * cleared, a room restored. A write that ran out of attempts was not refused:
 * it is parked and boot sends it again, and the server may already hold it with
 * only the answer lost. Undoing it would delete the conversation, and with it
 * the messages the user wrote while the network was away, for a write that then
 * lands. So an exhausted event is said in the log and compensates nothing.
 */
export async function handleOutboxOpFailed(p: OutboxOpFailed): Promise<void> {
  if (p.exhausted) {
    logger.info("outbox_failure.parked_not_compensated", {
      op: p.op,
      code: p.code,
      conversationId: p.conversationId,
      outboxId: p.outboxId,
    });
    return;
  }
  // ONE GUARD for every compensation below (an owner lost their own
  // group to a refusal of a server op that should never have been sent). A conversation on
  // devices only has no server row to converge to: whatever the server said about an op of it,
  // no row of it is touched. The deposits (`dm.*`, `grp.*`) are not server ops and have no
  // compensation here; they are not this guard's business.
  if (!isDepositOp(p.op)) {
    if (await refusesServerOpForDeviceOnly(() => getLocalFirstInfra().db, p.op, p.conversationId)) {
      return;
    }
  }
  // A decision made without knowing a later one another device (or another
  // admin) made on the same value: nothing to undo and nothing to
  // tell. The flusher has brought this device to the server's value — the one
  // every other device shows — and the user sees it change to that; a per-op
  // rollback here would restore what this device held BEFORE the decision,
  // which is older still. Checked before every per-op branch for that reason.
  if (p.reason === STALE_WRITE) {
    logger.info("outbox_failure.stale_write_converged", {
      op: p.op,
      conversationId: p.conversationId,
      outboxId: p.outboxId,
    });
    // A block is the one value with something to give back besides the topic
    // read the flusher did: the device's own block intent, and a group block's
    // leave. The blocks reconcile brings the pair to the server's.
    if (isBlockOp(p.op)) await handleRefusedBlock(p);
    // And a ban: the intent this device wrote ahead of the server goes, and a
    // member it took out is brought back by the participants reconcile; the
    // server's list arrives with the topic read.
    if (isGroupBanOp(p.op)) await handleRefusedGroupBan(p);
    return;
  }
  // The server refused this DEVICE, not this write: it was
  // removed from the account. Nothing to compensate and nothing to say
  // per write — the device learns it through its own roster review, and
  // the removed-device screen says it once, over everything.
  if (p.code === "DEVICE_REVOKED") return;
  // An approve of a join request refused for good puts the request back, whatever is said about it below. A lost race is not a refusal of the
  // answer: it is rebuilt on the new head, and the request stays on its way.
  if (p.op === DEVICE_APPROVE_OP && !isLostRosterRace(p.code, p.reason ?? null)) {
    await handleRefusedApprove(p);
  }
  // A change to our own devices the server refused on the clock: said once, with what to do.
  if (
    ROSTER_REFUSAL_OPS.has(p.op) &&
    tellRosterRefusalOnce(p.reason ?? null, new Error(p.message))
  ) {
    return;
  }
  // The server refused the message's date, not the message: this phone's
  // clock is ahead (oh.SentAtProblem). The row stays FAILED and offers "Send
  // again": after the clock is fixed it goes as a new message.
  if (
    p.op === "message.create" &&
    p.code === "VALIDATION_FAILED" &&
    /sent_at is in the future/.test(p.message)
  ) {
    tellClockAheadOnce(new Error(p.message));
    return;
  }
  // Authoritative "you don't belong here" during a member write → converge
  // by leaving locally. Checked first: it is the most specific signal and
  // subsumes whatever per-op compensation would otherwise run.
  if (
    MEMBERSHIP_WRITE_OPS.has(p.op) &&
    p.code === "AUTH_FORBIDDEN" &&
    // The pre-commit read says it in words; the commit's guard by its reason
    // (`not_a_participant`, oramahost/memberguard.go): the same fact.
    (/not a participant/i.test(p.message) || p.reason === "not_a_participant") &&
    p.conversationId
  ) {
    await handleNotAParticipant(p);
    return;
  }
  // The server would not register (or claim) an uploaded file without its
  // reservation: none, past its expiry, or for another size; nor one
  // whose stored object it does not hold or measured at another size.
  // The upload job reserves before it uploads, so this is a message whose
  // registration waited past the reservation's life, or whose file is not what
  // was reserved. Said once: the recipients cannot open it.
  if (FILE_REGISTRATION_OPS.has(p.op) && p.reason && RESERVATION_REFUSALS.has(p.reason)) {
    showAlert("File not stored", formatUserError(attachmentNotRegistered));
    return;
  }
  if (p.op === "conversation.create-group") {
    await handleFailedGroupConversation(p);
  } else if (p.op === GROUP_LOG_APPEND_OP && p.intent === "create") {
    // The same compensation as any refused create: the group the creator saw goes, with what
    // was typed into it, and the person is told (parked creates never reach here).
    await handleFailedGroupConversation(p);
  } else if (p.op === GROUP_LOG_APPEND_OP && (p.intent === "leave" || p.intent === "decline")) {
    await handleRefusedPrivateLeave(p, p.intent);
  } else if (
    p.op === GROUP_LOG_APPEND_OP &&
    p.intent &&
    PRIVATE_GROUP_TOLD_CHANGES.includes(p.intent)
  ) {
    await handleRefusedPrivateChange(p, p.intent);
  } else if (
    p.op === "message-request.accept" &&
    (p.code === "TIER_GATE" || p.reason === GROUP_MAX_MEMBERS_REASON)
  ) {
    await handleFullGroupAccept(p);
  } else if (PARTICIPANT_SCOPED_OPS.has(p.op)) {
    await handleFailedParticipantOp(p);
  } else if (p.op === "conversation.privacy-exception-set") {
    await handleFailedPrivacyException(p);
  } else if (p.op === JOIN_REQUEST_CREATE_OP) {
    await handleFailedJoinRequest(p);
  } else if (isBlockOp(p.op)) {
    await handleRefusedBlock(p);
  } else if (isGroupBanOp(p.op)) {
    await handleRefusedGroupBan(p);
  } else if (p.op === "room.delete") {
    await handleFailedRoomDelete(p);
  } else if (p.op === "room.create") {
    await handleFailedRoomCreate(p);
  } else if (p.op === "conversation.update") {
    handleRefusedGroupUpdate(p);
  } else if (p.op === USERNAME_SET_OP) {
    await handleRefusedUsername(p);
  } else if (p.op === AVATAR_UPLOAD_OP && p.code === "UPLOAD_REFUSED") {
    // The pending avatar was cleared and its files removed before the row was marked
    // (`failAvatarUpload`): the picture on show is the one the profile holds, and the person
    // is told which picture did not make it, by name.
    showAlert("Photo not saved", formatUserError(avatarUploadRefusal(p.reason)));
  } else if (p.op === PROFILE_PUBLISH_OP && !PUBLISH_ENDED_ELSEWHERE.has(p.code)) {
    await handleRefusedProfilePublish(p);
  } else if (p.op === PAIR_CODE_ROTATE_OP && p.reason === PAIR_CODE_TAKEN_REASON) {
    await handleTakenPairCode(p);
  } else if (p.op === DEVICE_DENY_OP) {
    await handleRefusedDeny(p);
  } else if (p.op === RECOVERY_CANCEL_OP) {
    handleRefusedRecoveryCancel(p);
  }
}

/**
 * How a private group's change that did not happen is logged: a change the head no
 * longer allows (`GROUP_CHANGE_SUPERSEDED`) is an expected end, said at info as
 * `…_superseded`; only a real refusal is the WARN `…_refused`. The person is told either way
 * (their change did not happen), in the words of each (`privateGroupChangeRefused`).
 */
function logPrivateChangeEnd(
  p: OutboxOpFailed,
  what: "leave" | "change",
  intent: string,
  stillShown: boolean,
): void {
  const fields = {
    conversationId: p.conversationId,
    intent,
    code: p.code,
    reason: p.reason ?? null,
    stillShown,
  };
  // MUTATION: always the WARN `…_refused` — a superseded change is logged as a failure.
  if (p.code === "GROUP_CHANGE_SUPERSEDED") {
    logger.info(
      what === "leave"
        ? "outbox_failure.private_group_leave_superseded"
        : "outbox_failure.private_group_change_superseded",
      fields,
    );
  } else {
    logger.warn(
      what === "leave"
        ? "outbox_failure.private_group_leave_refused"
        : "outbox_failure.private_group_change_refused",
      fields,
    );
  }
}

/**
 * A private group's leave or decline refused for good: the overlay went with
 * the refusal, so the group is no longer "leaving" and shows again on its own; the person is
 * told why, by name.
 */
async function handleRefusedPrivateLeave(
  p: OutboxOpFailed,
  kind: "leave" | "decline",
): Promise<void> {
  // The group may have gone another way meanwhile (a removal, a delete, applied before the
  // refusal): then there is nothing to show again and nothing to tell.
  const shown = p.conversationId
    ? await getLocalFirstInfra().db.getFresh<{ n: number }>(
        `SELECT COUNT(*) AS n FROM group_logs WHERE conversation_id = ? AND state = 'live'`,
        [p.conversationId],
      )
    : null;
  logPrivateChangeEnd(p, "leave", kind, (shown?.n ?? 0) > 0);
  if (!shown?.n) return;
  showAlert(
    kind === "leave" ? "Couldn't leave group" : "Couldn't decline",
    formatUserError(privateGroupLeaveRefused(kind, p.reason ? `${p.code}: ${p.reason}` : p.code)),
  );
}

/**
 * A change the person made to a private group (a rename, a background, a role, a removal, an
 * invitation, an offer, a delete, an accept) refused for good by the group's log:
 * the change was never applied (a private group's screens follow the head, and the overlay went
 * with the refusal), so nothing is undone here; the person is told what did not happen, by name.
 * Before this the screen returned as if the change had worked. A change the
 * head already held is never here: the write loop settles it (`already-so`).
 */
async function handleRefusedPrivateChange(p: OutboxOpFailed, intent: string): Promise<void> {
  // A group gone meanwhile (a removal, a delete) has nothing left to change and nothing to say.
  const live = p.conversationId
    ? await getLocalFirstInfra().db.getFresh<{ n: number }>(
        `SELECT COUNT(*) AS n FROM group_logs WHERE conversation_id = ? AND state = 'live'`,
        [p.conversationId],
      )
    : null;
  logPrivateChangeEnd(p, "change", intent, (live?.n ?? 0) > 0);
  if (!live?.n && intent !== "accept") return;
  showAlert(
    intent === "accept" ? "Couldn't join group" : "Change not made",
    formatUserError(
      privateGroupChangeRefused(intent, p.reason ? `${p.code}: ${p.reason}` : p.code),
    ),
  );
}

function isDepositOp(op: string): boolean {
  return op.startsWith("dm.") || op.startsWith("grp.");
}

function useOutboxFailureHandler(): void {
  const infraTick = useInfraTick();

  useEffect(() => {
    let infra: ReturnType<typeof getLocalFirstInfra>;
    try {
      infra = getLocalFirstInfra();
    } catch {
      // Infra not ready yet — infraTick re-runs this effect once it is.
      return;
    }
    const offKept = onGroupBlockKeptMembership(infra.emitter);
    const offFailed = infra.emitter.on("outbox_op_failed", payload => {
      const p = payload as OutboxOpFailed | undefined;
      if (!p) return;
      void handleOutboxOpFailed(p).catch(err =>
        logger.error("outbox_failure.handler_error", err, { op: p.op, outboxId: p.outboxId }),
      );
    });
    return () => {
      offKept();
      offFailed();
    };
  }, [infraTick]);
}

/** Zero-render host so the handler can be mounted once in the app tree. */
export function OutboxFailureNotices(): null {
  useOutboxFailureHandler();
  return null;
}
