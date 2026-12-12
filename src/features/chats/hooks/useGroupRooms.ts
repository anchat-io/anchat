/**
 * useGroupRooms Hook
 * Manages rooms/channels within a group conversation
 */

import { holdWhileCatchingUp } from "@/presentation/hooks/holdWhileCatchingUp";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  RoomWithConversation as GroupRoomWithConversation,
  RoomRow,
} from "@/data/repositories/ParticipantRoomRepositories";
import { canManageGroup, subscriptionService } from "@/features/subscription";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";

type GroupRoom = RoomRow;

/**
 * Warm cache of the last loaded rooms per group. Re-opening group info paints
 * the room strip from the previous result on the FIRST frame instead of
 * flashing empty + a spinner while the async local-DB read runs (the room list
 * was recomputed from scratch on every mount AND on every screen focus). The
 * load still runs and overwrites this entry — the local DB stays the single
 * source of truth; this is only a first-frame warm start (same cache-first
 * pattern usePinnedMessages / the chat list use). Cleared on logout via
 * clearGroupRoomsCache (wired into clearMessageCaches).
 */
const groupRoomsCache = new Map<
  string,
  {
    rooms: GroupRoomWithConversation[];
    generalUnreadCount: number;
    generalUnreadReactionCount: number;
  }
>();

export function clearGroupRoomsCache(): void {
  groupRoomsCache.clear();
}

interface UseGroupRoomsOptions {
  groupConversationId: string;
  currentUserId: string;
  isAdmin?: boolean;
}

interface UseGroupRoomsReturn {
  rooms: GroupRoomWithConversation[];
  loading: boolean;
  error: Error | null;
  selectedRoomId: string | null;
  selectRoom: (roomId: string | null) => void;
  createRoom: (
    name: string,
    emoji?: string,
    description?: string,
    postingAdminsOnly?: 0 | 1,
  ) => Promise<GroupRoom | null>;
  updateRoom: (
    roomId: string,
    updates: { name?: string; emoji?: string; description?: string; posting_admins_only?: 0 | 1 },
  ) => Promise<void>;
  deleteRoom: (roomId: string) => Promise<void>;
  reorderRooms: (roomIds: string[]) => Promise<void>;
  refresh: () => Promise<void>;
  /** Unread count for the parent GROUP (General channel) */
  generalUnreadCount: number;
  /** Unread reactions in General, shown as its own mark beside the count. */
  generalUnreadReactionCount: number;
}

