/**
 * useChatBackground — resolve which background a conversation renders, and set it.
 *
 * Three scopes, one hook:
 *
 *   DM    -> this user's own private row in conversation_backgrounds. The other
 *            side never learns about it.
 *   GROUP -> the shared `conversations.background_id`, admin-set, seen by all.
 *   ROOM  -> a room is its own CHANNEL conversation but inherits the parent
 *            group's background, the same way it inherits the parent group key.
 *
 * Setting is tier-gated; RENDERING never is. A user who drops to FREE keeps the
 * background they already had, and FREE members of a group see whatever the
 * admin chose. Same split the call-blocking gate documents: gate the ability to
 * configure, never the enforcement.
 */

import { useCallback, useEffect, useMemo, useState } from "react";

import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useInfra } from "./useInfraReactivity";
import { setConversationBackground } from "@/core/use-cases/conversations";
import {
  canSelectBackground,
  DEFAULT_BACKGROUND_ID,
  type BackgroundDesign,
} from "@/features/chats/backgrounds/catalog";
import type { Tier } from "@/features/subscription/types";

interface ResolvedBackground {
  /** null = render the bundled default. */
  backgroundId: string | null;
  /** True until this conversation's own source has answered. */
  loading: boolean;
}

interface ResolveParams {
  conversationId: string | undefined;
  conversationType: "DIRECT" | "GROUP" | "CHANNEL" | undefined;
  groupBackgroundId?: string | null;
  userId: string | null | undefined;
}

/**
 * Resolve which background a conversation renders. READ ONLY.
 *
 * Split out from `useChatBackground` so the renderer can own this state itself.
 * When ChatScreen held it, the DM's async resolve flipped state on the SCREEN,
 * which re-created the whole message tree on every open. Owned by
 * `ChatBackground` instead, the resolve re-renders only that component — its
 * `children` are the same element objects ChatScreen already built, so React
 * skips the entire chat subtree.
 */
export function useResolvedBackground({
  conversationId,
  conversationType,
  groupBackgroundId,
  userId,
}: ResolveParams): ResolvedBackground {
  const isDirect = conversationType === "DIRECT";
  const [dmBackgroundId, setDmBackgroundId] = useState<string | null>(null);
  const [loading, setLoading] = useState(isDirect);
  const infra = useInfra();

  useEffect(() => {
    if (!isDirect || !conversationId) {
      setLoading(false);
      return;
    }
    // No identity yet means there cannot be a per-user row: a RESOLVED empty
    // state, not a pending one. An earlier version returned here WITHOUT
    // clearing `loading`, which stranded the DM on the neutral base forever.
    // `userId` is a dependency, so the read re-runs when identity arrives.
    if (!userId) {
      setDmBackgroundId(null);
      setLoading(false);
      return;
    }

    // No infra (torn down under the open chat): the background that
    // was resolved stays, and nothing is read until an infra is back.
    if (!infra) return;

    setLoading(true);
    let cancelled = false;

    const read = async () => {
      // Resolution order for a DM: this conversation's own row, then the
      // user's default for DMs, then the app default. The per-conversation
      // pick always wins; the default only fills in where none was made.
      // Groups never consult the default — theirs is a shared value the admin
      // sets for the whole membership.
      const row = await infra.backgroundRepo.findByConvAndUser(conversationId, userId);
      const fallback = row ? null : await infra.userSettingsRepo.findByUserId(userId);
      if (!cancelled) {
        setDmBackgroundId(row?.background_id ?? fallback?.dm_background_id ?? null);
        setLoading(false);
      }
    };

    void read();
    // Re-read ONLY when the emit names this conversation. 7 of the 10
    // `conversations_changed` emitters carry no payload — list refresh,
    // backfill, account sync — and treating those as a reason to re-query made
    // an open DM re-read on a loop. The per-user row only changes through a
    // write that names its conversation.
    const dispose = infra.emitter.on("conversations_changed", payload => {
      const changed = (payload as { conversationId?: string } | undefined)?.conversationId;
      if (changed === conversationId) void read();
    });
    // The user's DM default is part of this answer, so a change to it must
    // re-resolve too — otherwise picking a new default would not reach any
    // open DM until the next mount.
    const disposeSettings = infra.emitter.on(`user_settings_changed:${userId}`, () => void read());
    return () => {
      cancelled = true;
      dispose();
      disposeSettings();
    };
  }, [isDirect, conversationId, userId, infra]);

  const resolved = isDirect ? !loading : conversationType !== undefined;
  return useMemo(
    () => ({
      backgroundId: isDirect ? dmBackgroundId : (groupBackgroundId ?? null),
      loading: !resolved,
    }),
    [isDirect, dmBackgroundId, groupBackgroundId, resolved],
  );
}

interface UseChatBackgroundResult {
  /** null = render the bundled default. */
  backgroundId: string | null;
  /** OWNER/ADMIN for a group; always true for your own DM. */
  canManage: boolean;
  loading: boolean;
  setBackground: (design: BackgroundDesign | null) => Promise<void>;
}

interface Params {
  conversationId: string | undefined;
  conversationType: "DIRECT" | "GROUP" | "CHANNEL" | undefined;
  /** The shared value already read by useConversation for groups/rooms. */
  groupBackgroundId?: string | null;
  canManageGroup: boolean;
  tier: Tier;
  /**
   * The signed-in user. Passed in rather than read from the composition root
   * inside the effect so it is a proper dependency: identity arriving late must
   * re-trigger the DM read, not strand it.
   */
  userId: string | null | undefined;
  /**
   * `useConversation`'s writer, passed in rather than re-subscribing here.
   * It already carries the group tier soft-lock and enqueues conversation.update,
   * which is the same path every other group setting uses.
   */
  updateConversation: (updates: { background_id: string }) => Promise<void>;
}

export function useChatBackground({
  conversationId,
  conversationType,
  groupBackgroundId,
  canManageGroup,
  tier,
  userId,
  updateConversation,
}: Params): UseChatBackgroundResult {
  const isDirect = conversationType === "DIRECT";
  // One source of truth for "which background applies" — shared with the
  // renderer so the picker row and the chat can never disagree.
  const { backgroundId, loading } = useResolvedBackground({
    conversationId,
    conversationType,
    groupBackgroundId,
    userId,
  });
  const canManage = isDirect ? true : canManageGroup;

  const setBackground = useCallback(
    async (design: BackgroundDesign | null) => {
      if (!conversationId || !canManage) return;
      if (design && !canSelectBackground(tier, design)) return;
      const nextId = design?.id ?? DEFAULT_BACKGROUND_ID;

      if (isDirect) {
        const infra = getLocalFirstInfra();
        await setConversationBackground(
          { conversationId, backgroundId: nextId },
          { db: infra.db, records: infra.accountRecords },
        );
        // No optimistic local state needed: the record's projection emits
        // `conversations_changed` WITH this conversation id, which is exactly
        // what the resolver above listens for, so the new value lands on its
        // own. A second copy here would be a parallel source of truth.
        return;
      }

      // Group / room: one shared value on the conversations row, written
      // through useConversation's writer so the tier soft-lock and the
      // conversation.update outbox enqueue both apply.
      await updateConversation({ background_id: nextId });
    },
    [conversationId, canManage, isDirect, tier, updateConversation],
  );

  return useMemo(
    () => ({ backgroundId, canManage, loading, setBackground }),
    [backgroundId, canManage, loading, setBackground],
  );
}
