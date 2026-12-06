/**
 * useProfile — local-first wrapper.
 * Reads users row from local DB, writes go through `updateProfile` use case.
 */

import type { User } from "@/db/types";
import { useCallback, useEffect, useMemo, useState } from "react";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { updateProfile as updateProfileUseCase } from "@/core/use-cases/settings";

interface UseProfileOptions {
  userId: string;
  enableRealtime?: boolean;
}

interface ProfileUpdates {
  username?: string;
  display_name?: string;
  bio?: string;
  preferences?: Record<string, any>;
}

interface UseProfileReturn {
  profile: User | null;
  loading: boolean;
  error: Error | null;
  updateProfile: (updates: ProfileUpdates) => Promise<void>;
  updateBio: (bio: string) => Promise<void>;
  refresh: () => Promise<void>;
  silentRefresh?: () => Promise<void>;
}

export function useProfile({ userId }: UseProfileOptions): UseProfileReturn {
  const [profile, setProfile] = useState<User | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  // `fresh`: the row just changed — read it through the write connection, which
  // has seen the commit (UserRepository.findByIdFresh).
  const load = useCallback(
    async (fresh = false) => {
      if (!userId || !userId.trim()) {
        setProfile(null);
        return;
      }
      let infra;
      try {
        infra = getLocalFirstInfra();
      } catch {
        return;
      }
      try {
        setLoading(true);
        setError(null);
        const row = fresh
          ? await infra.userRepo.findByIdFresh(userId)
          : await infra.userRepo.findById(userId);
        setProfile((row as unknown as User) ?? null);
      } catch (err) {
        setError(err as Error);
      } finally {
        setLoading(false);
      }
    },
    [userId],
  );

  useEffect(() => {
    void load();
    let infra;
    try {
      infra = getLocalFirstInfra();
    } catch {
      return;
    }
    // `users_changed` is what the sync apply and the user repository emit when
    // this account's row changes — on another device of the account included;
    // `user_changed:<id>` only the sign-in flows. Both are heard, or a screen
    // keeps the row it read when it opened.
    const offOwn = infra.emitter.on(`user_changed:${userId}`, () => void load(true));
    const offUsers = infra.emitter.on("users_changed", (payload?: { userId?: string }) => {
      if (!payload?.userId || payload.userId === userId) void load(true);
    });
    return () => {
      offOwn();
      offUsers();
    };
  }, [userId, load]);

  const updateProfile = useCallback(
    async (updates: ProfileUpdates) => {
      if (!userId || !userId.trim()) {
        throw new Error("Cannot update profile: userId is empty");
      }
      const previous = profile;
      try {
        setError(null);
        setProfile(prev => (prev ? ({ ...prev, ...updates } as typeof prev) : prev));
        const infra = getLocalFirstInfra();
        const { preferences, ...rest } = updates;
        await updateProfileUseCase(
          { userId, changes: rest as any },
          { db: infra.db, userRepo: infra.userRepo, outbox: infra.outboxRepo },
        );
        await load(true); // read back what was just written
      } catch (err) {
        setError(err as Error);
        setProfile(previous);
        throw err;
      }
    },
    [userId, profile, load],
  );

  const updateBio = useCallback(async (bio: string) => updateProfile({ bio }), [updateProfile]);

  const refresh = useCallback(async () => {
    await load();
  }, [load]);

  return useMemo(
    () => ({
      profile,
      loading,
      error,
      updateProfile,
      updateBio,
      refresh,
      silentRefresh: refresh,
    }),
    [profile, loading, error, updateProfile, updateBio, refresh],
  );
}
