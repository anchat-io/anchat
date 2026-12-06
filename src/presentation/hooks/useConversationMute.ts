/**
 * useConversationMute — REWRITTEN to use the local-first infra.
 */

import type { ConversationMute } from "@/db/types";
import { useCallback, useEffect, useMemo, useState } from "react";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import {
  muteConversation as muteUseCase,
  unmuteConversation as unmuteUseCase,
  type MuteDuration as UseCaseMuteDuration,
} from "@/core/use-cases/conversations";

export interface MuteDuration {
  label: string;
  value: "1h" | "8h" | "24h" | "7d" | undefined;
  hours?: number;
}

export const MUTE_DURATIONS: MuteDuration[] = [
  { label: "1 hour", value: "1h", hours: 1 },
  { label: "8 hours", value: "8h", hours: 8 },
  { label: "24 hours", value: "24h", hours: 24 },
  { label: "7 days", value: "7d", hours: 168 },
  { label: "Forever", value: undefined },
];

interface UseConversationMuteOptions {
  conversationId: string;
  userId: string;
}

interface UseConversationMuteReturn {
  isMuted: boolean;
  muteDetails: ConversationMute | null;
  loading: boolean;
  error: Error | null;
  mute: (duration?: MuteDuration) => Promise<boolean>;
  unmute: () => Promise<boolean>;
  toggleMute: (duration?: MuteDuration) => Promise<boolean>;
  refresh: () => Promise<void>;
}

function mapDuration(d?: MuteDuration): UseCaseMuteDuration {
  if (!d || d.value === undefined) return "FOREVER";
  if (d.value === "24h") return "1d";
  return d.value as UseCaseMuteDuration;
}

export function useConversationMute({
  conversationId,
  userId,
}: UseConversationMuteOptions): UseConversationMuteReturn {
  const [muteDetails, setMuteDetails] = useState<ConversationMute | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  useEffect(() => {
    if (!conversationId || !userId) return;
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
        const row = await infra.muteRepo.findByConvAndUser(conversationId, userId);
        if (!cancelled) setMuteDetails(row as unknown as ConversationMute | null);
      } catch (e) {
        if (!cancelled) setError(e as Error);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void fetch();
    const off = infra.emitter.on("conversations_changed", () => void fetch());
    return () => {
      cancelled = true;
      off();
    };
  }, [conversationId, userId]);

  const mute = useCallback(
    async (duration?: MuteDuration): Promise<boolean> => {
      const infra = getLocalFirstInfra();
      try {
        await muteUseCase(
          { conversationId, duration: mapDuration(duration) },
          { db: infra.db, records: infra.accountRecords },
        );
        return true;
      } catch (e) {
        setError(e as Error);
        return false;
      }
    },
    [conversationId],
  );

  const unmute = useCallback(async (): Promise<boolean> => {
    const infra = getLocalFirstInfra();
    try {
      await unmuteUseCase({ conversationId }, { db: infra.db, records: infra.accountRecords });
      return true;
    } catch (e) {
      setError(e as Error);
      return false;
    }
  }, [conversationId]);

  const toggleMute = useCallback(
    async (duration?: MuteDuration): Promise<boolean> => (muteDetails ? unmute() : mute(duration)),
    [muteDetails, mute, unmute],
  );

  const refresh = useCallback(async (): Promise<void> => {
    const infra = getLocalFirstInfra();
    infra.emitter.emit("conversations_changed");
  }, []);

  return useMemo(
    () => ({
      isMuted: !!muteDetails,
      muteDetails,
      loading,
      error,
      mute,
      unmute,
      toggleMute,
      refresh,
    }),
    [muteDetails, loading, error, mute, unmute, toggleMute, refresh],
  );
}
