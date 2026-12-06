import { useState, useEffect, useCallback, useRef } from "react";
import { getLocalFirstInfra, tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import { useInfraTick } from "@/presentation/hooks/useInfraReactivity";
import { useAuthUser } from "@/shared/hooks";

/**
 * Whether this chat's other member and this user block each other, kept
 * current. Read once on mount, it went stale under a chat that stays mounted:
 * unblocking from the profile opened over the chat and pressing Message goes
 * BACK to that same screen, which still said "You blocked this user" until it
 * was left and opened again.
 *
 * `blocked_changed:<self>` fires for both sides of a person block
 * (BlockRepository.emitChanged), so this one topic covers a block by either.
 */
export function useBlockStatus(otherUserId: string | undefined) {
  const { userId } = useAuthUser();
  const [isBlockedByMe, setIsBlockedByMe] = useState(false);
  const [isBlockedByOther, setIsBlockedByOther] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  // Two reads in flight (an emit during the mount read) may settle out of
  // order; only the latest one is applied.
  const latest = useRef(0);
  // Re-subscribes once the infra exists, if the chat mounted before it.
  const infraTick = useInfraTick();

  const checkBlockStatus = useCallback(async () => {
    if (!userId || !otherUserId) {
      setIsLoading(false);
      return;
    }
    const read = ++latest.current;
    try {
      const repo = getLocalFirstInfra().blockRepo;
      const [byMe, byOther] = await Promise.all([
        repo.isUserBlocked(userId, otherUserId),
        repo.isUserBlocked(otherUserId, userId),
      ]);
      if (read !== latest.current) return;
      setIsBlockedByMe(byMe);
      setIsBlockedByOther(byOther);
    } catch (error) {
      logger.error("chat.block_status_read_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (read === latest.current) setIsLoading(false);
    }
  }, [userId, otherUserId]);

  useEffect(() => {
    void checkBlockStatus();
    const infra = tryGetLocalFirstInfra();
    if (!userId || !infra) return;
    return infra.emitter.on(`blocked_changed:${userId}`, () => {
      void checkBlockStatus();
    });
  }, [checkBlockStatus, userId, infraTick]);

  return {
    isBlockedByMe,
    isBlockedByOther,
    isLoading,
    refresh: checkBlockStatus,
  };
}
