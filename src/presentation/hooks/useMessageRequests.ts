/**
 * useMessageRequests — REWRITTEN to use the local-first infra.
 *
 * Direct + group + sent + incoming-join requests are derived locally from:
 *   - conversations (status=PENDING_ACCEPTANCE, type)
 *   - conversation_participants (acceptance_status, requested_by)
 *
 * No legacy orchestrator/pubsub usage.
 */

import { holdWhileCatchingUp } from "./holdWhileCatchingUp";
import { freshReader } from "@/infrastructure/sync/deviceOnlyConversation";
import { isPrivateGroupIn } from "@/core/use-cases/groups/privateGroup";
import { groupFlowsOf } from "@/core/use-cases/groups/groupFlowsRuntime";
import {
  acceptPrivateInvitation,
  blockPrivateGroup,
  declinePrivateInvitation,
} from "@/core/use-cases/groups/privateGroupFlows";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { INCOMING_JOIN_REQUESTS_SQL } from "@/data/sql/incomingJoinRequests";
import { GROUP_INVITATIONS_SQL } from "@/data/sql/groupInvitations";
import { OWN_JOIN_REQUESTS_SQL } from "@/data/sql/ownJoinRequests";
import { PARTICIPANTS_CHANGED } from "@/data/repositories/ParticipantRoomRepositories";
import { withdrawOpenJoinRequestWithin } from "@/core/use-cases/groups/withdrawJoinRequest";
import { useInfraTick } from "./useInfraReactivity";
import { logger } from "@/infrastructure/logger";
import { dismissRequestsRow, markRequestsSeen } from "@/core/use-cases/requests/markRequestsSeen";
import { ACCOUNT_RECORDS_LISTED } from "@/infrastructure/records/AccountRecordSync";
import {
  directRequestKey,
  invitationMarkOf,
  inviteRequestKey,
  joinRequestKey,
  joinRequestMarkOf,
  type JoinRequestMark,
  type InvitationMark,
} from "@/shared/requestKeys";
import {
  blockGroup as blockGroupUseCase,
  blockUser as blockUserUseCase,
} from "@/core/use-cases/blocks";
import { acceptDm } from "@/core/use-cases/dm/acceptDm";
import { closeDm, closeDmSilently } from "@/core/use-cases/dm/closeDm";
import { banGroupMember } from "@/features/groups/services/banGroupMember";
import { declineJoinRequestWithin } from "@/core/use-cases/groups/declineJoinRequest";
import { approveOpenJoinRequestWithin } from "@/core/use-cases/groups/approveJoinRequest";
import { archiveHandOverDeps } from "@/core/use-cases/archive/handOverArchiveKey";
import { generateUUID } from "@/shared/uuid";
import { HELD_BY_SUSPENSION, type SendHold } from "@/shared/suspensionOps";

interface DirectMessageRequest {
  type: "DIRECT";
  conversation_id: string;
  sender_id: string;
  sender_username?: string;
  sender_display_name?: string;
  sender_handle_verified_for?: string;
  sender_profile_state?: string;
  sender_avatar_url?: string;
  sender_avatar_encryption_key?: string;
  sender_bio?: string;
  last_message?: {
    message_id: string;
    encrypted_content: string;
    decrypted_content?: string;
    sent_at: string;
  };
  created_at: string;
}

interface GroupMessageRequest {
  type: "GROUP";
  conversation_id: string;
  group_name?: string;
  group_avatar_url?: string;
  group_description?: string;
  requested_by: string;
  requested_by_username?: string;
  requested_by_display_name?: string;
  requested_by_handle_verified_for?: string;
  /** The inviter's missing-profile state, drawn by name when no profile is held. */
  requested_by_profile_state?: string;
  member_count?: number;
  requested_at: string;
  /** Which invitation to the group this is: its request key names it. */
  invitation_mark: InvitationMark;
}

interface SentMessageRequest {
  type: "SENT";
  conversation_id: string;
  /**
   * Why the request has not left this phone, when it is held: the
   * account is suspended, and a request reaches someone new. Sent at the lift.
   */
  send_hold?: SendHold;
  recipient_id: string;
  recipient_username?: string;
  recipient_display_name?: string;
  recipient_handle_verified_for?: string;
  recipient_avatar_url?: string;
  recipient_avatar_encryption_key?: string;
  last_message?: {
    message_id: string;
    encrypted_content: string;
    decrypted_content?: string;
    sent_at: string;
  };
  created_at: string;
}

