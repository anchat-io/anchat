/**
 * useBlockedUsers — REWRITTEN to use the local-first infra.
 */

import { readContact } from "@/infrastructure/delivery/doorKeeper";
import type { BlockedUser } from "@/db/types";
import type { BlockedUserListItem } from "@/data/repositories/BlockRepository";
import { useCallback, useEffect, useMemo, useState } from "react";
import { getLocalFirstInfra, tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useInfraTick } from "./useInfraReactivity";
import {
  blockUser as blockUserUseCase,
  unblockUser as unblockUserUseCase,
} from "@/core/use-cases/blocks";
import { closeDmSilently } from "@/core/use-cases/dm/closeDm";
import type { UnblockResult } from "@/core/use-cases/blocks/blockPerson";
import { logger } from "@/infrastructure/logger";

interface UseBlockedUsersOptions {
  userId: string;
  enableRealtime?: boolean;
}

export interface UseBlockedUsersReturn {
  blockedUsers: BlockedUserListItem[];
  blockedByUsers: BlockedUser[];
  loading: boolean;
  /**
   * Both lists were read for this account at least once. Before that they are empty because
   * nothing was read, not because nobody is blocked: a picker that filters by them waits for
   * this, or a person this account blocked is offered for a moment.
   */
  read: boolean;
  /**
   * The last read of the lists failed. A fact apart from "not read yet": a picker
   * that waits for `read` shows this with a way to `retry`, never a spinner for ever. Cleared
   * when a read starts.
   */
  error: Error | null;
  /** Read both lists again now (the pickers' retry after `error`). */
  retry: () => void;
  blockUser: (blockedUserId: string) => Promise<void>;
  /** What happened to the connection (`unblockText` says it). */
  unblockUser: (blockedUserId: string) => Promise<UnblockResult>;
  blockAndDeleteConversation: (blockedUserId: string) => Promise<void>;
  isUserBlocked: (userId: string) => boolean;
  isUserBlockedByOther: (userId: string) => boolean;
  refresh: () => Promise<void>;
}

export function useBlockedUsers({
  userId,
  enableRealtime = false,
}: UseBlockedUsersOptions): UseBlockedUsersReturn {
  const [blockedUsers, setBlockedUsers] = useState<BlockedUserListItem[]>([]);
  const [blockedByUsers, setBlockedByUsers] = useState<BlockedUser[]>([]);
  const [loading, setLoading] = useState(false);
  /** The account whose lists were last read whole (`read` is for this `userId` only). */
  const [readFor, setReadFor] = useState<string | null>(null);
  const [error, setError] = useState<Error | null>(null);
  /** Moved by `retry`: the effect reads the lists again. */
  const [attempt, setAttempt] = useState(0);
  const infraTick = useInfraTick();

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    let infra: ReturnType<typeof getLocalFirstInfra>;
    try {
      infra = getLocalFirstInfra();
    } catch {
      return;
    }
    const fetch = async () => {
      try {
        setLoading(true);
        setError(null);
        const mine = await infra.blockRepo.listBlockedUsers(userId);
        if (!cancelled) setBlockedUsers(mine);
        // Others-have-blocked-me IS stored locally now: block-user fans the
        // user.blocked event to the blocked party's feed too, so the row lands
        // here. Read it so the chats/friends lists can hide a user who blocked me
        // ("invisible when blocked"). Previously hardcoded [] — the row existed
        // but was never read, so the bidirectional list filter had nothing.
        const blockedBy = await infra.blockRepo.listWhoBlockedUser(userId);
        if (!cancelled) {
          setBlockedByUsers(blockedBy);
          setReadFor(userId);
        }
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e));
        // Said by name: the pickers that wait for these lists show it, with a retry.
        // MUTATION: only the state set — a picker spins for ever on a read that failed.
        logger.error("blocks.read_failed", err);
        if (!cancelled) setError(err);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void fetch();
    if (!enableRealtime)
      return () => {
        cancelled = true;
      };
    const off = infra.emitter.on(`blocked_changed:${userId}`, () => void fetch());
    return () => {
      cancelled = true;
      off();
    };
  }, [userId, enableRealtime, infraTick, attempt]);

  const retry = useCallback(() => setAttempt(a => a + 1), []);

  const blockUser = useCallback(
    async (blockedUserId: string): Promise<void> => {
      const infra = getLocalFirstInfra();
      await blockUserUseCase({ blockerUserId: userId, blockedUserId }, infra.relations.block);
    },
    [userId],
  );

  const unblockUser = useCallback(
    async (blockedUserId: string): Promise<UnblockResult> => {
      const infra = getLocalFirstInfra();
      return unblockUserUseCase({ blockerUserId: userId, blockedUserId }, infra.relations.block);
    },
    [userId],
  );

  const blockAndDeleteConversation = useCallback(
    async (blockedUserId: string): Promise<void> => {
      const infra = getLocalFirstInfra();
      const { relations } = infra;
      await blockUser(blockedUserId);
      // The DM with them, erased without a word to them: a block is never
      // announced, so the close is the silent one.
      // Read from the contact record (C3's reader), not the `contacts` projection.
      const contact = await readContact(infra.db, blockedUserId);
      if (contact && contact.state !== "closed") {
        await closeDmSilently({ conversationId: contact.conversation_id }, relations.relation);
      }
    },
    [blockUser],
  );

  const isUserBlocked = useCallback(
    (uid: string): boolean => blockedUsers.some(b => b.blocked_user_id === uid),
    [blockedUsers],
  );

  const isUserBlockedByOther = useCallback(
    (uid: string): boolean => blockedByUsers.some(b => b.blocker_user_id === uid),
    [blockedByUsers],
  );

  const refresh = useCallback(async (): Promise<void> => {
    // `useCombinedRefreshOnFocus` calls this on every screen focus, which can
    // race against `useLocalFirstBootstrap` building the infra. Throw → caught
    // by the focus orchestrator and logged as an error. Use the non-throwing
    // variant: if infra isn't ready, the boot-time fetch in useEffect picks
    // up the data once it lands.
    const infra = tryGetLocalFirstInfra();
    if (!infra) return;
    infra.emitter.emit(`blocked_changed:${userId}`);
  }, [userId]);

  return useMemo(
    () => ({
      blockedUsers,
      blockedByUsers,
      loading,
      read: readFor === userId && userId !== "",
      error,
      retry,
      blockUser,
      unblockUser,
      blockAndDeleteConversation,
      isUserBlocked,
      isUserBlockedByOther,
      refresh,
    }),
    [
      blockedUsers,
      blockedByUsers,
      loading,
      readFor,
      userId,
      error,
      retry,
      blockUser,
      unblockUser,
      blockAndDeleteConversation,
      isUserBlocked,
      isUserBlockedByOther,
      refresh,
    ],
  );
}
