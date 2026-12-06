/**
 * useConversations — REWRITTEN to use the local-first infra.
 *
 * Public API (UseConversationsReturn) preserved so screens don't change.
 */

import type { Conversation } from "@/db/types";
import { useCallback, useEffect, useMemo, useState } from "react";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useInfraTick } from "./useInfraReactivity";
import { authStore } from "@/state/stores/authStore";
import { SeedStorage } from "@/data/crypto";
import { deriveAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { getSelfAccountPublicKey } from "@/data/crypto/v2/selfAccountIdentity";

/**
 * The account id the genesis link is signed under.
 *
 * Throws rather than defaulting: a group created without a signable identity
 * would be one nothing can ever attest, and creating it anyway would hide that
 * behind a group that looks normal until the first sender key is refused.
 */
function requireRootId(): string {
  const rootId = authStore.getState().rootId;
  if (!rootId) throw new Error("createGroup: no account identity to sign the group's genesis");
  return rootId;
}

async function loadCreatorSeed(): Promise<Uint8Array> {
  const seed = await SeedStorage.loadSeed(requireRootId());
  if (!seed) throw new Error("createGroup: the account seed is unavailable");
  return seed;
}

/** Same rule for the public half: absent means nothing could attest the group. */
async function requireCreatorAccountPublicKey(): Promise<Uint8Array> {
  const key = await getSelfAccountPublicKey(requireRootId());
  if (!key) throw new Error("createGroup: no account public key to record as the genesis author");
  return key;
}
import {
  deleteConversation as deleteConversationUseCase,
  isDeletedByDeleteConversation,
} from "@/core/use-cases/conversations";
import { createGroup as createGroupUseCase } from "@/core/use-cases/groups";
import { updateConversation as updateConversationUseCase } from "@/core/use-cases/conversations/updateConversation";

/** What a group's creation is given. */
export type CreateConversationData = Partial<Conversation> & {
  type?: string;
  participantIds?: string[];
};

interface UseConversationsOptions {
  userId?: string;
  enableRealtime?: boolean;
}

export interface UseConversationsReturn {
  conversations: Conversation[];
  loading: boolean;
  error: Error | null;
  createConversation: (data: CreateConversationData) => Promise<Conversation>;
  findDirectConversation: (user1Id: string, user2Id: string) => Promise<Conversation | null>;
  updateConversation: (conversationId: string, updates: Partial<Conversation>) => Promise<void>;
  deleteConversation: (conversationId: string) => Promise<void>;
  clearAllMessages: () => Promise<void>;
  refresh: () => Promise<void>;
  getConversationById: (conversationId: string) => Promise<Conversation | null>;
}

export function useConversations({
  userId,
  enableRealtime = true,
}: UseConversationsOptions = {}): UseConversationsReturn {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<Error | null>(null);
  const infraTick = useInfraTick();

  const effectiveUserId = userId ?? authStore.getState().userId;

  useEffect(() => {
    if (!effectiveUserId) {
      setConversations([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    let infra: ReturnType<typeof getLocalFirstInfra>;
    try {
      infra = getLocalFirstInfra();
    } catch {
      setLoading(false);
      return;
    }

    const fetch = async () => {
      try {
        const rows = await infra.conversationRepo.listForUser(effectiveUserId);
        if (cancelled) return;
        setConversations(rows as unknown as Conversation[]);
        setError(null);
      } catch (err) {
        if (!cancelled) setError(err as Error);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void fetch();
    if (!enableRealtime)
      return () => {
        cancelled = true;
      };

    const off = infra.emitter.on("conversations_changed", () => void fetch());
    return () => {
      cancelled = true;
      off();
    };
  }, [effectiveUserId, enableRealtime, infraTick]);

  const createConversation = useCallback(
    async (data: CreateConversationData): Promise<Conversation> => {
      const infra = getLocalFirstInfra();
      const creator = effectiveUserId;
      if (!creator) throw new Error("userId required");
      const participants = data.participantIds ?? [];

      if (data.type === "GROUP" || data.type === "CHANNEL") {
        // createGroup owns id generation and RETURNS the id it actually wrote;
        // the caller navigates to THAT id.
        const { conversationId: groupConversationId } = await createGroupUseCase(
          {
            creatorUserId: creator,
            name: data.name ?? "",
            description: (data.description as string | null | undefined) ?? null,
            // Public-discovery description — threaded into the
            // atomic create-group write + outbox payload so public groups
            // actually publish it (CreateGroupModal already passes it here).
            publicDescription: (data.public_description as string | null | undefined) ?? null,
            isPublic: !!(data as { is_public?: boolean | number }).is_public,
            slug: (data.slug as string | null | undefined) ?? null,
            joinAllowedTiers: (data as { join_allowed_tiers?: string }).join_allowed_tiers ?? "",
            memberUserIds: participants.filter(p => p !== creator),
            // Avatar baked into the atomic create (uploaded before this call) so
            // it ships with conversation.create-group and is never clobbered by
            // a follow-up conversation.update racing the create's sync.
            avatarUrl: (data.avatar_url as string | null | undefined) ?? null,
            publicAvatarCid: (data.public_avatar_cid as string | null | undefined) ?? null,
          },
          {
            db: infra.db,
            conversationRepo: infra.conversationRepo,
            participantRepo: infra.participantRepo,
            roomRepo: infra.roomRepo,
            outbox: infra.outboxRepo,
            // The group's genesis link is signed here, inside the same
            // transaction as the group. A group that reaches the server
            // without one can never be given a chain afterwards.
            accountIdentity: deriveAccountIdentity(await loadCreatorSeed()),
            creatorAccountPublicKey: await requireCreatorAccountPublicKey(),
            groupStateRepo: infra.groupStateRepo,
            // A public group's archive key is minted with it.
            groupCrypto: infra.groupCrypto,
          },
        );
        const createdGroup = await infra.conversationRepo.findById(groupConversationId);
        return (createdGroup ?? {
          conversation_id: groupConversationId,
        }) as unknown as Conversation;
      } else {
        // A DM is no conversation this hook creates: it is a
        // relation, asked with `requestDm` through the door a private lookup
        // or a friend QR gave. No server op creates one any more.
        throw new Error("createConversation: a DIRECT conversation is requested with requestDm");
      }
    },
    [effectiveUserId],
  );

  const findDirectConversation = useCallback(
    async (user1Id: string, user2Id: string): Promise<Conversation | null> => {
      const infra = getLocalFirstInfra();
      // Visibility primitive is `cp.left_at IS NULL` for BOTH parties — this
      // matches the server's per-participant LEAVE semantics for DM delete.
      // `c.deleted_at IS NULL` stays as a defensive filter (only set for
      // group-owner global deletes after the architecture fix).
      const row = await infra.db.get<{ conversation_id: string }>(
        `SELECT c.conversation_id FROM conversations c
         JOIN conversation_participants p1
           ON p1.conversation_id = c.conversation_id
          AND p1.user_id = ? AND p1.left_at IS NULL
         JOIN conversation_participants p2
           ON p2.conversation_id = c.conversation_id
          AND p2.user_id = ? AND p2.left_at IS NULL
         WHERE c.conversation_type = 'DIRECT' AND c.deleted_at IS NULL
         LIMIT 1`,
        [user1Id, user2Id],
      );
      if (!row) return null;
      const conv = await infra.conversationRepo.findById(row.conversation_id);
      return conv as unknown as Conversation | null;
    },
    [],
  );

  const updateConversation = useCallback(
    async (conversationId: string, updates: Partial<Conversation>): Promise<void> => {
      const infra = getLocalFirstInfra();
      // ONE implementation of this write, shared with useConversation (singular).
      // Both hooks used to carry their own copy — they drifted, and that drift is
      // what made the fix land in the copy the group screen does not call.
      await updateConversationUseCase(
        { conversationId, updates: updates as Record<string, unknown> },
        {
          db: infra.db,
          conversationRepo: infra.conversationRepo,
          outbox: infra.outboxRepo,
        },
      );
    },
    [],
  );

  const deleteConversation = useCallback(
    async (conversationId: string): Promise<void> => {
      const infra = getLocalFirstInfra();
      if (!effectiveUserId) throw new Error("userId required");
      await deleteConversationUseCase(
        { conversationId, userId: effectiveUserId },
        {
          db: infra.db,
          conversationRepo: infra.conversationRepo,
          participantRepo: infra.participantRepo,
          outbox: infra.outboxRepo,
          closeDm: infra.closeDm,
        },
      );
    },
    [effectiveUserId],
  );

  const clearAllMessages = useCallback(async (): Promise<void> => {
    const infra = getLocalFirstInfra();
    if (!effectiveUserId) return;
    const convs = await infra.conversationRepo.listForUser(effectiveUserId);
    for (const c of convs) {
      // Rooms go with their group.
      if (!isDeletedByDeleteConversation(c.conversation_type)) continue;
      try {
        await deleteConversationUseCase(
          { conversationId: c.conversation_id, userId: effectiveUserId },
          {
            db: infra.db,
            conversationRepo: infra.conversationRepo,
            participantRepo: infra.participantRepo,
            outbox: infra.outboxRepo,
            closeDm: infra.closeDm,
          },
        );
      } catch {
        // continue
      }
    }
  }, [effectiveUserId]);

  const refresh = useCallback(async (): Promise<void> => {
    const infra = getLocalFirstInfra();
    if (!effectiveUserId) return;
    await infra.syncEngine
      .syncTopic(`user/${effectiveUserId}/feed`)
      .catch(err =>
        console.warn(`[useConversations] syncTopic failed for user/${effectiveUserId}/feed:`, err),
      );
    infra.emitter.emit("conversations_changed");
  }, [effectiveUserId]);

  const getConversationById = useCallback(
    async (conversationId: string): Promise<Conversation | null> => {
      const infra = getLocalFirstInfra();
      const row = await infra.conversationRepo.findById(conversationId);
      // Treat deleted conversations as missing for render-path consumers
      // (ChatScreen via useChatFlow). The low-level findById preserves
      // deleted_at so apply handlers and the meta-changed watcher can still
      // detect the deletion — but rendering a deleted DM lets the user type
      // messages that the server will reject with "not a participant" because
      // the participant row was marked left_at during delete.
      if (row && (row as { deleted_at?: string | null }).deleted_at) {
        return null;
      }
      return row as unknown as Conversation | null;
    },
    [],
  );

  return useMemo<UseConversationsReturn>(
    () => ({
      conversations,
      loading,
      error,
      createConversation,
      findDirectConversation,
      updateConversation,
      deleteConversation,
      clearAllMessages,
      refresh,
      getConversationById,
    }),
    [
      conversations,
      loading,
      error,
      createConversation,
      findDirectConversation,
      updateConversation,
      deleteConversation,
      clearAllMessages,
      refresh,
      getConversationById,
    ],
  );
}