/**
 * A join request this account made to a public group, not answered yet: a Sent
 * row beside the direct requests it sent.
 */
export interface SentJoinRequest {
  type: "SENT_JOIN";
  conversation_id: string;
  group_name?: string;
  group_avatar_url?: string;
  requested_at: string;
}

export interface IncomingJoinRequest {
  type: "JOIN";
  conversation_id: string;
  group_name: string;
  group_avatar_url?: string;
  group_slug?: string;
  requester_user_id: string;
  requester_username?: string;
  requester_display_name?: string;
  requester_handle_verified_for?: string;
  /** The requester's missing-profile state, drawn by name when no profile is held. */
  requester_profile_state?: string;
  requester_avatar_url?: string;
  /** Needed to decrypt the requester's avatar (user avatars are encrypted IPFS). */
  requester_avatar_encryption_key?: string;
  requested_at: string;
  /** Which ask it is: its key names it, so a new ask is a new request. */
  join_mark: JoinRequestMark;
}

interface UseMessageRequestsOptions {
  userId: string;
  enableRealtime?: boolean;
}

export interface UseMessageRequestsReturn {
  pendingDirectRequests: DirectMessageRequest[];
  pendingGroupRequests: GroupMessageRequest[];
  pendingSentRequests: SentMessageRequest[];
  /** This account's own join requests to public groups, still waiting for an admin. */
  sentJoinRequests: SentJoinRequest[];
  incomingJoinRequests: IncomingJoinRequest[];
  /** All actionable incoming requests: DM requests + group invitations + join-requests for groups I own. */
  totalPendingCount: number;
  /** Everything in Sent: the direct requests and the join requests this account made. */
  pendingSentCount: number;
  /**
   * The identity of each received request (`@/shared/requestKeys`), in the order
   * the three lists hold them: what `requestsEntryOf` judges against `seenKeys`.
   */
  receivedKeys: string[];
  /** The received requests the user has seen (`requests_seen`, migration 0167). */
  seenKeys: ReadonlySet<string>;
  /** The received requests the Chats row was closed over (`requests_dismissed`, 0168). */
  dismissedKeys: ReadonlySet<string>;
  /**
   * A whole listing of the account's records committed on this device (`account_records_listed`): before it the row's close (`requests-closed`) is not known here, and
   * `requestsEntryOf` draws no row and no badge.
   */
  recordsListed: boolean;
  /**
   * The first read of this user's requests AND of their seen set has landed. The
   * lists are empty before it, and "empty" must not be taken for "none": the
   * page records the seen set only once this is true.
   */
  resolved: boolean;
  /**
   * The user has seen the received requests listed now (the page opened, the row
   * closed): the seen set becomes exactly their keys, in one local transaction.
   */
  markReceivedSeen: () => Promise<void>;
  /** The X on the Chats row: the dismissed set becomes exactly the keys listed now. */
  dismissReceivedRow: () => Promise<void>;
  loading: boolean;
  error: Error | null;
  acceptDirectRequest: (conversationId: string) => Promise<void>;
  declineDirectRequest: (conversationId: string, senderUserId: string) => Promise<void>;
  blockDirectRequest: (conversationId: string, senderUserId: string) => Promise<void>;
  /** Accept a group invitation (a PRIVATE group's on its log). */
  acceptGroupRequest: (conversationId: string) => Promise<void>;
  declineGroupRequest: (conversationId: string) => Promise<void>;
  blockGroupRequest: (conversationId: string) => Promise<void>;
  cancelSentRequest: (conversationId: string) => Promise<void>;
  /** Take back this account's own join request (the public groups list's cancel). */
  withdrawJoinRequest: (conversationId: string) => Promise<void>;
  approveJoinRequest: (conversationId: string, requesterUserId: string) => Promise<void>;
  rejectJoinRequest: (conversationId: string, requesterUserId: string) => Promise<void>;
  /**
   * Ban the requester from the group, which declines the request;
   * `alsoBlock` adds the personal block, as a second write.
   */
  banJoinRequestUser: (
    conversationId: string,
    requesterUserId: string,
    alsoBlock: boolean,
  ) => Promise<void>;
  refresh: () => Promise<void>;
}