export function useGroupRooms({
  groupConversationId,
  currentUserId,
  isAdmin = false,
}: UseGroupRoomsOptions): UseGroupRoomsReturn {
  // Seed from the warm cache so re-opening group info shows the last-known rooms
  // on the first frame; the effect below re-loads and reconciles against the DB.
  const cached = groupConversationId ? groupRoomsCache.get(groupConversationId) : undefined;
  const [rooms, setRooms] = useState<GroupRoomWithConversation[]>(() => cached?.rooms ?? []);
  const [loading, setLoading] = useState(() => !cached);
  const [error, setError] = useState<Error | null>(null);
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(null);
  const [generalUnreadCount, setGeneralUnreadCount] = useState(
    () => cached?.generalUnreadCount ?? 0,
  );
  const [generalUnreadReactionCount, setGeneralUnreadReactionCount] = useState(
    () => cached?.generalUnreadReactionCount ?? 0,
  );
  // Whether we already have data (from cache or a completed load). Gates the
  // loading spinner so background re-loads (mount + every focus refresh) don't
  // toggle it back to a spinner over already-painted rows.
  const hasLoadedRef = useRef(!!cached);
  // Null once the account's stack is torn down under the open group info: nothing is loaded or watched until an infra is back.
  const liveInfra = useInfra();

  const loadRooms = useCallback(async () => {
    if (!groupConversationId) {
      setRooms([]);
      setGeneralUnreadCount(0);
      setLoading(false);
      return;
    }
    // No infra is its own state, not "still loading": draw the empty state, with
    // no spinner and no error of a load that belonged to an infra now gone.
    if (!liveInfra) {
      setError(null);
      setLoading(false);
      return;
    }

    try {
      if (!hasLoadedRef.current) setLoading(true);
      setError(null);

      // Load rooms and general unread count in parallel from local DB.
      const roomRepo = liveInfra.roomRepo;
      const [loadedRooms, parentUnread] = await Promise.all([
        roomRepo.getRoomsByGroup(groupConversationId, currentUserId),
        roomRepo.getParentGroupUnread(groupConversationId, currentUserId),
      ]);

      setRooms(loadedRooms);
      setGeneralUnreadCount(parentUnread.unreadCount);
      setGeneralUnreadReactionCount(parentUnread.unreadReactionCount);
      groupRoomsCache.set(groupConversationId, {
        rooms: loadedRooms,
        generalUnreadCount: parentUnread.unreadCount,
        generalUnreadReactionCount: parentUnread.unreadReactionCount,
      });
      hasLoadedRef.current = true;

      // Auto-select first room if none selected
      if (loadedRooms.length > 0 && !selectedRoomId) {
        const defaultRoom = loadedRooms.find(r => r.is_default === 1);
        if (defaultRoom) {
          setSelectedRoomId(defaultRoom.room_id);
        }
      }
    } catch (err) {
      console.error("[useGroupRooms] Error loading rooms:", err);
      setError(err instanceof Error ? err : new Error("Failed to load rooms"));
    } finally {
      setLoading(false);
    }
  }, [groupConversationId, currentUserId, selectedRoomId, liveInfra]);

  // Initial load
  useEffect(() => {
    loadRooms();
  }, [loadRooms]);

  // Real-time updates via the local change emitter.
  const messagesSubRef = useRef<(() => void) | null>(null);
  const roomsSubRef = useRef<(() => void) | null>(null);
  const reloadDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!groupConversationId || !currentUserId || !liveInfra) return;

    const infra = liveInfra;

    // (1) Room list create/rename/reorder/delete reactivity.
    // The room apply handlers + GroupRoomRepository emit
    // `rooms_changed:<parentGroupId>` on every room mutation — that is the
    // CANONICAL reactive channel for the room tab strip. Previously
    // useGroupRooms never listened to it, so a room created/renamed/deleted by
    // another admin (or synced to an idle member) only repainted as an
    // accidental side effect of an unrelated message landing. The room list
    // shape genuinely changed, so reload IMMEDIATELY (no message debounce).
    if (roomsSubRef.current) {
      roomsSubRef.current();
      roomsSubRef.current = null;
    }
    roomsSubRef.current = infra.emitter.on(`rooms_changed:${groupConversationId}`, () => {
      void loadRooms();
    });

    // (2) Unread-count reactivity. Room rows carry per-room unread_count,
    // unread_reaction_count and last_message_at from the child CHANNEL
    // conversations + the parent group's General — so the reload is driven by
    // whatever can change them. NOT redundant with (1):
    // messages_changed_global never fires for a pure room rename/reorder.
    if (messagesSubRef.current) {
      messagesSubRef.current();
      messagesSubRef.current = null;
    }
    const reloadSoon = () => {
      if (reloadDebounceRef.current) clearTimeout(reloadDebounceRef.current);
      reloadDebounceRef.current = setTimeout(() => {
        void loadRooms();
      }, 500);
    };
    // Held while the mailbox catches up, then read once at its end: a long catch-up never
    // replays its backlog on the room strip.
    const held = holdWhileCatchingUp(infra.emitter, reloadSoon);
    const unsubscribeMessages = infra.emitter.on("messages_changed_global", held.handler);
    // (3) Reactions move a room's badge too, and they arrive on their OWN
    // event. Without this the count is computed correctly and then sits there
    // unshown until some unrelated message happens to land — which reads as the
    // reaction badge working intermittently rather than not at all.
    const unsubscribeReactions = infra.emitter.on("reactions_changed_global", held.handler);
    messagesSubRef.current = () => {
      unsubscribeMessages();
      unsubscribeReactions();
      held.off();
    };

    return () => {
      if (reloadDebounceRef.current) {
        clearTimeout(reloadDebounceRef.current);
      }
      if (roomsSubRef.current) {
        roomsSubRef.current();
        roomsSubRef.current = null;
      }
      if (messagesSubRef.current) {
        messagesSubRef.current();
        messagesSubRef.current = null;
      }
    };
  }, [groupConversationId, currentUserId, loadRooms]);

  const selectRoom = useCallback((roomId: string | null) => {
    setSelectedRoomId(roomId);
  }, []);

  const createRoom = useCallback(
    async (
      name: string,
      emoji?: string,
      description?: string,
      postingAdminsOnly?: 0 | 1,
    ): Promise<GroupRoom | null> => {
      if (!currentUserId || !groupConversationId) {
        throw new Error("Not authenticated or no parent group");
      }

      if (!isAdmin) {
        throw new Error("Only admins can create rooms");
      }

      // Tier soft-lock: room creation is a "modify" action on the parent group.
      try {
        const infraTier = getLocalFirstInfra();
        const [{ tier }, conversationRows, memberRows, ownedRows] = await Promise.all([
          subscriptionService.resolveTier(currentUserId),
          infraTier.db.getAll<{ is_public: number | null }>(
            `SELECT is_public FROM conversations WHERE conversation_id = ? LIMIT 1`,
            [groupConversationId],
          ),
          infraTier.db.getAll<{ count: number }>(
            `SELECT COUNT(*) AS count FROM conversation_participants
             WHERE conversation_id = ? AND left_at IS NULL`,
            [groupConversationId],
          ),
          infraTier.db.getAll<{ count: number }>(
            // GROUP-only + non-deleted. Without conversation_type='GROUP',
            // 1-on-1 DMs counted as "private groups" and pushed FREE users
            // over the cap on every group-management check.
            `SELECT COUNT(*) AS count FROM conversations
             WHERE created_by = ?
               AND conversation_type = 'GROUP'
               AND COALESCE(is_public, 0) = 0
               AND deleted_at IS NULL`,
            [currentUserId],
          ),
        ]);
        const allowed = canManageGroup(tier, {
          group: { is_public: Number(conversationRows[0]?.is_public ?? 0) },
          groupMemberCount: Number(memberRows[0]?.count || 0),
          ownedPrivateGroupCount: Number(ownedRows[0]?.count || 0),
        });
        if (!allowed) {
          const err = new Error("Upgrade required to create rooms") as Error & { code?: string };
          err.code = "TIER_GATE_GROUP_MANAGEMENT";
          throw err;
        }
      } catch (gateErr) {
        if ((gateErr as Error & { code?: string })?.code === "TIER_GATE_GROUP_MANAGEMENT") {
          throw gateErr;
        }
        console.warn("[useGroupRooms] Tier gate failed open:", gateErr);
      }

      try {
        // Local-first: createGroupRoom mints both the child CHANNEL
        // conversation and the room record in one transaction + enqueues
        // the room.create outbox op; cross-device fan-out is handled by
        // the apply handler.
        const { createGroupRoom } = await import("@/core/use-cases/groups");
        const { getLocalFirstInfra } = await import("@/infrastructure/CompositionRoot");
        const infra = getLocalFirstInfra();
        const { roomId, conversationId } = await createGroupRoom(
          {
            parentGroupId: groupConversationId,
            adminUserId: currentUserId,
            name,
            emoji,
            description,
            postingAdminsOnly,
          },
          {
            db: infra.db,
            participantRepo: infra.participantRepo,
            conversationRepo: infra.conversationRepo,
            roomRepo: infra.roomRepo,
            outbox: infra.outboxRepo,
          },
        );

        const { now } = await import("@/shared/database/timestamps");
        await loadRooms();
        return {
          room_id: roomId,
          parent_group_id: groupConversationId,
          conversation_id: conversationId,
          name,
          emoji,
          description,
          posting_admins_only: postingAdminsOnly ?? 0,
          created_by: currentUserId,
          created_at: now(),
        } as any;
      } catch (err) {
        console.error("[useGroupRooms] Error creating room:", err);
        throw err;
      }
    },
    [currentUserId, groupConversationId, isAdmin, loadRooms],
  );

  const updateRoom = useCallback(
    async (
      roomId: string,
      updates: { name?: string; emoji?: string; description?: string; posting_admins_only?: 0 | 1 },
    ) => {
      if (!isAdmin) {
        throw new Error("Only admins can update rooms");
      }

      try {
        const { updateGroupRoom } = await import("@/core/use-cases/groups");
        const { getLocalFirstInfra } = await import("@/infrastructure/CompositionRoot");
        const infra = getLocalFirstInfra();
        await updateGroupRoom(
          {
            roomId,
            parentGroupId: groupConversationId,
            adminUserId: currentUserId,
            changes: updates,
          },
          {
            db: infra.db,
            participantRepo: infra.participantRepo,
            conversationRepo: infra.conversationRepo,
            roomRepo: infra.roomRepo,
            outbox: infra.outboxRepo,
          },
        );
        await loadRooms();
      } catch (err) {
        console.error("[useGroupRooms] Error updating room:", err);
        throw err;
      }
    },
    [currentUserId, groupConversationId, isAdmin, loadRooms],
  );

  const deleteRoom = useCallback(
    async (roomId: string) => {
      if (!isAdmin) {
        throw new Error("Only admins can delete rooms");
      }

      try {
        const { deleteGroupRoom } = await import("@/core/use-cases/groups");
        const { getLocalFirstInfra } = await import("@/infrastructure/CompositionRoot");
        const infra = getLocalFirstInfra();
        await deleteGroupRoom(
          {
            roomId,
            parentGroupId: groupConversationId,
            adminUserId: currentUserId,
          },
          {
            db: infra.db,
            participantRepo: infra.participantRepo,
            conversationRepo: infra.conversationRepo,
            roomRepo: infra.roomRepo,
            outbox: infra.outboxRepo,
          },
        );

        if (selectedRoomId === roomId) {
          setSelectedRoomId(null);
        }
        await loadRooms();
      } catch (err) {
        console.error("[useGroupRooms] Error deleting room:", err);
        throw err;
      }
    },
    [currentUserId, groupConversationId, isAdmin, loadRooms, selectedRoomId],
  );

  const reorderRooms = useCallback(
    async (roomIds: string[]) => {
      if (!isAdmin) {
        throw new Error("Only admins can reorder rooms");
      }

      try {
        // Local-first reorder: each room gets its sort_order updated via the
        // updateGroupRoom use case. The room.update apply handler maps
        // sort_order through.
        const { updateGroupRoom } = await import("@/core/use-cases/groups");
        const { getLocalFirstInfra } = await import("@/infrastructure/CompositionRoot");
        const infra = getLocalFirstInfra();
        for (let i = 0; i < roomIds.length; i++) {
          await updateGroupRoom(
            {
              roomId: roomIds[i],
              parentGroupId: groupConversationId,
              adminUserId: currentUserId,
              // sort_order isn't in the use case's `changes` shape; cast and
              // rely on the repo accepting the field. If sort_order ever
              // becomes a typed change, hoist it into GroupOpDeps.
              changes: { sort_order: i } as any,
            },
            {
              db: infra.db,
              participantRepo: infra.participantRepo,
              conversationRepo: infra.conversationRepo,
              roomRepo: infra.roomRepo,
              outbox: infra.outboxRepo,
            },
          );
        }
        await loadRooms();
      } catch (err) {
        console.error("[useGroupRooms] Error reordering rooms:", err);
        throw err;
      }
    },
    [currentUserId, groupConversationId, isAdmin, loadRooms],
  );

  return {
    rooms,
    loading,
    error,
    selectedRoomId,
    selectRoom,
    createRoom,
    updateRoom,
    deleteRoom,
    reorderRooms,
    refresh: loadRooms,
    generalUnreadCount,
    generalUnreadReactionCount,
  };
}
