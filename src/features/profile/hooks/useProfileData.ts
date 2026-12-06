/**
 * useProfileData Hook
 * Manages user profile, wallets, block status, AND the direct-conversation
 * (friendship) status loading. Extracted from UserProfileScreen.tsx.
 *
 * The friendship is resolved here, under the SAME `isLoading`, so the screen
 * never reads a not-yet-resolved `existingConversation` as "not friends" — that
 * ambiguous null-initial second async path was the "Profile Restricted" flash.
 * One source (local SQLite), one loading state.
 */

import { useEffect, useRef, useState } from "react";
import type { User, Wallet } from "@/db/types";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";

/** Minimal shape the screen reads off the direct conversation. */
type DirectConversation = { conversation_id?: string; status?: string } | null;

interface UseProfileDataReturn {
  user: User | null;
  wallets: Wallet[];
  existingConversation: DirectConversation;
  isLoading: boolean;
  isBlocked: boolean;
  setUser: (user: User | null) => void;
  setWallets: (wallets: Wallet[]) => void;
  setExistingConversation: (c: DirectConversation) => void;
  setIsLoading: (loading: boolean) => void;
  setIsBlocked: (blocked: boolean) => void;
}

export function useProfileData(
  profileUserId: string,
  userId: string | null,
  getUserById: (id: string) => Promise<User | null>,
  getWallets: (id: string) => Promise<Wallet[] | null>,
  isUserBlocked: (id: string) => boolean,
  findDirectConversation: (user1Id: string, user2Id: string) => Promise<DirectConversation>,
  // Synchronous warm-cache seeds (the user + the direct conversation are already
  // in context from the chat we navigated from) so the profile paints its FINAL
  // layout INSTANTLY — like GroupProfileScreen — with no separate loading phase.
  // Seeding the conversation too means the friendship (canViewProfile) is known
  // from frame 1, so there's no content→restricted (or chrome→content) swap.
  initialUser: User | null = null,
  initialConversation: DirectConversation = null,
): UseProfileDataReturn {
  const [user, setUser] = useState<User | null>(initialUser);
  const [wallets, setWallets] = useState<Wallet[]>([]);
  const [existingConversation, setExistingConversation] =
    useState<DirectConversation>(initialConversation);
  // If both identity and friendship are warm-seeded we can paint the real layout
  // immediately; the background refresh below still runs but never gates render.
  const seededAtMountRef = useRef(!!(initialUser && initialConversation));
  const [isLoading, setIsLoading] = useState(!seededAtMountRef.current);
  const [isBlocked, setIsBlocked] = useState(false);
  // The profile whose first load has finished. The load re-runs whenever a
  // dependency changes — `isUserBlocked` among them, which changes on every
  // block event — and a block arrives as two or three of them (the local
  // write, the server's echo, the conversation). Each re-raised the loading
  // gate, so the screen flashed to its loader that many times. Only a profile
  // not yet loaded shows the gate; a refresh of it runs silently.
  const loadedProfileRef = useRef<string | null>(null);

  useEffect(() => {
    // Cancellation token: on a rapid profile A→B switch, A's awaits could
    // resolve AFTER B's and clobber B's state (last-write-wins showing the
    // wrong user). Ignore a stale run's writes once the effect has re-run.
    let cancelled = false;
    const loadData = async () => {
      if (!profileUserId || !userId) return;

      // Don't re-raise the loading gate when we already painted from warm seeds
      // — the background refresh runs silently so the screen never flashes back
      // to a loading state. A cold (un-seeded) open still shows the gate.
      const firstLoad = loadedProfileRef.current !== profileUserId;
      if (!seededAtMountRef.current && firstLoad) setIsLoading(true);
      try {
        // The three reads are INDEPENDENT local-DB queries. They were run
        // sequentially (summed latency), which made the profile loader visibly
        // linger; run them in PARALLEL instead. `allSettled` so a secondary read
        // failing (e.g. wallets) never hides the user's identity — each result
        // is applied independently and failures are surfaced (logged), not
        // silently swallowed. The friendship still resolves under the SAME
        // `isLoading` gate, so the restricted view never renders against a
        // not-yet-resolved null (no "Restricted" flash).
        const [userRes, walletRes, convRes] = await Promise.allSettled([
          getUserById(profileUserId),
          getWallets(profileUserId),
          profileUserId !== userId
            ? findDirectConversation(userId, profileUserId)
            : Promise.resolve<DirectConversation>(null),
        ]);
        if (cancelled) return;
        if (userRes.status === "fulfilled") setUser(userRes.value || null);
        if (walletRes.status === "fulfilled") setWallets(walletRes.value || []);
        if (convRes.status === "fulfilled") setExistingConversation(convRes.value);
        setIsBlocked(isUserBlocked(profileUserId));
        const failures = [userRes, walletRes, convRes].filter(
          (r): r is PromiseRejectedResult => r.status === "rejected",
        );
        if (failures.length > 0) {
          console.error(
            "[useProfileData] partial load failure:",
            failures.map(f => f.reason),
          );
        }
      } catch (error) {
        console.error("[useProfileData] Error loading data:", error);
      } finally {
        if (!cancelled) {
          loadedProfileRef.current = profileUserId;
          setIsLoading(false);
        }
      }
    };

    loadData();
    return () => {
      cancelled = true;
    };
  }, [profileUserId, userId, getUserById, getWallets, isUserBlocked, findDirectConversation]);

  // Re-resolve the conversation when block status changes (block/unblock can
  // flip DM visibility via `left_at`). Skips the initial render — the main load
  // above already resolved it — so this fires only on an actual block toggle and
  // never touches `isLoading`.
  const blockMounted = useRef(false);
  useEffect(() => {
    if (!blockMounted.current) {
      blockMounted.current = true;
      return;
    }
    if (!profileUserId || !userId || profileUserId === userId) return;
    let cancelled = false;
    findDirectConversation(userId, profileUserId).then(c => {
      if (!cancelled) setExistingConversation(c);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-resolve only on block toggle
  }, [isBlocked]);

  // The profile follows its user's row: a name, bio, avatar or Ghost Trail
  // changed on any device arrives by sync as `users_changed` with the user's id.
  // Read through the write connection — it has seen the commit the event follows
  // (UserRepository.findByIdFresh).
  useEffect(() => {
    if (!profileUserId) return;
    let infra;
    try {
      infra = getLocalFirstInfra();
    } catch {
      return;
    }
    const { emitter, userRepo } = infra;
    let cancelled = false;
    const off = emitter.on("users_changed", (payload?: { userId?: string }) => {
      if (payload?.userId && payload.userId !== profileUserId) return;
      userRepo
        .findByIdFresh(profileUserId)
        .then(row => {
          if (!cancelled) setUser((row as unknown as User) ?? null);
        })
        .catch(err =>
          logger.error("profile.user_reread_failed", { profileUserId, error: String(err) }),
        );
    });
    return () => {
      cancelled = true;
      off();
    };
  }, [profileUserId]);

  return {
    user,
    wallets,
    existingConversation,
    isLoading,
    isBlocked,
    setUser,
    setWallets,
    setExistingConversation,
    setIsLoading,
    setIsBlocked,
  };
}