export function useMessageRequests({
  userId,
  enableRealtime = true,
}: UseMessageRequestsOptions): UseMessageRequestsReturn {
  const [pendingDirectRequests, setPendingDirectRequests] = useState<DirectMessageRequest[]>([]);
  const [pendingGroupRequests, setPendingGroupRequests] = useState<GroupMessageRequest[]>([]);
  const [pendingSentRequests, setPendingSentRequests] = useState<SentMessageRequest[]>([]);
  const [sentJoinRequests, setSentJoinRequests] = useState<SentJoinRequest[]>([]);
  const [incomingJoinRequests, setIncomingJoinRequests] = useState<IncomingJoinRequest[]>([]);
  const [seenKeys, setSeenKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [dismissedKeys, setDismissedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [resolvedFor, setResolvedFor] = useState<string | null>(null);
  const [recordsListedFor, setRecordsListedFor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  // `loading` means the INITIAL resolve for this userId is in flight —
  // background emitter-driven refetches must NOT toggle it, or every
  // conversations_changed burst (one approve/reject fires several) flashes the
  // consumers full-screen spinner per emit (same defect class
  // and same fix as the wallet flicker in useSubscription).
  const resolvedForUserRef = useRef<string | null>(null);

  // Re-trigger the subscribe-and-fetch effect when the global infra is
  // built/replaced (see useInfraReactivity for the rationale).
  const infraTick = useInfraTick();

  useEffect(() => {
    if (!userId) {
      // Logged out: force an honest initial resolve (with spinner) on the
      // next sign-in — the local data underneath has changed.
      resolvedForUserRef.current = null;
      setResolvedFor(null);
      return;
    }
    let cancelled = false;
    let infra: ReturnType<typeof getLocalFirstInfra>;
    try {
      infra = getLocalFirstInfra();
    } catch {
      // Infra not yet initialized. The `infraTick` effect above will fire
      // setLocalFirstInfra → this effect re-runs and subscribes. No retry
      // needed here.
      return;
    }

    // The groups of the join requests listed now: a change to one of their rows
    // (approved, rejected, withdrawn) is read again at once.
    let ownJoinIds = new Set<string>();

    const fetch = async () => {
      // Spinner only for the first resolve of this user; emitter-driven
      // refetches update the arrays in place (React reconciles the rows).
      const isInitialResolve = resolvedForUserRef.current !== userId;
      try {
        if (isInitialResolve) setLoading(true);
        // The seen set first, on the write connection (the emit
        // that brought us here may be the commit that changed it): the requests
        // below are drawn against it, and read last it would draw every request
        // of a fresh read as unseen for the moment between the two.
        const seen = await infra.requestsSeenRepo.listFresh(userId);
        const dismissed = await infra.requestsSeenRepo.listDismissedFresh(userId);
        const listed = await infra.requestsSeenRepo.recordsListedFresh();
        if (cancelled) return;
        setSeenKeys(new Set(seen));
        setDismissedKeys(new Set(dismissed));
        setRecordsListedFor(listed ? userId : null);

        // Direct requests: incoming DMs in PENDING_ACCEPTANCE where I'm the recipient.
        // Select sender's avatar_encryption_key + bio so
        // MessageRequestCard can render the avatar with the encrypted-path
        // (the user's profile pic is stored encrypted on IPFS).
        const direct = await infra.db.getAll<{
          conversation_id: string;
          sender_id: string;
          sender_username: string | null;
          sender_display_name: string | null;
          sender_handle_verified_for: string | null;
          sender_profile_state: string | null;
          sender_avatar_url: string | null;
          sender_avatar_encryption_key: string | null;
          sender_bio: string | null;
          created_at: string;
        }>(
          // `s.left_at IS NULL` is critical: if the sender cancels their
          // pending request, server marks their participant row left_at, and
          // the recipient should no longer see it in their incoming list.
          // Same for `p.left_at IS NULL` (defensive — recipient never leaves
          // while still PENDING, but cheap to guard).
          `SELECT c.conversation_id, c.created_at,
                  s.user_id AS sender_id, u.username AS sender_username,
                  u.display_name AS sender_display_name,
                  u.handle_verified_for AS sender_handle_verified_for,
                  u.profile_state AS sender_profile_state,
                  u.profile_picture_url AS sender_avatar_url,
                  u.avatar_encryption_key AS sender_avatar_encryption_key,
                  u.bio AS sender_bio
           FROM conversations c
           JOIN conversation_participants p
             ON p.conversation_id = c.conversation_id
            AND p.user_id = ? AND p.acceptance_status = 'PENDING'
            AND p.left_at IS NULL
           JOIN conversation_participants s
             ON s.conversation_id = c.conversation_id
            AND s.user_id != ? AND s.acceptance_status = 'ACCEPTED'
            AND s.left_at IS NULL
           LEFT JOIN users u ON u.user_id = s.user_id
           WHERE c.conversation_type = 'DIRECT' AND c.deleted_at IS NULL`,
          [userId, userId],
        );
        if (cancelled) return;
        setPendingDirectRequests(
          direct.map(r => ({
            type: "DIRECT",
            conversation_id: r.conversation_id,
            sender_id: r.sender_id,
            sender_username: r.sender_username ?? undefined,
            sender_display_name: r.sender_display_name ?? undefined,
            sender_handle_verified_for: r.sender_handle_verified_for ?? undefined,
            sender_profile_state: r.sender_profile_state ?? undefined,
            sender_avatar_url: r.sender_avatar_url ?? undefined,
            sender_avatar_encryption_key: r.sender_avatar_encryption_key ?? undefined,
            sender_bio: r.sender_bio ?? undefined,
            created_at: r.created_at,
          })),
        );

        // Group requests: groups where I'm PENDING participant AND haven't
        // left (declining sets left_at; without the left_at filter the
        // declined invitation stays visible in the request list).
        const group = await infra.db.getAll<{
          conversation_id: string;
          name: string | null;
          avatar_url: string | null;
          description: string | null;
          requested_by: string | null;
          inviter_username: string | null;
          inviter_display_name: string | null;
          inviter_handle_verified_for: string | null;
          inviter_profile_state: string | null;
          requested_at: string;
          crypto_model: string | null;
          row_seq: number | null;
          invite_rev: number | null;
        }>(GROUP_INVITATIONS_SQL, [userId]);
        if (cancelled) return;
        const marked = group.map(r => ({ row: r, mark: invitationMarkOf(r) }));
        for (const { row, mark } of marked) {
          if (mark.kind === "unknown") {
            // Drawn all the same, under a key that names the gap: an invitation is never hidden
            // for a mark this device does not hold.
            logger.warn("[MessageRequests] invitation_mark_unknown", {
              conversation_id: row.conversation_id,
              crypto_model: row.crypto_model,
            });
          }
        }
        setPendingGroupRequests(
          marked.map(({ row: r, mark }) => ({
            type: "GROUP",
            conversation_id: r.conversation_id,
            group_name: r.name ?? undefined,
            group_avatar_url: r.avatar_url ?? undefined,
            group_description: r.description ?? undefined,
            requested_by: r.requested_by ?? "",
            requested_by_username: r.inviter_username ?? undefined,
            requested_by_display_name: r.inviter_display_name ?? undefined,
            requested_by_handle_verified_for: r.inviter_handle_verified_for ?? undefined,
            requested_by_profile_state: r.inviter_profile_state ?? undefined,
            requested_at: r.requested_at,
            invitation_mark: mark,
          })),
        );

        // Sent requests: DMs I created that are still PENDING_ACCEPTANCE.
        // Include recipient's avatar_encryption_key so the Sent
        // tab can render the avatar properly (encrypted IPFS path).
        const sent = await infra.db.getAll<{
          conversation_id: string;
          recipient_id: string;
          recipient_username: string | null;
          recipient_display_name: string | null;
          recipient_handle_verified_for: string | null;
          recipient_avatar_url: string | null;
          recipient_avatar_encryption_key: string | null;
          created_at: string;
          held_by_suspension: number;
        }>(
          // `me.left_at IS NULL` so the sender's own cancel hides the
          // request from their Sent tab too. `r.left_at IS NULL` covers the
          // case where the recipient declined (which also marks them left).
          `SELECT c.conversation_id, c.created_at,
                  r.user_id AS recipient_id, u.username AS recipient_username,
                  u.display_name AS recipient_display_name,
                  u.handle_verified_for AS recipient_handle_verified_for,
                  u.profile_picture_url AS recipient_avatar_url,
                  u.avatar_encryption_key AS recipient_avatar_encryption_key,
                  -- The request's row held by the account's suspension.
                  EXISTS (SELECT 1 FROM outbox o
                           WHERE o.op = 'dm.request' AND o.conversation_id = c.conversation_id
                             AND o.status = 'PENDING' AND ${HELD_BY_SUSPENSION("o")})
                    AS held_by_suspension
           FROM conversations c
           JOIN conversation_participants me
             ON me.conversation_id = c.conversation_id
            AND me.user_id = ? AND me.acceptance_status = 'ACCEPTED'
            AND me.left_at IS NULL
           JOIN conversation_participants r
             ON r.conversation_id = c.conversation_id
            AND r.user_id != ? AND r.acceptance_status = 'PENDING'
            AND r.left_at IS NULL
           LEFT JOIN users u ON u.user_id = r.user_id
           WHERE c.conversation_type = 'DIRECT' AND c.deleted_at IS NULL`,
          [userId, userId],
        );
        if (cancelled) return;
        // A scan of a friend QR is no request anyone sent: the phone that
        // showed the code accepts it at once. Read from the records, not guessed
        // from the row, which is the same row an ordinary request makes.
        const scanned = await infra.relations.doors.scannedRequests();
        if (cancelled) return;
        setPendingSentRequests(
          sent
            .filter(r => !scanned.has(r.conversation_id))
            .map(r => ({
              type: "SENT",
              conversation_id: r.conversation_id,
              recipient_id: r.recipient_id,
              recipient_username: r.recipient_username ?? undefined,
              recipient_display_name: r.recipient_display_name ?? undefined,
              recipient_handle_verified_for: r.recipient_handle_verified_for ?? undefined,
              recipient_avatar_url: r.recipient_avatar_url ?? undefined,
              recipient_avatar_encryption_key: r.recipient_avatar_encryption_key ?? undefined,
              created_at: r.created_at,
              send_hold: r.held_by_suspension === 1 ? ("SUSPENDED" as const) : undefined,
            })),
        );

        // My own join requests to public groups, still open: the row the public
        // groups list reads, under the open-request predicate.
        const ownJoin = await infra.db.getAll<{
          conversation_id: string;
          name: string | null;
          avatar_url: string | null;
          requested_at: string;
        }>(OWN_JOIN_REQUESTS_SQL, [userId]);
        if (cancelled) return;
        ownJoinIds = new Set(ownJoin.map(r => r.conversation_id));
        setSentJoinRequests(
          ownJoin.map(r => ({
            type: "SENT_JOIN",
            conversation_id: r.conversation_id,
            group_name: r.name ?? undefined,
            group_avatar_url: r.avatar_url ?? undefined,
            requested_at: r.requested_at,
          })),
        );

        // Incoming join requests: groups I admin where someone is PENDING + requested_by = self
        const join = await infra.db.getAll<{
          conversation_id: string;
          name: string;
          avatar_url: string | null;
          slug: string | null;
          requester_user_id: string;
          requester_username: string | null;
          requester_display_name: string | null;
          requester_handle_verified_for: string | null;
          requester_profile_state: string | null;
          requester_avatar_url: string | null;
          requester_avatar_encryption_key: string | null;
          requested_at: string;
          row_seq: number | null;
        }>(INCOMING_JOIN_REQUESTS_SQL, [userId]);
        if (cancelled) return;
        setIncomingJoinRequests(
          join.map(r => ({
            type: "JOIN",
            conversation_id: r.conversation_id,
            group_name: r.name,
            group_avatar_url: r.avatar_url ?? undefined,
            group_slug: r.slug ?? undefined,
            requester_user_id: r.requester_user_id,
            requester_username: r.requester_username ?? undefined,
            requester_display_name: r.requester_display_name ?? undefined,
            requester_handle_verified_for: r.requester_handle_verified_for ?? undefined,
            requester_profile_state: r.requester_profile_state ?? undefined,
            requester_avatar_url: r.requester_avatar_url ?? undefined,
            requester_avatar_encryption_key: r.requester_avatar_encryption_key ?? undefined,
            requested_at: r.requested_at,
            join_mark: joinRequestMarkOf(r),
          })),
        );

        setError(null);
        // Mark resolved only on success so a failed initial fetch retries
        // with an honest spinner on the next trigger.
        resolvedForUserRef.current = userId;
        setResolvedFor(userId);
      } catch (e) {
        if (!cancelled) setError(e as Error);
      } finally {
        if (isInitialResolve && !cancelled) setLoading(false);
      }
    };

    void fetch();
    if (!enableRealtime)
      return () => {
        cancelled = true;
      };

    // `participants_changed` is emitted CONVERSATION-scoped only by
    // ConversationParticipantRepository (never per-user). Subscribing per-user
    // here was dead code from an earlier refactor. The global
    // `conversations_changed` listener already triggers a fetch when membership
    // changes touch the conversation row, which is sufficient for the request
    // list. There is no event of its own for requests: `refresh` below emits
    // this one (it used to emit a per-user `requests_changed` beside it, which
    // fetched a second time for the same change).
    // Held while the mailbox catches up, then read once at its end (`holdWhileCatchingUp`).
    const held = holdWhileCatchingUp(infra.emitter, () => void fetch());
    const off = infra.emitter.on("conversations_changed", held.handler);
    // Every card draws a person — the sender, the inviter, the requester — whose
    // profile may land AFTER the card: the profile apply says `users_changed`
    // (ProfileSync), and a card that did not listen kept its placeholder until the
    // next request moved.
    const offUsers = infra.emitter.on("users_changed", () => void fetch());
    // A DM request is a contact record's state: the records'
    // projection says so when one changes (C4's `contacts_changed`).
    const offContacts = infra.emitter.on("contacts_changed", () => void fetch());
    // A sent request the account's suspension holds says so: read
    // again when the suspension is laid or lifted.
    const offSuspension = infra.emitter.on("account_suspension_changed", () => void fetch());
    // The account's records listed whole on this device: the row's close is known.
    // MUTATION: not subscribed — a linked device never draws the row or the badge.
    const offListed = infra.emitter.on(ACCOUNT_RECORDS_LISTED, () => void fetch());
    // A join request this account made is answered on its own participant row,
    // and a server's answer to it (the approval, the rejection) says only
    // `participants_changed`. Read again when that row is one of the listed
    // requests; a new request says `conversations_changed` (useJoinRequest).
    const offParticipants = infra.emitter.on(PARTICIPANTS_CHANGED, payload => {
      const id = (payload as { conversationId?: string } | undefined)?.conversationId;
      if (id && ownJoinIds.has(id)) void fetch();
    });
    return () => {
      cancelled = true;
      off();
      held.off();
      offUsers();
      offContacts();
      offSuspension();
      offListed();
      offParticipants();
    };
  }, [userId, enableRealtime, infraTick]);

  // -- Actions ------------------------------------------------------------

  // A DM request is a relation between two devices' records: the
  // accept, the decline and the block are the relation use cases, never a
  // server op — the server holds no DM.
  const acceptDirectRequest = useCallback(async (conversationId: string): Promise<void> => {
    const infra = getLocalFirstInfra();
    await acceptDm({ conversationId }, infra.relations.relation);
  }, []);

  const declineDirectRequest = useCallback(
    async (conversationId: string, _senderUserId: string): Promise<void> => {
      const infra = getLocalFirstInfra();
      await closeDm({ conversationId, reason: "declined" }, infra.relations.relation);
    },
    [],
  );

  const blockDirectRequest = useCallback(
    async (conversationId: string, senderUserId: string): Promise<void> => {
      const infra = getLocalFirstInfra();
      const { relations } = infra;
      await blockUserUseCase(
        { blockerUserId: userId, blockedUserId: senderUserId },
        relations.block,
      );
      // Erased without a word: a block is never announced.
      await closeDmSilently({ conversationId }, relations.relation);
    },
    [userId],
  );

  const acceptGroupRequest = useCallback(
    async (conversationId: string): Promise<void> => {
      const infra = getLocalFirstInfra();
      // A PRIVATE group's invitation is answered with a signed `accept` link and the doors
      // this account hands every member: no server op exists for it.
      if (await isPrivateGroupIn(freshReader(infra.db), conversationId)) {
        await acceptPrivateInvitation(groupFlowsOf(), { conversationId });
        return;
      }
      const ts = new Date().toISOString();
      const myParticipant = await infra.participantRepo.find(conversationId, userId);
      if (!myParticipant) return;
      // SECURITY: only a genuine invitation may be self-accepted. A
      // self-initiated join request (requested_by === me) must be approved by a
      // group OWNER/ADMIN via join-request-approve — never self-accepted. The
      // server (message-request-accept) enforces this too; this guard stops the
      // misleading local optimistic flip even if a stale UI path reaches here.
      if (myParticipant.requested_by && myParticipant.requested_by === userId) {
        throw new Error("This join request must be approved by a group admin");
      }
      await infra.db.runInTransaction(async tx => {
        await infra.participantRepo.updateAcceptanceLocal(
          myParticipant.participant_id,
          "ACCEPTED",
          ts,
          tx,
        );
        await infra.outboxRepo.enqueue(tx, {
          // PER-ATTEMPT key (a fresh id) — see acceptDirectRequest. A fixed key
          // made a re-accept after a decline→re-invite cycle a silent no-op.
          op: "message-request.accept",
          idempotency_key: `${conversationId}:accept:${userId}:${generateUUID()}`,
          conversation_id: conversationId,
          payload: { conversation_id: conversationId, user_id: userId, accepted_at: ts },
        });
      });
    },
    [userId],
  );

  const declineGroupRequest = useCallback(
    async (conversationId: string): Promise<void> => {
      const infra = getLocalFirstInfra();
      if (await isPrivateGroupIn(freshReader(infra.db), conversationId)) {
        await declinePrivateInvitation(groupFlowsOf(), { conversationId });
        return;
      }
      const ts = new Date().toISOString();
      const myParticipant = await infra.participantRepo.find(conversationId, userId);
      if (!myParticipant) return;
      await infra.db.runInTransaction(async tx => {
        await infra.participantRepo.markLeftLocal(conversationId, userId, ts, tx);
        await infra.outboxRepo.enqueue(tx, {
          // PER-ATTEMPT key (a fresh id). A fixed `:decline` key made a
          // re-decline after a re-invite cycle a silent no-op; the server
          // participant.remove idemKey already includes removed_at, so this
          // aligns both sides.
          op: "participant.remove",
          idempotency_key: `${conversationId}:${userId}:decline:${generateUUID()}`,
          conversation_id: conversationId,
          // Self-remove (decline message request). target_user_id = self,
          // matches serverless/participant-remove/function.go:12-17.
          // Earlier this sent `user_id`+`left_at` which the server ignored.
          payload: {
            conversation_id: conversationId,
            target_user_id: userId,
            removed_at: ts,
          },
        });
      });
    },
    [userId],
  );

  // One writer of a group block: the use case blocks, leaves and
  // carries what it held of the member row to the server in one transaction,
  // under a fresh block id per block. The member's exceptions wait for the
  // server's word that this change left.
  const blockGroupRequest = useCallback(
    async (conversationId: string): Promise<void> => {
      const infra = getLocalFirstInfra();
      // A private group's block is the account's own record; the admin is never told.
      if (await isPrivateGroupIn(freshReader(infra.db), conversationId)) {
        await blockPrivateGroup(groupFlowsOf(), { conversationId });
        return;
      }
      await blockGroupUseCase(
        { userId, conversationId },
        {
          db: infra.db,
          blockRepo: infra.blockRepo,
          participantRepo: infra.participantRepo,
          outbox: infra.outboxRepo,
        },
      );
    },
    [userId],
  );

  const cancelSentRequest = useCallback(async (conversationId: string): Promise<void> => {
    const infra = getLocalFirstInfra();
    await closeDm({ conversationId, reason: "cancelled" }, infra.relations.relation);
  }, []);

  // Withdraw: the same write as the public groups list's cancel, and only while
  // the request is still open, so a tap that lands after an approval never leaves
  // the group.
  const withdrawJoinRequest = useCallback(
    async (conversationId: string): Promise<void> => {
      const infra = getLocalFirstInfra();
      const at = new Date().toISOString();
      await infra.db.runInTransaction(tx =>
        withdrawOpenJoinRequestWithin(
          tx,
          { conversationId, userId, at },
          { participantRepo: infra.participantRepo, outbox: infra.outboxRepo },
        ),
      );
    },
    [userId],
  );

  // Approve: only while the request is still open, so a second tap (or one
  // after another admin's answer reached this device) queues nothing.
  const approveJoinRequest = useCallback(
    async (conversationId: string, requesterUserId: string): Promise<void> => {
      const infra = getLocalFirstInfra();
      // The tap's clock, for `archiveCrypto.admission_timing`: approve → rows
      // queued → sealed, so the time to the newcomer's first room message can
      // be read where it goes.
      const startedMs = Date.now();
      const at = new Date().toISOString();
      await infra.db.runInTransaction(tx =>
        approveOpenJoinRequestWithin(
          tx,
          { conversationId, requesterUserId, at, startedMs },
          {
            participantRepo: infra.participantRepo,
            outbox: infra.outboxRepo,
            handOver: archiveHandOverDeps({
              outbox: infra.outboxRepo,
              conversationRepo: infra.conversationRepo,
              roomRepo: infra.roomRepo,
            }),
          },
        ),
      );
      // The new member is read once more: a profile that landed after the request was read
      // reaches the member list now, not at the next sweep.
      // MUTATION: not asked — the member list keeps the placeholder the request showed.
      infra.profileSync.request([requesterUserId], "member-row");
    },
    [],
  );

  const rejectJoinRequest = useCallback(
    async (conversationId: string, requesterUserId: string): Promise<void> => {
      const infra = getLocalFirstInfra();
      const at = new Date().toISOString();
      await infra.db.runInTransaction(tx =>
        declineJoinRequestWithin(
          tx,
          { conversationId, requesterUserId, at },
          { participantRepo: infra.participantRepo, outbox: infra.outboxRepo },
        ),
      );
    },
    [],
  );

  // Ban: the group's ban of the requester, which declines the request in
  // its own commit; `alsoBlock` adds the admin's personal block as a second write.
  const banJoinRequestUser = useCallback(
    (conversationId: string, requesterUserId: string, alsoBlock: boolean): Promise<void> =>
      banGroupMember({
        conversationId,
        adminUserId: userId,
        targetUserId: requesterUserId,
        alsoBlock,
      }),
    [userId],
  );

  const refresh = useCallback(async (): Promise<void> => {
    const infra = getLocalFirstInfra();
    infra.emitter.emit("conversations_changed");
  }, []);

  // The identity of each received request: a direct request is its conversation,
  // an invitation its group AND which invitation (a second invitation to
  // the same group is a new request), a join request its group AND who asked (one
  // group can hold several). Built in `@/shared/requestKeys`, the same place the table
  // that remembers them takes its names from.
  const receivedKeys = useMemo(
    () => [
      ...pendingDirectRequests.map(r => directRequestKey(r.conversation_id)),
      ...pendingGroupRequests.map(r => inviteRequestKey(r.conversation_id, r.invitation_mark)),
      ...incomingJoinRequests.map(r =>
        joinRequestKey(r.conversation_id, r.requester_user_id, r.join_mark),
      ),
    ],
    [pendingDirectRequests, pendingGroupRequests, incomingJoinRequests],
  );

  const markReceivedSeen = useCallback(async (): Promise<void> => {
    const infra = getLocalFirstInfra();
    await markRequestsSeen(
      { userId, receivedKeys },
      { db: infra.db, requestsSeenRepo: infra.requestsSeenRepo },
    );
  }, [userId, receivedKeys]);

  const dismissReceivedRow = useCallback(async (): Promise<void> => {
    const infra = getLocalFirstInfra();
    await dismissRequestsRow({ receivedKeys }, { db: infra.db, records: infra.accountRecords });
  }, [receivedKeys]);

  return useMemo(
    () => ({
      pendingDirectRequests,
      pendingGroupRequests,
      pendingSentRequests,
      sentJoinRequests,
      incomingJoinRequests,
      // Includes join-requests for groups I own — the Chats banner gates on
      // this single value (a group owner must see incoming join-requests).
      totalPendingCount:
        pendingDirectRequests.length + pendingGroupRequests.length + incomingJoinRequests.length,
      // Sent is counted whole (the row's "N sent"), never in the badge: nothing
      // there waits for the user.
      pendingSentCount: pendingSentRequests.length + sentJoinRequests.length,
      receivedKeys,
      seenKeys,
      dismissedKeys,
      recordsListed: userId !== "" && recordsListedFor === userId,
      resolved: userId !== "" && resolvedFor === userId,
      markReceivedSeen,
      dismissReceivedRow,
      loading,
      error,
      acceptDirectRequest,
      declineDirectRequest,
      blockDirectRequest,
      acceptGroupRequest,
      declineGroupRequest,
      blockGroupRequest,
      cancelSentRequest,
      withdrawJoinRequest,
      approveJoinRequest,
      rejectJoinRequest,
      banJoinRequestUser,
      refresh,
    }),
    [
      pendingDirectRequests,
      pendingGroupRequests,
      pendingSentRequests,
      sentJoinRequests,
      incomingJoinRequests,
      receivedKeys,
      seenKeys,
      dismissedKeys,
      recordsListedFor,
      resolvedFor,
      userId,
      markReceivedSeen,
      dismissReceivedRow,
      loading,
      error,
      acceptDirectRequest,
      declineDirectRequest,
      blockDirectRequest,
      acceptGroupRequest,
      declineGroupRequest,
      blockGroupRequest,
      cancelSentRequest,
      withdrawJoinRequest,
      approveJoinRequest,
      rejectJoinRequest,
      banJoinRequestUser,
      refresh,
    ],
  );
}
