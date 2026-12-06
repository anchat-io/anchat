/**
 * useFriends — local-first wrapper.
 * Friends = users with an ACCEPTED DIRECT conversation in the local DB.
 */

import type { User } from "@/db/types";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useInfraTick } from "./useInfraReactivity";

interface UseFriendsOptions {
  userId: string;
  excludeUserIds?: string[];
}

interface UseFriendsReturn {
  friends: User[];
  loading: boolean;
  error: Error | null;
  loadFriends: () => Promise<void>;
  searchFriends: (query: string) => Promise<void>;
}

export function useFriends({ userId, excludeUserIds = [] }: UseFriendsOptions): UseFriendsReturn {
  const [friends, setFriends] = useState<User[]>([]);
  const [allFriends, setAllFriends] = useState<User[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const presenceDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // True once the cold first load for the current (userId, excludeKey) has
  // populated. Background revalidations (presence pings, profile edits,
  // conversation changes) must keep the existing list visible — flipping
  // `loading` true on every reload makes consumers that render
  // `loading ? <spinner> : <list>` flash on every presence tick (with
  // presence near-realtime, so this fired every ~1-2s → "blinking" list).
  const hasLoadedRef = useRef(false);
  const infraTick = useInfraTick();

  const excludeKey = useMemo(() => excludeUserIds.slice().sort().join(","), [excludeUserIds]);

  // A change in the query identity is a genuine cold load again — re-arm the
  // spinner for it (e.g. user switch, or an exclude set that changes the rows).
  useEffect(() => {
    hasLoadedRef.current = false;
  }, [userId, excludeKey]);

  const loadFriends = useCallback(async () => {
    if (!userId) return;
    let infra;
    try {
      infra = getLocalFirstInfra();
    } catch {
      return;
    }
    try {
      // Spinner only on the cold first load; keep stale rows visible while
      // revalidating in the background (stale-while-revalidate).
      if (!hasLoadedRef.current) setLoading(true);
      setError(null);
      const rows = await infra.db.getAll<User>(
        `SELECT DISTINCT u.* FROM users u
         INNER JOIN conversation_participants cp1
           ON cp1.user_id = u.user_id AND cp1.left_at IS NULL
         INNER JOIN conversation_participants cp2
           ON cp2.conversation_id = cp1.conversation_id
          AND cp2.user_id = ? AND cp2.left_at IS NULL
         INNER JOIN conversations c ON c.conversation_id = cp1.conversation_id
         WHERE c.conversation_type = 'DIRECT'
           AND (c.status IS NULL OR c.status = 'ACTIVE')
           AND (cp2.acceptance_status IS NULL OR cp2.acceptance_status = 'ACCEPTED')
           AND (cp1.acceptance_status IS NULL OR cp1.acceptance_status = 'ACCEPTED')
           AND u.user_id != ?
           AND u.is_active = 1
         ORDER BY u.display_name ASC`,
        [userId, userId],
      );
      const exclude = excludeKey ? new Set(excludeKey.split(",")) : null;
      const filtered = exclude ? rows.filter(u => !exclude.has(u.user_id!)) : rows;
      setAllFriends(filtered);
      setFriends(filtered);
      hasLoadedRef.current = true;
    } catch (err) {
      setError(err as Error);
      setFriends([]);
      setAllFriends([]);
    } finally {
      setLoading(false);
    }
  }, [userId, excludeKey]);

  const searchFriends = useCallback(
    async (query: string) => {
      if (!query.trim()) {
        setFriends(allFriends);
        return;
      }
      const lower = query.toLowerCase();
      setFriends(
        allFriends.filter(
          u =>
            u.username?.toLowerCase().includes(lower) ||
            u.display_name?.toLowerCase().includes(lower),
        ),
      );
    },
    [allFriends],
  );

  useEffect(() => {
    void loadFriends();
    let infra;
    try {
      infra = getLocalFirstInfra();
    } catch {
      return;
    }
    const off = infra.emitter.on("conversations_changed", () => void loadFriends());
    // Debounced reload for high-cardinality peer signals. Shared by:
    //  - presence_changed:global: rows carry status/last_seen
    //    and the Friends screen renders an online dot, so an instant offline
    //    (kill/background) must reflect without a navigation re-mount.
    //  - users_changed: peer PROFILE edits — Ghost Trail (ghost_trail_enabled +
    //    the status=OFFLINE it sets), Screenshot Block, avatar, display_name —
    //    travel this topic via applySparseUpdate. Safe now that presence was
    //    split off users_changed onto its own topic (low-frequency profile
    //    edits only). The friends query is SELECT u.* so it picks up all of it.
    const debouncedReload = () => {
      if (presenceDebounceRef.current) clearTimeout(presenceDebounceRef.current);
      presenceDebounceRef.current = setTimeout(() => void loadFriends(), 300);
    };
    const off2 = infra.emitter.on("presence_changed:global", debouncedReload);
    const off3 = infra.emitter.on("users_changed", debouncedReload);
    return () => {
      off();
      off2();
      off3();
      if (presenceDebounceRef.current) clearTimeout(presenceDebounceRef.current);
    };
  }, [loadFriends, infraTick]);

  return useMemo(
    () => ({
      friends,
      loading,
      error,
      loadFriends,
      searchFriends,
    }),
    [friends, loading, error, loadFriends, searchFriends],
  );
}
