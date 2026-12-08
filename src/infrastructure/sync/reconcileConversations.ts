/**
 * Per-conversation authoritative reconcile.
 *
 * The events-log delta stream can PERMANENTLY drop a message under follower
 * divergence: the lost event never reaches this device, yet the client's
 * per-topic `last_seq` advances PAST it — so the client believes it is caught up
 * while it is actually missing the conversation's newest (unread) message. The
 * server keeps counting that message unread forever → the background push-badge
 * over-counts (the reappearing home/app-icon badge), and the
 * user can never clear it because they never received the message.
 *
 * A sequence-cursor comparison can't catch this (the cursor already moved past
 * the hole). So we reconcile against AUTHORITATIVE per-conversation state: the
 * server (`conversation.sync-summary`) returns each live conversation's newest
 * message_id; if that row is ABSENT locally, this device dropped the tail →
 * fetch the newest page via `messages.history` (canonical `messages` table,
 * gap-immune) and upsert it. The recovered rows then flow through the normal
 * read path — the user sees + reads them, the read cursor advances, and the
 * server unread + the phantom badge clear AT THE SOURCE (no badge masking).
 *
 * Runs in bulk on every WS (re)connect (cold boot + reconnect), so it also
 * covers conversations the user never opens — one cheap round-trip for all of
 * them, and it only fetches the ones that actually diverged. This replaces the
 * blunt "fetch the newest page on every conversation open" approach.
 */

