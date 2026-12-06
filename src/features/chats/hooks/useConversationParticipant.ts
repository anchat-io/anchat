/**
 * useConversationParticipant Hook
 * Resolves the "other user" in a direct conversation
 * Extracted from ChatScreen.tsx
 */

import { useMemo } from "react";
import type { Conversation, User } from "@/db/types";

interface UseConversationParticipantReturn {
  otherUser: User | null;
}

export function useConversationParticipant(
  conversation: Conversation | null,
  participants: User[],
  userId: string | null,
): UseConversationParticipantReturn {
  // Synchronous derivation (useMemo, not useState+useEffect): when the inputs
  // are warm (cached conversation + participants on a re-open), the other user
  // is resolved DURING render so the DM header title/avatar paint on the first
  // frame instead of one tick later. Pure projection of props — no I/O.
  const otherUser = useMemo<User | null>(() => {
    if (conversation?.conversation_type === "DIRECT" && participants.length > 0 && userId) {
      return participants.find(p => p.user_id !== userId) ?? null;
    }
    return null;
  }, [conversation, participants, userId]);

  return {
    otherUser,
  };
}
