/**
 * useConversation — local-first wrapper.
 * Single conversation + participants from local DB. Subscribes to
 * `conversation_meta_changed:{id}` and `participants_changed:{id}`.
 */

import type { Conversation, User } from "@/db/types";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useInfraTick } from "./useInfraReactivity";
import { canManageGroup, subscriptionService } from "@/features/subscription";
import { deleteConversation as deleteConversationUseCase } from "@/core/use-cases/conversations";
import { updateConversation as updateConversationUseCase } from "@/core/use-cases/conversations/updateConversation";
import { generateUUID } from "@/shared/uuid";
import { freshReader } from "@/infrastructure/sync/deviceOnlyConversation";
import { isPrivateGroupIn } from "@/core/use-cases/groups/privateGroup";
import { groupFlowsOf } from "@/core/use-cases/groups/groupFlowsRuntime";
import { cancelPrivateInvitation } from "@/core/use-cases/groups/privateGroupFlows";
import type { ParticipantRole } from "@/core/use-cases/messages/deleteMessage";

async function forgetAttachmentsForConversation(conversationId: string): Promise<void> {
  const mod = await import("@/core/use-cases/attachments/forgetAttachments");
  return mod.forgetAttachmentsForConversation(conversationId);
}

interface UseConversationOptions {
  conversationId: string;
  userId: string;
  enableRealtime?: boolean;
}

interface UseConversationReturn {
  conversation: Conversation | null;
  participants: User[];
  pendingUsers: User[];
  participantRoles: Map<string, "OWNER" | "ADMIN" | "MEMBER">;
  loading: boolean;
  error: Error | null;
  updateConversation: (updates: Partial<Conversation>) => Promise<void>;
  deleteConversation: () => Promise<void>;
  cancelInvitation: (userId: string) => Promise<void>;
  refresh: () => Promise<void>;
}

interface JoinedRow {
  conversation_id: string;
  conversation_type: string;
  conversation_status: string | null;
  name: string | null;
  description: string | null;
  avatar_url: string | null;
  created_by: string;
  max_participants: number | null;
  created_at: string;
  updated_at: string;
  last_message_at: string | null;
  encryption_version: number;
  settings: string | null;
  is_public: number | null;
  slug: string | null;
  public_avatar_cid: string | null;
  public_description: string | null;
  join_allowed_tiers: string | null;
  screenshot_block_enabled: number | string | null;
  member_list_hidden: number | string | null;
  background_id: string | null;
  user_id: string | null;
  username: string | null;
  display_name: string | null;
  bio: string | null;
  profile_picture_url: string | null;
  avatar_encryption_key: string | null;
  user_created_at: string | null;
  user_updated_at: string | null;
  last_seen: string | null;
  is_active: number | null;
  status: string | null;
  ghost_trail_enabled: number | null;
  /** NULL when the row holds a profile; the named reason otherwise. */
  profile_state: string | null;
  profile_version: number | null;
  profile_tier: number | null;
  handle_verified_for: string | null;
  /** This member lifted Ghost Trail for THIS conversation. */
  ghost_trail_exempt: number | null;
  user_screenshot_block_enabled: number | null;
  acceptance_status: string | null;
  role: string | null;
  invited_by: string | null;
  requested_by: string | null;
  // The participant's canonical user_id from conversation_participants — ALWAYS
  // present for a real participant row, even when the users-table profile hasn't
  // synced yet (the LEFT JOIN then leaves every `u.*` column NULL). This is the
  // identity we track so an arriving profile can trigger a header re-resolve.
  participant_user_id: string | null;
}

const nowIso = () => new Date().toISOString();

/** Every field of the two participants is the same value. */
function sameParticipant(a: User, b: User): boolean {
  const fieldsOfA = Object.keys(a) as (keyof User)[];
  if (fieldsOfA.length !== Object.keys(b).length) return false;
  return fieldsOfA.every(field => Object.hasOwn(b, field) && Object.is(a[field], b[field]));
}

/**
 * `next`, keeping from `previous` what shows the same: each participant whose
 * every field is equal stays the same object, and the list stays the same list
 * when every member is the same object in the same place. Every message row
 * takes the participants, and a load (a read receipt, a presence or profile
 * change) building a new list of new objects drew every row again.
 */
function keepParticipants(previous: User[], next: User[]): User[] {
  const byId = new Map(previous.map(user => [user.user_id, user]));
  let unchanged = previous.length === next.length;
  const kept = next.map((user, index) => {
    const held = byId.get(user.user_id);
    const keep = held && sameParticipant(held, user) ? held : user;
    if (keep !== previous[index]) unchanged = false;
    return keep;
  });
  return unchanged ? previous : kept;
}