import { acceptanceStatusOf } from "@/data/sql/acceptedMember";
import { logger } from "@/infrastructure/logger";
import type { JobScope } from "@/infrastructure/infraLifetime";
import { departureSigningRequest } from "@/core/use-cases/groupState/departureSigning";
import { endExceptionsOfLeftMember } from "@/data/repositories/ConversationPrivacyExceptionRepository";
import { recordMembersStated } from "@/data/repositories/ParticipantRoomRepositories";
import { authStore } from "@/state/stores/authStore";
import type { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { fetchHistoryPage } from "./messageHistory";
import { isNotAParticipantRefusal } from "./notAParticipant";
import { refusesServerOpForDeviceOnly } from "./deviceOnlyConversation";

type Infra = ReturnType<typeof getLocalFirstInfra>;

interface SummaryEntry {
  conversation_id: string;
  latest_message_id: string;
}

/**
 * One group's membership as the summary read it: the highest conversation seq among the
 * participant rows the caller may hold (`members_seq`), the same set
 * `conversation.participants-snapshot` serves it. A device whose own highest is lower missed a
 * membership event — the events stream can drop one while the cursor passes it.
 */
interface MembershipSeqEntry {
  conversation_id: string;
  members_seq: number;
}

interface SummaryAnswer {
  conversations?: SummaryEntry[];
  /** Absent from an older server: no membership is compared. */
  membership_seqs?: MembershipSeqEntry[];
}

/**
 * The server's AUTHORITATIVE view of the caller's live conversations: one entry
 * per conversation the server has an active, ACCEPTED, non-deleted participant
 * row for, with that conversation's newest message id. This is the same source
 * both reconcile passes below key off — messages against `latest_message_id`,
 * read-state against the membership set itself.
 */
async function fetchSyncSummary(infra: Infra): Promise<SummaryEntry[]> {
  return (await fetchSyncSummaryAnswer(infra)).conversations ?? [];
}

async function fetchSyncSummaryAnswer(infra: Infra): Promise<SummaryAnswer> {
  const result = await infra.rpc.invoke<Record<string, never>, SummaryAnswer>(
    "conversation.sync-summary",
    {},
  );
  return result ?? {};
}

/**
 * The server's RAW active-membership set: every conversation_id where
 * the caller has a participant row with `left_at IS NULL` — the canonical
 * IsParticipant predicate, unfiltered. UNLIKE fetchSyncSummary this does NOT drop
 * empty conversations or PENDING invites, so it is safe to reconcile membership
 * against (evicting a local row not covered here). Backed by the
 * conversation.membership-snapshot function.
 */
async function fetchMembershipSnapshot(infra: Infra): Promise<Set<string>> {
  const result = await infra.rpc.invoke<Record<string, never>, { conversation_ids?: string[] }>(
    "conversation.membership-snapshot",
    {},
  );
  return new Set(result?.conversation_ids ?? []);
}

/**
 * One reconcile pass: ask the server for each conversation's newest message id,
 * and for any we don't hold locally, fetch + upsert that conversation's newest
 * page. Returns the number of conversations recovered.
 */
export async function reconcileConversations(infra: Infra): Promise<number> {
  const answer = await fetchSyncSummaryAnswer(infra);
  const convs = answer.conversations ?? [];
  let recovered = 0;

  for (const c of convs) {
    if (!c.conversation_id || !c.latest_message_id) continue;
    // Presence check on the AUTHORITATIVE latest id — this is what catches a
    // silently-dropped tail (a cursor-based check would miss it). Cheap existence
    // probe, no decrypt.
    const have = await infra.db.get<{ n: number }>(
      `SELECT 1 AS n FROM messages WHERE message_id = ? LIMIT 1`,
      [c.latest_message_id],
    );
    if (have) continue; // tail present → nothing to reconcile

    try {
      // The newest page, and the interval it covers: it reaches the
      // tip, so it joins the range the sync holds instead of sitting above it.
      const applied = await fetchHistoryPage(infra, c.conversation_id, { kind: "newest" });
      if (applied > 0) recovered += 1;
    } catch (err) {
      // Best-effort — the next reconnect retries. Never surface.
      logger.warn("conversation.reconcile_fetch_failed", {
        conversationId: c.conversation_id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (recovered > 0) {
    logger.info("conversation.reconcile_recovered", { checked: convs.length, recovered });
  }
  await reconcileMissedMemberships(infra, answer.membership_seqs);
  return recovered;
}

/**
 * A MEMBERSHIP EVENT THIS DEVICE NEVER APPLIED: the group's highest membership seq on the
 * server is above every participant row this device holds of it — a departure dropped by the
 * events stream while the cursor passed it, which nothing else ever repairs. That one group is
 * read whole (`reconcileConversationParticipants`, a leader read) and converged. Equal or lower
 * is nothing: a device ahead of a lagging follower, or holding rows the server serves it no more,
 * is not behind. A group this device holds no row of is the snapshot's to bring.
 */
/**
 * The summary's seq each group was last read whole at, in this process: a group whose highest
 * row this device cannot hold (a vanished account's row the converge does not write) is read
 * once per seq, never on every connect.
 */
const membershipReadAt = new Map<string, number>();

async function reconcileMissedMemberships(
  infra: Infra,
  entries: MembershipSeqEntry[] | undefined,
): Promise<number> {
  if (!Array.isArray(entries)) return 0;
  let behind = 0;
  for (const e of entries) {
    if (!e?.conversation_id || typeof e.members_seq !== "number") continue;
    // The highest this device holds: a row's seq, or the seq a whole list was read at
    // (`members_stated_seq`) — a vanished member's row the converge cannot write is still read.
    // MUTATION: the rows alone — a group with a vanished member is read whole on every start.
    const local = await infra.db.get<{ held: number; seq: number | null }>(
      `SELECT 1 AS held,
              MAX(COALESCE((SELECT MAX(p.server_seq) FROM conversation_participants p
                             WHERE p.conversation_id = c.conversation_id), 0),
                  COALESCE(c.members_stated_seq, 0)) AS seq
         FROM conversations c WHERE c.conversation_id = ?`,
      [e.conversation_id],
    );
    if (!local) continue;
    // MUTATION: `!==` — every group a lagging follower answers for is read whole on each connect.
    if (e.members_seq <= (local.seq ?? 0)) continue;
    if (membershipReadAt.get(e.conversation_id) === e.members_seq) continue;
    behind += 1;
    try {
      await reconcileConversationParticipants(infra, e.conversation_id);
      membershipReadAt.set(e.conversation_id, e.members_seq);
    } catch (err) {
      logger.warn("conversation.membership_behind_reconcile_failed", {
        conversationId: e.conversation_id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (behind > 0)
    logger.info("conversation.membership_behind", { checked: entries.length, behind });
  return behind;
}

/**
 * Read-state reconcile.
 *
 * The server computes each user's unread count (and the iOS APS badge) from
 * `conversation_participants.last_read_message_id` — the read cursor. When that
 * column is NULL server-side, the server counts EVERY incoming message unread
 * for that conversation, so the push badge over-counts (a single real unread
 * shows as hundreds). A cursor goes/stays NULL server-side whenever a
 * `receipt.cursor.update` never reached the server: reads made while offline,
 * a write dropped before the outbox flushed, or an account whose cursors were
 * established before the cursor-op existed. The local DB, meanwhile, holds the
 * true read position (markAsRead writes it locally first).
 *
 * This closes the gap AT THE SOURCE: on the first connect of the session we
 * re-enqueue `receipt.cursor.update` for the conversations that hold a local
 * read cursor. The server-side handler is monotonic + idempotent, so a cursor
 * it already knows is a cheap no-op; a cursor it is missing gets populated, and
 * its unread count (+ the next push badge) becomes correct. Once server + local
 * agree, ongoing markAsRead keeps them in lockstep — this is a one-time
 * catch-up, not a per-reconnect resend.
 *
 * CRITICAL: the set of conversations is taken from the SERVER's authoritative
 * participant view (`conversation.sync-summary`), NOT the local
 * `conversation_participants` table — the same source reconcileConversations
 * keys off. The local table can hold rows the server no longer agrees with: a
 * group/room the user left or was removed from where the local `left_at` was
 * never set, or a room the user has no server participant row for (they joined
 * the parent group after the room existed). Re-sending a cursor for any of those
 * is authoritatively rejected AUTH_FORBIDDEN "not a participant" AND that
 * conversation does not count toward the user's badge anyway — so the send is
 * pure noise. Intersecting the server's membership set with the local read
 * cursors sends a cursor ONLY where the server will accept it and where it
 * actually moves the badge. (The divergent local rows themselves are a separate
 * membership-sync concern; this pass correctly ignores them rather than poking
 * the server with doomed writes.)
 *
 * The outbox owns delivery + retry (INSERT OR IGNORE dedupes against rows still
 * queued; the flusher sends them on the same WS). Runs once per session because
 * that is all the backlog catch-up needs; re-running after the outbox prunes the
 * synced rows would re-send cursors the server already holds.
 */
export async function reconcileReadState(infra: Infra): Promise<number> {
  const userId = authStore.getState().userId;
  if (!userId) return 0;

  // Authoritative membership set (server-side participant rows: active, ACCEPTED,
  // not deleted). Only these can accept a cursor and only these count toward the
  // badge.
  const summary = await fetchSyncSummary(infra);
  if (summary.length === 0) return 0;
  const serverConvIds = new Set(summary.map(c => c.conversation_id));

  // Every local read cursor. Intersect with the server set below — a local row
  // the server does not list is a stale/divergent membership we must not re-send.
  const localCursors = await infra.db.getAll<{
    conversation_id: string;
    last_read_message_id: string;
  }>(
    `SELECT conversation_id, last_read_message_id
       FROM conversation_participants
      WHERE user_id = ? AND last_read_message_id IS NOT NULL`,
    [userId],
  );
  const pending = localCursors.filter(r => serverConvIds.has(r.conversation_id));
  if (pending.length === 0) return 0;

  const timestamp = new Date().toISOString();
  let enqueued = 0;
  await infra.db.runInTransaction(async tx => {
    for (const r of pending) {
      await infra.outboxRepo.enqueue(tx, {
        op: "receipt.cursor.update",
        idempotency_key: `${r.conversation_id}:${userId}:cursor:${r.last_read_message_id}`,
        conversation_id: r.conversation_id,
        payload: {
          conversation_id: r.conversation_id,
          user_id: userId,
          last_read_message_id: r.last_read_message_id,
          timestamp,
        },
      });
      enqueued += 1;
    }
  });

  logger.info("conversation.read_state_reconciled", { cursors: enqueued });
  return enqueued;
}

/**
 * Membership reconcile.
 *
 * The local conversation_participants table can hold rows with `left_at IS NULL`
 * for conversations the SERVER no longer considers the user a member of — a
 * group/room left or removed where the apply handler never set the local
 * `left_at`, or a conversation deleted server-side whose local row was never
 * tombstoned. These "phantom" memberships make the chat list show conversations
 * the user is not in, miscount membership-gated features (tier group limits),
 * and drive wasted work + the boot "cannot decrypt active key — waiting for
 * admin" flood (the key-share loop iterates groups the user is not in).
 *
 * Fix: converge local membership to the server's authoritative set on connect.
 * The set is the RAW IsParticipant predicate (`left_at IS NULL`) from
 * conversation.membership-snapshot — NOT sync-summary, whose ACCEPTED-only +
 * non-deleted + drop-empty filters would wrongly evict legitimate rows (a PENDING
 * invite has `left_at IS NULL` on the server and IS in this set, so it is KEPT).
 *
 * Rooms follow their PARENT GROUP (the room-membership invariant): a room
 * (CHANNEL) is kept if its `group_rooms.parent_group_id` is in the server set —
 * so a room the user has no OWN server row for (joined the group after the room
 * existed) is NOT wrongly evicted, while a room whose parent group the user left
 * is dropped alongside the group.
 *
 * ONLY SERVER CONVERSATIONS: both queries below carry `seq_domain = 'server'`. A DM, a
 * private group and a room of one are on devices only, absent from the server's set by
 * construction, and would all read as stale: this must never evict them if re-enabled.
 *
 * Any local active row the server does not acknowledge (directly, or via parent
 * for a room) gets `left_at` set locally. Once per session — a cleanup catch-up,
 * not a per-reconnect pass. SAFETY: never mass-evict on an empty server set (a
 * server hiccup returning zero must not wipe the local list); a genuinely
 * membership-less account has ~no local rows anyway.
 */
export async function reconcileMembership(infra: Infra): Promise<number> {
  const userId = authStore.getState().userId;
  if (!userId) return 0;

  const serverIds = await fetchMembershipSnapshot(infra);
  if (serverIds.size === 0) return 0; // never mass-evict on an empty/failed set

  // ── Converge the SERVER to the LOCAL deleted/left truth (push-badge over-count) ──
  // The INVERSE of the stale-eviction below. A conversation the LOCAL device has
  // deleted (`c.deleted_at`) or left (`cp.left_at`) but the SERVER still lists as an
  // active participation (present in `serverIds`, which is `left_at IS NULL`) means a
  // delete/leave that never converged server-side:
  //   • a vanish-purge orphaned-DM local delete (reconcilePurgedUsers Pass 3 is
  //     local-only by design — the peer's account is gone), or
  //   • a manual delete/leave whose outbox op was dropped (e.g. a degraded gateway).
  // The server keeps this user an active participant → server-side UnreadCountForUser
  // counts the conversation's unread → an inflated, NEVER-clearing APS push badge
  // ("icon says 34, chat says 1"). The local getTotalUnreadCount is already correct
  // (it filters deleted_at / left_at); only the server-computed push badge diverges.
  //
  // Fix at the root: re-enqueue the SAME converge op the delete/leave use cases send
  // (deleteConversation / leaveOrDeleteGroup), idempotency-keyed off the LOCAL
  // tombstone so re-runs on every session dedupe (outbox INSERT OR IGNORE + the
  // server's own monotonic idempotency). The server then sets deleted_at + left_at →
  // UnreadCountForUser stops counting it → the badge drops and stays correct. Scoped
  // to DIRECT|GROUP (the only base-badge contributors; room unread rolls up via its
  // parent GROUP, so converging the parent covers it). Self-healing: covers the
  // vanish-purge gap, a dropped delete/leave, and any future divergence.
  try {
    const gone = await infra.db.getAll<{
      conversation_id: string;
      conversation_type: string;
      created_by: string | null;
      deleted_at: string | null;
      local_left_at: string | null;
    }>(
      `SELECT c.conversation_id AS conversation_id,
              c.conversation_type AS conversation_type,
              c.created_by AS created_by,
              c.deleted_at AS deleted_at,
              cp.left_at AS local_left_at
         FROM conversations c
         JOIN conversation_participants cp
           ON cp.conversation_id = c.conversation_id AND cp.user_id = ?
        WHERE c.conversation_type IN ('DIRECT', 'GROUP')
          -- Only a conversation the SERVER holds: a DM or a private group (seq_domain
          -- 'author') has no server participation to converge to.
          AND c.seq_domain = 'server'
          AND (c.deleted_at IS NOT NULL OR c.status = 'DELETED' OR cp.left_at IS NOT NULL)
          -- A leave still on its way is not a lost one: an
          -- ownership transfer waiting on its promotion has already written the
          -- successor as owner and this user as left, and a converge sent now
          -- would be the OWNER's self-leave, which the server refuses.
          AND NOT EXISTS (
            SELECT 1 FROM outbox o
             WHERE o.conversation_id = c.conversation_id AND o.user_id = ?
               AND o.status IN ('PENDING', 'INFLIGHT')
               AND o.op IN ('participant.remove', 'conversation.delete',
                            'conversation.transfer-owner', 'block.group'))`,
      [userId, userId],
    );
    const toConverge = gone.filter(r => serverIds.has(r.conversation_id));
    if (toConverge.length > 0) {
      await infra.db.runInTransaction(async tx => {
        for (const r of toConverge) {
          // DIRECT delete is mutual/global; GROUP owner delete is global — both go
          // through conversation.delete (server sets deleted_at + every member's
          // left_at). A GROUP the user merely LEFT (not the creator) goes through
          // participant.remove (self-leave → server fans out participant.removed).
          const isDelete =
            r.conversation_type === "DIRECT" ||
            (r.conversation_type === "GROUP" && r.created_by === userId && r.deleted_at !== null);
          if (isDelete) {
            const deletedAt = r.deleted_at ?? r.local_left_at ?? new Date().toISOString();
            await infra.outboxRepo.enqueue(tx, {
              op: "conversation.delete",
              // Fixed key (matches deleteConversation) → INSERT OR IGNORE dedupes.
              idempotency_key: `${r.conversation_id}:delete`,
              conversation_id: r.conversation_id,
              payload: {
                conversation_id: r.conversation_id,
                user_id: userId,
                deleted_at: deletedAt,
              },
            });
          } else {
            // Key off the LOCAL left_at so re-runs across sessions dedupe on BOTH the
            // outbox and the server (whose participant-remove idempotency includes
            // removed_at). A missing local left_at (deleted_at-only non-owner group)
            // falls back to deleted_at — still stable per conversation.
            const removedAt = r.local_left_at ?? r.deleted_at ?? new Date().toISOString();
            await infra.outboxRepo.enqueue(tx, {
              op: "participant.remove",
              // Deterministic on purpose: removedAt is the server's, so a replay is the same leave.
              idempotency_key: `${r.conversation_id}:${userId}:leave:${removedAt}`,
              conversation_id: r.conversation_id,
              payload: {
                conversation_id: r.conversation_id,
                target_user_id: userId,
                removed_at: removedAt,
                // The same departure, signed as it is sent (departureSigning).
                ...departureSigningRequest(),
              },
            });
          }
        }
      });
      logger.info("conversation.server_deletions_reconciled", { converged: toConverge.length });
    }
  } catch (err) {
    logger.warn("conversation.server_deletions_reconcile_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const localRows = await infra.db.getAll<{
    conversation_id: string;
    conversation_type: string;
    parent_group_id: string | null;
  }>(
    `SELECT cp.conversation_id AS conversation_id,
            c.conversation_type AS conversation_type,
            (SELECT gr.parent_group_id FROM group_rooms gr
              WHERE gr.conversation_id = cp.conversation_id) AS parent_group_id
       FROM conversation_participants cp
       INNER JOIN conversations c ON c.conversation_id = cp.conversation_id
      WHERE cp.user_id = ? AND cp.left_at IS NULL
        -- The server's membership set lists server conversations only: a DM, a private
        -- group or a room of one (seq_domain 'author') is never in it, and must never be
        -- read as "stale" and evicted if this reconcile is re-enabled.
        AND c.seq_domain = 'server'`,
    [userId],
  );

  const stale = localRows.filter(r => {
    if (serverIds.has(r.conversation_id)) return false; // server acknowledges directly
    if (r.conversation_type === "CHANNEL") {
      // Room follows its parent group. If the parent cannot be resolved locally
      // (missing group_rooms link), KEEP it — never evict a room we cannot
      // classify. Otherwise evict only when the parent group is not a member either.
      return !!r.parent_group_id && !serverIds.has(r.parent_group_id);
    }
    return true; // top-level GROUP/DIRECT the server does not list → stale
  });
  if (stale.length === 0) return 0;

  const ts = new Date().toISOString();
  await infra.db.runInTransaction(async tx => {
    for (const r of stale) {
      await infra.participantRepo.markLeftLocal(r.conversation_id, userId, ts, tx);
      await endExceptionsOfLeftMember(tx, r.conversation_id, userId);
    }
  });
  // Refresh the chat list so the phantom conversations drop out.
  infra.emitter.emit("conversations_changed");

  logger.info("conversation.membership_reconciled", {
    checked: localRows.length,
    evicted: stale.length,
  });
  return stale.length;
}

interface ServerParticipant {
  participant_id: string;
  user_id: string;
  role: "OWNER" | "ADMIN" | "MEMBER";
  acceptance_status: "ACCEPTED" | "PENDING" | "DECLINED";
  joined_at: string;
  left_at: string | null;
  invited_by: string | null;
  requested_by: string | null;
  ghost_trail_exempt: number;
  server_seq: number | null;
}

/** The flag a participants snapshot states for one member; its absence is an error, not 0. */
function ghostTrailFlagOf(r: ServerParticipant): number {
  if (typeof r.ghost_trail_exempt !== "number") {
    throw new Error(
      `conversation.participants-snapshot listed ${r.user_id} without ghost_trail_exempt`,
    );
  }
  return r.ghost_trail_exempt;
}

/**
 * Authoritative per-conversation participant reconcile.
 *
 * The outbox compensation path (useOutboxFailureHandler) calls this when an
 * optimistic participant mutation (participant.remove / .promote / .demote /
 * .add, join-request.approve, message-request.accept, conversation.transfer-owner)
 * died PERMANENTLY in the outbox — a business rejection or retry exhaustion. That
 * op never took effect server-side, so the local row it optimistically wrote
 * (e.g. a target marked "left") now diverges from the server with nothing to
 * heal it.
 *
 * We converge the conversation's ENTIRE local participant set to the server's
 * authoritative snapshot: overwrite each server row verbatim (server_seq did NOT
 * advance, so the normal seq-gated apply path would keep the stale value — this
 * is a deliberate authoritative overwrite, correct because the op is dead), and
 * mark-left any LOCAL active participant the server has no row for at all (an
 * optimistic add that never synced).
 *
 * Reads the snapshot at leader consistency server-side (never a lagging follower)
 * so it cannot evict a legitimate member. Fires only on a rare terminal failure —
 * cost is irrelevant. NEVER mass-evicts on an empty/failed snapshot (a
 * conversation always has ≥1 server participant; empty = anomaly → abort).
 */
export async function reconcileConversationParticipants(
  infra: Infra,
  conversationId: string,
): Promise<void> {
  if (!conversationId) return;
  // A conversation on devices only has no server participants to converge to: the snapshot
  // would answer "not a participant" and the convergence below would take the member out of
  // their own group. Nothing is asked and no row is touched.
  if (
    await refusesServerOpForDeviceOnly(
      () => infra.db,
      "conversation.participants-snapshot",
      conversationId,
    )
  ) {
    return;
  }

  // This account's own row as it stood before the question: a refusal that
  // says it is not in the conversation converges only a row nothing has
  // re-admitted since (a re-add applied meanwhile carries a newer seq).
  const selfUserId = authStore.getState().userId;
  const ownBefore = selfUserId
    ? await infra.participantRepo.findFresh(conversationId, selfUserId)
    : null;

  let result: {
    participants?: ServerParticipant[];
    created_by?: string | null;
    owner_seq?: number | null;
  };
  try {
    result = await infra.rpc.invoke<
      { conversation_id: string },
      { participants?: ServerParticipant[]; created_by?: string | null; owner_seq?: number | null }
    >("conversation.participants-snapshot", { conversation_id: conversationId });
  } catch (err) {
    if (isNotAParticipantRefusal(err) && selfUserId && ownBefore) {
      await convergeRefusedMembership(infra, conversationId, selfUserId, ownBefore.server_seq);
      return;
    }
    // AUTH_FORBIDDEN without the reason is an older server's word for the same
    // refusal, or another AUTH_FORBIDDEN: nothing for THIS reconcile to
    // converge, and nothing to evict on (a room this account holds through its
    // group has no own row on the server). Any other error propagates.
    if ((err as { code?: string })?.code === "AUTH_FORBIDDEN") {
      logger.info("conversation.participants_reconcile_not_member", { conversationId });
      return;
    }
    throw err;
  }

  const serverRows = result?.participants ?? [];
  if (serverRows.length === 0) {
    // Anomalous (an active conversation always has server participants). Do NOT
    // mass-evict — a server hiccup returning zero must never wipe local rows.
    logger.warn("conversation.participants_reconcile_empty", { conversationId });
    return;
  }

  const serverUserIds = new Set(serverRows.map(r => r.user_id));
  // Snapshot local active membership BEFORE writing, to find rows the server has
  // no participant for at all (optimistic adds that never synced).
  const localActive = await infra.participantRepo.listActive(conversationId);
  const toEvict = localActive.filter(r => !serverUserIds.has(r.user_id));
  // THE OWNER IS RESTORED WITH THE PARTICIPANTS. Ownership is
  // held twice here — `created_by` and the OWNER role — and a refused transfer
  // wrote both. Restoring only the roles left the owner reading as a member, so
  // their next leave went out as a member's and left the group without its
  // owner. Absent is not an owner: logged, and nothing is written.
  const serverOwner =
    typeof result?.created_by === "string" && result.created_by !== "" ? result.created_by : null;
  if (serverOwner === null) {
    logger.warn("conversation.participants_reconcile_no_owner", { conversationId });
  }

  const ts = new Date().toISOString();
  // Read in the transaction, on the write connection: the read connection lags, and a stale owner that happened to match the server's would skip
  // the very restore this exists for.
  let ownerRestored = false;
  await infra.db.runInTransaction(async tx => {
    for (const r of serverRows) {
      await infra.participantRepo.reconcileFromServer(
        {
          participant_id: r.participant_id,
          conversation_id: conversationId,
          user_id: r.user_id,
          role: r.role,
          // The snapshot's Go string says a NULL status as ''.
          acceptance_status: acceptanceStatusOf(r.acceptance_status),
          joined_at: r.joined_at,
          left_at: r.left_at,
          invited_by: r.invited_by,
          requested_by: r.requested_by,
          // The row is overwritten verbatim, so it owes the flag too.
          // A snapshot from a server that does not say it is not one to write
          // as "nobody lifted Ghost Trail".
          ghost_trail_exempt: ghostTrailFlagOf(r),
          server_seq: r.server_seq,
        },
        tx,
      );
    }
    for (const r of toEvict) {
      await infra.participantRepo.markLeftLocal(conversationId, r.user_id, ts, tx);
      await endExceptionsOfLeftMember(tx, conversationId, r.user_id);
    }
    // The whole list at the topic's seq then: an older event seats nobody it left out.
    // MUTATION: not recorded — a replayed approval seats a member this list just closed.
    if (typeof result?.owner_seq === "number") {
      await recordMembersStated(tx, conversationId, result.owner_seq);
    }
    const localOwner = (await infra.conversationRepo.findById(conversationId, tx))?.created_by;
    if (serverOwner !== null && serverOwner !== localOwner) {
      // The server's word at its read, on the conversation axis (owner_seq: the
      // topic's seq then): a hand-over this device applied since the read is
      // newer, and stands.
      if (typeof result.owner_seq !== "number") {
        throw new Error("conversation.participants-snapshot answered an owner with no owner_seq");
      }
      ownerRestored = await infra.conversationRepo.updateOwnerLocal(
        conversationId,
        serverOwner,
        result.owner_seq,
        tx,
      );
    }
  });
  infra.emitter.emit("conversations_changed", { conversationId });

  logger.info("conversation.participants_reconciled", {
    conversationId,
    serverRows: serverRows.length,
    evicted: toEvict.length,
    ownerRestored,
  });
}

/**
 * The server said this account is not a participant of a conversation this
 * device still holds as its own: the departure that ended it never
 * reached this device. Converged as the outbox converges a member write the
 * server refused for the same reason (`handleNotAParticipant`): this account's
 * row is marked left — `left_at` only, no seq, so a genuine re-add later wins
 * by its seq and the conversation returns — and its exceptions end.
 *
 * A GROUP only. A room (CHANNEL) is held through its parent group's membership
 * and has no participant row of its own on the server, so its refusal says
 * nothing about this account; its group answers for it. And only the row the
 * question was asked about: one whose seq moved since (a re-admission applied
 * meanwhile) or that already left is left alone.
 */
async function convergeRefusedMembership(
  infra: Infra,
  conversationId: string,
  selfUserId: string,
  serverSeqBefore: number | null,
): Promise<void> {
  // Held here too, for a caller that reaches this without the reconcile above.
  if (
    await refusesServerOpForDeviceOnly(
      () => infra.db,
      "conversation.participants-snapshot",
      conversationId,
    )
  ) {
    return;
  }
  const converged = await infra.db.runInTransaction(async tx => {
    const conversation = await infra.conversationRepo.findById(conversationId, tx);
    if (conversation?.conversation_type !== "GROUP") return "not-a-group" as const;
    const own = await infra.participantRepo.find(conversationId, selfUserId, tx);
    if (!own || own.left_at !== null) return "already-left" as const;
    if (own.server_seq !== serverSeqBefore) return "moved" as const;
    await infra.participantRepo.markLeftLocal(
      conversationId,
      selfUserId,
      new Date().toISOString(),
      tx,
    );
    await endExceptionsOfLeftMember(tx, conversationId, selfUserId);
    return "left" as const;
  });
  if (converged === "left") infra.emitter.emit("conversations_changed", { conversationId });
  logger.info("conversation.participants_reconcile_not_member", {
    conversationId,
    converged,
  });
}

interface RpcLifecycle {
  onStateChange: (handler: (state: string) => void) => () => void;
  getConnectionState: () => string;
}

/**
 * Wire the reconcile to WS lifecycle: run once per transition into "connected"
 * (cold boot + every reconnect — a reconnect is a fresh gateway client, so the
 * world may have changed while we were away). Throttled so a flapping connection
 * doesn't hammer it. Wired once from CompositionRoot; NOT a render-path read.
 *
 * `getInfra` is a lazy getter (CompositionRoot passes its own getLocalFirstInfra)
 * so the assembled infra is read at run time — by the time the WS reaches
 * "connected" bootstrap is done — without a static import cycle.
 */
export function wireConversationReconcile(
  rpc: RpcLifecycle,
  getInfra: () => Infra,
  /** This device is a device of its account; nothing here is served to one that is not. */
  isMember: () => boolean,
  /**
   * Fires when this device becomes a member while connected: the connect that
   * would have reconciled already passed while it was refused.
   */
  onAdmitted: (listener: () => void) => () => void,
  /** The stack's jobs: shutdown waits for these before it closes the database. */
  jobs: JobScope,
): () => void {
  const THROTTLE_MS = 30_000;
  let last = rpc.getConnectionState();
  let lastRunAt = 0;
  // NOTE: the read-state catch-up (reconcileReadState) is deliberately NOT wired
  // here. It reads the LOCAL read cursors, which on a fresh device do not exist
  // yet at "connected" — they are rebuilt by the sync replay that follows. Running
  // it on the bare connect found zero cursors, sent nothing, and latched, so the
  // client→server direction stayed dead for the whole session on every fresh
  // install / re-import. It now runs from the SyncEngine's `onSettled` (see
  // CompositionRoot), i.e. against SETTLED state, and only latches on a run that
  // actually enqueued something.
  // let didMembership = false; // DISABLED with the reconcileMembership call below

  const run = () => {
    if (!isMember()) return;
    const now = Date.now();
    if (now - lastRunAt < THROTTLE_MS) return;
    lastRunAt = now;
    let infra: Infra;
    try {
      infra = getInfra();
    } catch {
      return; // infra not ready yet — the next connect retries
    }
    jobs.run(
      "conversation.reconcile",
      () => reconcileConversations(infra),
      err => {
        logger.warn("conversation.reconcile_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      },
    );
    // reconcileMembership is DISABLED while conversation-membership-snapshot stays
    // deleted. Calling it just fails the RPC
    // on every connect (function_invoke failed → membership_reconcile_failed warn)
    // and wastes a round-trip, because didMembership only latches on success. The
    // converge CODE below is kept intact for when the reconcile is redesigned with
    // an identity guard (JWT-subject == authStore.userId) + provenance; re-enable
    // this call only then.
    // if (!didMembership) {
    //   reconcileMembership(infra)
    //     .then(() => {
    //       didMembership = true; // latch only on success; a failed run retries next connect
    //     })
    //     .catch(err => {
    //       logger.warn("conversation.membership_reconcile_failed", {
    //         error: err instanceof Error ? err.message : String(err),
    //       });
    //     });
    // }
  };

  if (last === "connected") run();
  const offAdmitted = onAdmitted(() => {
    if (last === "connected") run();
  });
  const offState = rpc.onStateChange(state => {
    const entered = state === "connected" && last !== "connected";
    last = state;
    if (entered) run();
  });
  return () => {
    offAdmitted();
    offState();
  };
}
