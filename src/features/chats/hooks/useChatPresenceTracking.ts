/**
 * useChatPresenceTracking
 * Tracks when the other user was last seen in chat for accurate "last seen" display
 * Fixes the issue where DB last_seen is stale when user goes offline
 */

import { useState, useEffect, useRef, useMemo } from "react";
import { isPresenceUnknown } from "@/presentation/hooks/presenceFreshness";

interface UseChatPresenceTrackingOptions {
  isOtherUserInChat: boolean;
  otherUserStatus: string | undefined;
  otherUserLastSeen: string | null | undefined;
}

export function useChatPresenceTracking({
  isOtherUserInChat,
  otherUserStatus,
  otherUserLastSeen,
}: UseChatPresenceTrackingOptions) {
  // Track when the other user was last seen (for accurate "last seen" display)
  const [lastSeenInChat, setLastSeenInChat] = useState<string | null>(null);
  const wasOnlineRef = useRef(false);

  // Nothing known of their presence: this device stopped hearing them (a
  // block, the DM gone). Not "offline since now" — that would
  // stamp a last seen nobody reported.
  const unknown = isPresenceUnknown(isOtherUserInChat, otherUserStatus, otherUserLastSeen);

  useEffect(() => {
    if (unknown) {
      wasOnlineRef.current = false;
      setLastSeenInChat(null);
      return;
    }
    const isCurrentlyOnline = isOtherUserInChat || otherUserStatus === "ONLINE";

    if (isCurrentlyOnline) {
      // User is currently online - mark as present
      wasOnlineRef.current = true;
    } else if (wasOnlineRef.current) {
      // User just went offline - record the timestamp
      setLastSeenInChat(new Date().toISOString());
      wasOnlineRef.current = false;
    }
  }, [isOtherUserInChat, otherUserStatus, unknown]);

  // Compute effective last seen: use recent in-chat timestamp if available, otherwise fall back to DB
  const effectiveLastSeen = useMemo(() => {
    if (unknown) return null;
    if (isOtherUserInChat || otherUserStatus === "ONLINE") {
      return null; // Currently online, no need to show "last seen"
    }
    // If we have a recent "left chat" timestamp, use it
    if (lastSeenInChat) {
      return lastSeenInChat;
    }
    // Fall back to DB value
    return otherUserLastSeen;
  }, [isOtherUserInChat, otherUserStatus, lastSeenInChat, otherUserLastSeen, unknown]);

  return {
    effectiveLastSeen,
    lastSeenInChat,
  };
}