/** `next`, or `previous` when it holds the same role for the same members. */
function keepRoles(
  previous: Map<string, ParticipantRole>,
  next: Map<string, ParticipantRole>,
): Map<string, ParticipantRole> {
  if (previous.size !== next.size) return next;
  for (const [memberId, role] of next) if (previous.get(memberId) !== role) return next;
  return previous;
}

/**
 * Warm header cache — module-level, per (account, conversation). Holds the last
 * loaded conversation + participants snapshot so RE-OPENING a chat paints its
 * header (title, avatar, member/online subtitle) on the FIRST render instead of
 * flashing the empty "" title / "E2EE Encrypted" default / blank avatar while
 * the JOIN query resolves. Same instant-open model + honesty invariants as the
 * message window cache in useMessages.ts:
 *   - WRITE-ONLY from the canonical load() — a snapshot of DB-derived state.
 *   - READ ONLY as the initial seed; load() always re-runs and reconciles, so
 *     any staleness self-corrects within one query (the drift safety net).
 *   - Account-scoped key; never cached under an anonymous/pre-auth userId.
 *   - Cleared on logout via clearConversationHeaderCache().
 */
interface ConversationHeaderSnapshot {
  conversation: Conversation;
  participants: User[];
  pendingUsers: User[];
  participantRoles: Map<string, "OWNER" | "ADMIN" | "MEMBER">;
}
const headerCache = new Map<string, ConversationHeaderSnapshot>();
const HEADER_CACHE_MAX = 30;

function headerCacheKey(userId: string | undefined, conversationId: string): string {
  return `${userId ?? "_"}:${conversationId}`;
}

function readHeaderCache(
  userId: string | undefined,
  conversationId: string,
): ConversationHeaderSnapshot | undefined {
  // Never serve a snapshot under an anonymous/pre-auth key — such an entry could
  // have been written by any account that mounted before auth resolved.
  if (!userId) return undefined;
  return headerCache.get(headerCacheKey(userId, conversationId));
}

function writeHeaderCache(
  userId: string | undefined,
  conversationId: string,
  snap: ConversationHeaderSnapshot,
): void {
  if (!userId) return; // never cache under an anonymous/pre-auth key
  const key = headerCacheKey(userId, conversationId);
  if (!headerCache.has(key) && headerCache.size >= HEADER_CACHE_MAX) {
    const oldest = headerCache.keys().next().value; // Map preserves insertion order
    if (oldest !== undefined) headerCache.delete(oldest);
  }
  headerCache.set(key, snap);
}

function deleteHeaderCache(userId: string | undefined, conversationId: string): void {
  if (!userId) return;
  headerCache.delete(headerCacheKey(userId, conversationId));
}

/**
 * Clear the module-level conversation header cache. MUST be called on logout —
 * it holds another account's conversation names / avatars / participants and is
 * a JS-runtime singleton that survives infra shutdown.
 */
export function clearConversationHeaderCache(): void {
  headerCache.clear();
}

