/**
 * useBlockedUsersQuery / useBlockedGroupsQuery — reactive lists for the
 * blocks screens.
 */

import { useMemo } from "react";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import type { BlockedGroupListItem } from "@/data/repositories/BlockRepository";
import { useLocalQuery } from "./useLocalQuery";

const EMPTY_BG: ReadonlyArray<BlockedGroupListItem> = [];

/** `null` until the first read resolves; `[]` is "no blocked groups". */
export function useBlockedGroupsQuery(
  userId: string | null,
): ReadonlyArray<BlockedGroupListItem> | null {
  const fetcher = useMemo(
    () => async () => {
      if (!userId) return EMPTY_BG as BlockedGroupListItem[];
      const infra = getLocalFirstInfra();
      return infra.blockRepo.listBlockedGroups(userId);
    },
    [userId],
  );
  const topics = useMemo(() => (userId ? [`blocked_changed:${userId}`] : []), [userId]);
  return useLocalQuery<BlockedGroupListItem[] | null>(fetcher, topics, null);
}