export function useConversation({
  conversationId,
  userId,
}: UseConversationOptions): UseConversationReturn {
  // Seed from the warm header cache so a re-opened chat paints its title/avatar/
  // subtitle on the first render instead of flashing empty title + "E2EE
  // Encrypted" + blank avatar while the JOIN query runs. load() reconciles.
  const [conversation, setConversation] = useState<Conversation | null>(
    () => readHeaderCache(userId, conversationId)?.conversation ?? null,
  );
  const [participants, setParticipants] = useState<User[]>(
    () => readHeaderCache(userId, conversationId)?.participants ?? [],
  );
  const [pendingUsers, setPendingUsers] = useState<User[]>(
    () => readHeaderCache(userId, conversationId)?.pendingUsers ?? [],
  );
  const [participantRoles, setParticipantRoles] = useState<
    Map<string, "OWNER" | "ADMIN" | "MEMBER">
  >(() => readHeaderCache(userId, conversationId)?.participantRoles ?? new Map());
  // Warm (cache hit) → not loading, so the header paints instantly; cold → loading.
  const [loading, setLoading] = useState(
    () => readHeaderCache(userId, conversationId) === undefined,
  );
  const [error, setError] = useState<Error | null>(null);
  const infraTick = useInfraTick();

  // Conversation/account switch within a still-mounted hook — re-seed
  // synchronously DURING render so the previous chat's header never paints in
  // the new one, and a warm hit paints instantly (mirrors useMessages).
  const headerSeedKeyRef = useRef<string>(headerCacheKey(userId, conversationId));
  const currentHeaderKey = headerCacheKey(userId, conversationId);
  if (headerSeedKeyRef.current !== currentHeaderKey) {
    headerSeedKeyRef.current = currentHeaderKey;
    const snap = readHeaderCache(userId, conversationId);
    setConversation(snap?.conversation ?? null);
    setParticipants(snap?.participants ?? []);
    setPendingUsers(snap?.pendingUsers ?? []);
    setParticipantRoles(snap?.participantRoles ?? new Map());
    setLoading(snap === undefined);
    setError(null); // a stale error from the previous conversation must not carry over
  }

  const load = useCallback(async () => {
    if (!conversationId) {
      setLoading(false);
      return;
    }
    let infra;
    try {
      infra = getLocalFirstInfra();
    } catch {
      return;
    }
    try {
      setError(null);
      const rows = await infra.db.getAll<JoinedRow>(
        `SELECT
          c.conversation_id,
          c.conversation_type,
          c.status as conversation_status,
          c.name,
          c.description,
          c.avatar_url,
          c.created_by,
          c.max_participants,
          c.created_at,
          c.updated_at,
          c.last_message_at,
          c.encryption_version,
          c.settings,
          c.is_public,
          c.slug,
          c.public_avatar_cid,
          c.public_description,
          c.join_allowed_tiers,
          COALESCE(c.screenshot_block_enabled, 0) as screenshot_block_enabled,
          COALESCE(c.member_list_hidden, 0) as member_list_hidden,
          c.background_id,
          u.user_id,
          u.username,
          u.display_name,
          u.bio,
          u.profile_picture_url,
          u.avatar_encryption_key,
          u.created_at as user_created_at,
          u.updated_at as user_updated_at,
          u.last_seen,
          u.is_active,
          u.status,
          u.ghost_trail_enabled,
          u.profile_state,
          u.profile_version,
          u.profile_tier,
          u.handle_verified_for,
          COALESCE(u.screenshot_block_enabled, 0) as user_screenshot_block_enabled,
          cp.acceptance_status,
          cp.role,
          cp.invited_by,
          cp.requested_by,
          cp.user_id as participant_user_id,
          -- A public group's exception reaches the participant row (the server's
          -- echo); a private group's reaches only the member's exception row
          -- (group.exempt), so either one lifts the hiding. A room
          -- asks for its group, the unit of the decision.
          CASE WHEN COALESCE(cp.ghost_trail_exempt, 0) = 1 OR EXISTS (
            SELECT 1 FROM conversation_privacy_exceptions pe
             WHERE pe.user_id = cp.user_id AND pe.ghost_trail_exempt = 1
               AND pe.conversation_id = COALESCE(
                 (SELECT parent_group_id FROM group_rooms WHERE conversation_id = c.conversation_id),
                 c.conversation_id)
          ) THEN 1 ELSE 0 END as ghost_trail_exempt
        FROM conversations c
        LEFT JOIN conversation_participants cp ON cp.conversation_id = c.conversation_id AND cp.left_at IS NULL
        LEFT JOIN users u ON u.user_id = cp.user_id
        WHERE c.conversation_id = ? AND c.deleted_at IS NULL
        ORDER BY cp.joined_at ASC`,
        [conversationId],
      );

      if (rows.length === 0) {
        deleteHeaderCache(userId, conversationId); // gone → don't seed a stale header next open
        setConversation(null);
        setParticipants([]);
        setPendingUsers([]);
        setParticipantRoles(new Map());
        return;
      }

      // Visibility primitive: if the current user is no longer an active
      // participant (they deleted the DM, or were removed from a group),
      // treat the conversation as missing. The JOIN with
      // `conversation_participants ... cp.left_at IS NULL` already filters
      // out their row, so a quick presence check on the result rows is
      // enough. This drives the existing navigate-away effect in ChatScreen
      // when, for example, a user re-opens a DM they cancelled.
      if (userId && !rows.some(r => r.user_id === userId)) {
        deleteHeaderCache(userId, conversationId); // no longer a participant → evict
        setConversation(null);
        setParticipants([]);
        setPendingUsers([]);
        setParticipantRoles(new Map());
        return;
      }

      const first = rows[0];
      const conv: Conversation = {
        conversation_id: first.conversation_id,
        conversation_type: first.conversation_type as "DIRECT" | "GROUP" | "CHANNEL",
        // status drives the PendingRequestSection gate in ChatScreen —
        // without this, `isPendingAsSender` is always false and the
        // sender can spam the recipient before acceptance.
        status: (first.conversation_status as Conversation["status"] | null) ?? undefined,
        name: first.name || undefined,
        description: first.description || undefined,
        avatar_url: first.avatar_url || undefined,
        created_by: first.created_by,
        max_participants: first.max_participants || undefined,
        created_at: first.created_at,
        updated_at: first.updated_at,
        last_message_at: first.last_message_at || undefined,
        encryption_version: first.encryption_version,
        settings: first.settings || undefined,
        is_public: first.is_public ?? 0,
        slug: first.slug || undefined,
        public_avatar_cid: first.public_avatar_cid || undefined,
        public_description: first.public_description || undefined,
        join_allowed_tiers: first.join_allowed_tiers ?? "",
        screenshot_block_enabled:
          first.screenshot_block_enabled === null || first.screenshot_block_enabled === undefined
            ? 0
            : Number(first.screenshot_block_enabled),
        member_list_hidden:
          first.member_list_hidden === null || first.member_list_hidden === undefined
            ? 0
            : Number(first.member_list_hidden),
        // NULL until an admin picks one; the renderer falls back
        // to the bundled default for null and for unknown ids alike.
        background_id: (first.background_id as string | null) ?? null,
      };
      setConversation(conv);

      const isGroup = conv.conversation_type === "GROUP";
      const pending: User[] = [];
      const accepted: User[] = [];
      const roles = new Map<string, "OWNER" | "ADMIN" | "MEMBER">();

      for (const row of rows) {
        if (row.user_id === null) continue;
        // ghost_trail_exempt widens the same way avatar_encryption_key does: it
        // is a property of this membership, not of the person, so it does not
        // belong on the global User type. Consumers of THIS list are looking at
        // participants of one conversation, which is exactly the scope in which
        // the flag means anything.
        const user: User & {
          avatar_encryption_key?: string | null;
          ghost_trail_exempt?: boolean;
        } = {
          user_id: row.user_id!,
          username: row.username!,
          display_name: row.display_name!,
          bio: row.bio || undefined,
          profile_picture_url: row.profile_picture_url || undefined,
          avatar_encryption_key: row.avatar_encryption_key,
          created_at: row.user_created_at!,
          updated_at: row.user_updated_at!,
          last_seen: row.last_seen || undefined,
          is_active: row.is_active === 1,
          status: (row.status || "OFFLINE") as "ONLINE" | "OFFLINE",
          ghost_trail_enabled: row.ghost_trail_enabled === 1,
          profile_state: row.profile_state,
          profile_version: row.profile_version,
          profile_tier: row.profile_tier,
          handle_verified_for: row.handle_verified_for,
          ghost_trail_exempt: row.ghost_trail_exempt === 1,
          screenshot_block_enabled: Number(row.user_screenshot_block_enabled ?? 0),
        };
        if (isGroup && row.acceptance_status === "PENDING") {
          // A PENDING group row is EITHER an invitation the owner/admin sent
          // (invited_by set, requested_by NULL) OR a self-initiated join request
          // (requested_by === user_id, invited_by NULL). Only the former is a
          // "Pending Invitation". A self-request is surfaced by the dedicated
          // Join Requests section (useMessageRequests: requested_by = user_id) —
          // it is NOT a group member and must NOT show as a pending invitation.
          // Without this filter the SAME row matched BOTH lists (the server
          // keeps invited_by/requested_by mutually exclusive; this mirrors that
          // invariant on the read side so a single row can appear in at most one
          // list).
          if (row.requested_by && row.requested_by === row.user_id) {
            continue; // join request — handled by the Join Requests section
          }
          pending.push(user);
        } else {
          accepted.push(user);
          if (row.role) roles.set(row.user_id!, row.role as "OWNER" | "ADMIN" | "MEMBER");
        }
      }

      setParticipants(previous => keepParticipants(previous, accepted));
      setPendingUsers(pending);
      setParticipantRoles(previous => keepRoles(previous, roles));

      // Track the FULL participant identity set from conversation_participants
      // (cp.user_id) — NOT just the profile-resolved `accepted` users. On a cold
      // deep-link open, a peer whose `users` row hasn't synced yet has a
      // participant row but a NULL profile join, so it's absent from `accepted`.
      // Capturing its id here is what lets the `users_changed` listener re-run
      // load() the instant that profile lands. (Without it the set is empty, the
      // arriving profile id never matches, and the header is stuck on the blank
      // avatar + "E2EE Encrypted" fallback forever — the chicken-and-egg.)
      const allParticipantIds = new Set(
        rows.map(r => r.participant_user_id).filter((id): id is string => Boolean(id)),
      );
      participantIdsRef.current = allParticipantIds;

      // Persist the snapshot so the NEXT open paints its header instantly —
      // but ONLY if the header can actually be rendered from it. For a DIRECT
      // chat whose peer profile hasn't resolved yet, caching the peerless
      // snapshot would re-seed the SAME broken header (no avatar + "E2EE
      // Encrypted") on the next open. Skip that write: load() re-runs on every
      // mount and self-heals via users_changed, and the complete snapshot is
      // written once the profile resolves. A previously-cached COMPLETE snapshot
      // is left intact to keep seeding correctly. Groups always cache (their
      // header is name+avatar, independent of per-member profile sync).
      const resolvedIds = new Set(accepted.map(u => u.user_id));
      const allResolved = [...allParticipantIds].every(id => resolvedIds.has(id));
      if (allResolved || conv.conversation_type !== "DIRECT") {
        writeHeaderCache(userId, conversationId, {
          conversation: conv,
          participants: accepted,
          pendingUsers: pending,
          participantRoles: roles,
        });
      }
    } catch (err) {
      setError(err as Error);
    } finally {
      setLoading(false);
    }
  }, [conversationId, userId]);

  // The participant id set the `users_changed` listener uses to decide whether a
  // global profile change concerns THIS conversation. Populated authoritatively
  // inside load() from conversation_participants (cp.user_id) — so it includes
  // peers whose profile hasn't synced yet, and an arriving profile for such a
  // peer still triggers a re-resolve (see the chicken-and-egg note in load()).
  const participantIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    void load();
    let infra;
    try {
      infra = getLocalFirstInfra();
    } catch {
      return;
    }
    const off1 = infra.emitter.on(`conversation_meta_changed:${conversationId}`, () => void load());
    const off2 = infra.emitter.on(`participants_changed:${conversationId}`, () => void load());
    // A participant's PROFILE row changing — e.g. a peer toggled Screenshot
    // Block or Ghost Trail, synced via `user.updated` → applySparseUpdate which
    // emits `users_changed` — must re-query so the open chat re-derives its
    // guards (screenshot block, incognito badge) LIVE without reopening.
    // Filtered to this conversation's participants to avoid re-querying on
    // unrelated global profile ticks.
    const off3 = infra.emitter.on(`users_changed`, (payload?: { userId?: string }) => {
      const uid = payload?.userId;
      if (!uid || participantIdsRef.current.has(uid)) void load();
    });
    return () => {
      off1();
      off2();
      off3();
    };
  }, [conversationId, load, infraTick]);

  const updateConversation = useCallback(
    async (updates: Partial<Conversation>) => {
      if (!conversationId) return;
      const infra = getLocalFirstInfra();

      // Tier soft-lock for groups
      if (conversation?.conversation_type === "GROUP") {
        try {
          const { tier } = await subscriptionService.resolveTier(userId);
          const memberCount = await infra.db.get<{ c: number }>(
            `SELECT COUNT(*) AS c FROM conversation_participants
             WHERE conversation_id = ? AND left_at IS NULL`,
            [conversationId],
          );
          const ownedCount = await infra.db.get<{ c: number }>(
            // GROUP-only + non-deleted. Without conversation_type='GROUP',
            // 1-on-1 DMs counted as "private groups" and tripped FREE users
            // into "over-limit" state on every group-management check.
            `SELECT COUNT(*) AS c FROM conversations
             WHERE created_by = ?
               AND conversation_type = 'GROUP'
               AND COALESCE(is_public, 0) = 0
               AND deleted_at IS NULL`,
            [userId],
          );
          const allowed = canManageGroup(tier, {
            group: { is_public: conversation.is_public ?? 0 },
            groupMemberCount: Number(memberCount?.c || 0),
            ownedPrivateGroupCount: Number(ownedCount?.c || 0),
          });
          if (!allowed) {
            const err = new Error("Upgrade required to manage this group") as Error & {
              code?: string;
            };
            err.code = "TIER_GATE_GROUP_MANAGEMENT";
            throw err;
          }
        } catch (gateErr) {
          if ((gateErr as Error & { code?: string })?.code === "TIER_GATE_GROUP_MANAGEMENT") {
            throw gateErr;
          }
          // tier outage → fail open
        }
      }

      try {
        // ONE implementation of this write, shared with useConversations —
        // see the use case's header for why two of them was the bug.
        const result = await updateConversationUseCase(
          { conversationId, updates: updates as Record<string, unknown> },
          {
            db: infra.db,
            conversationRepo: infra.conversationRepo,
            outbox: infra.outboxRepo,
          },
        );
        if (!result) return;
        // Merge what was ACTUALLY persisted (filtered + mirrored), not what the
        // caller passed, so the screen can never show a value the row does not
        // hold.
        setConversation(prev =>
          prev
            ? {
                ...prev,
                ...(result.changes as Partial<Conversation>),
                updated_at: result.updatedAt,
              }
            : prev,
        );
      } catch (err) {
        setError(err as Error);
        throw err;
      }
    },
    [conversationId, userId, conversation],
  );

  const deleteConversation = useCallback(async () => {
    if (!conversationId) return;
    const infra = getLocalFirstInfra();
    try {
      await forgetAttachmentsForConversation(conversationId);
    } catch {
      // best-effort
    }
    await deleteConversationUseCase(
      { conversationId, userId },
      {
        db: infra.db,
        conversationRepo: infra.conversationRepo,
        participantRepo: infra.participantRepo,
        outbox: infra.outboxRepo,
        closeDm: infra.closeDm,
      },
    );
    deleteHeaderCache(userId, conversationId); // deleted → never seed a stale header
    setConversation(null);
    setParticipants([]);
  }, [conversationId, userId]);

  const cancelInvitation = useCallback(
    async (targetUserId: string) => {
      if (!conversationId || !targetUserId) return;
      const infra = getLocalFirstInfra();
      // A PRIVATE group's invitation is a link of its chain: cancelling it is the
      // `cancel` link (a `remove` is refused for an invitee, GROUP_TARGET_NOT_ACCEPTED),
      // which tells the invitee so its invitation wipes. The server holds no
      // such group, so `participant.remove` was refused — and the refusal's compensation
      // took the owner out of their own group.
      // MUTATION: the server op for a private group — the owner loses the group.
      if (await isPrivateGroupIn(freshReader(infra.db), conversationId)) {
        await cancelPrivateInvitation(groupFlowsOf(), { conversationId, userId: targetUserId });
        await load();
        return;
      }
      const pending = await infra.participantRepo.find(conversationId, targetUserId);
      if (!pending || pending.acceptance_status !== "PENDING") return;
      const ts = nowIso();
      await infra.db.runInTransaction(async tx => {
        await infra.participantRepo.markLeftLocal(conversationId, targetUserId, ts, tx);
        await infra.outboxRepo.enqueue(tx, {
          // PER-ATTEMPT key (a fresh id). The outbox dedupes on
          // (op, idempotency_key) via INSERT OR IGNORE, and `participant_id` is
          // REUSED across re-invites (addGroupMembers keeps `existing
          // ?.participant_id`), so a fixed key made the SECOND cancel of the
          // same person a silent no-op: the first cancel's SYNCED row already
          // held the key, so the row never shipped and the invitation stayed
          // alive server-side. Each cancel is a distinct attempt; retries of the
          // SAME attempt reuse the existing outbox row rather than re-enqueuing,
          // so per-attempt keying is correct. The server's idemKey already
          // includes removed_at (serverless/participant-remove/function.go:49),
          // so both sides now key on the same attempt. Same fix, same reason as
          // the join-request request/cancel pair in useJoinRequest.ts.
          op: "participant.remove",
          idempotency_key: `${pending.participant_id}:cancel-invite:${generateUUID()}`,
          conversation_id: conversationId,
          // What participant-remove reads, and nothing else: it finds the
          // row by (conversation, target); a participant id or a "cancelled"
          // flag is read by no function and no local reader of the row.
          payload: {
            conversation_id: conversationId,
            target_user_id: targetUserId,
            removed_at: ts,
          },
        });
      });
      await load();
    },
    [conversationId, load],
  );

  const refresh = useCallback(async () => {
    await load();
  }, [load]);

  return useMemo(
    () => ({
      conversation,
      participants,
      pendingUsers,
      participantRoles,
      loading,
      error,
      updateConversation,
      deleteConversation,
      cancelInvitation,
      refresh,
    }),
    [
      conversation,
      participants,
      pendingUsers,
      participantRoles,
      loading,
      error,
      updateConversation,
      deleteConversation,
      cancelInvitation,
      refresh,
    ],
  );
}
