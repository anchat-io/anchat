/**
 * useChatScrollTracking
 * Tracks scroll position and new message counts for the scroll-to-bottom button
 */

import { useState, useEffect, useRef, useCallback } from "react";

interface UseChatScrollTrackingOptions {
  messages: Array<{
    message_id?: string;
    sender_id?: string;
    created_seq?: number | null;
    sent_at?: string | null;
  }>;
  currentUserId: string | undefined;
  keyboardHeight: number;
  /** The list is the live window: only there can a newer newest message be an arrival. */
  isLive: boolean;
  /** The chat or room shown: a switch starts the button over (it is the list's, not the screen's). */
  conversationId: string;
}

/**
 * Sent at or after `ms`. A time is UTC: ISO with its zone, or SQLite's "YYYY-MM-DD HH:MM:SS"
 * with none (read as UTC, never as local time). Unknown is not.
 */
function sentAfter(sentAt: string | null | undefined, ms: number): boolean {
  if (!sentAt) return false;
  const iso = sentAt.replace(" ", "T");
  const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : `${iso}Z`);
  return Number.isFinite(t) && t >= ms;
}

export function useChatScrollTracking({
  messages,
  currentUserId,
  keyboardHeight,
  isLive,
  conversationId,
}: UseChatScrollTrackingOptions) {
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [newMessagesCount, setNewMessagesCount] = useState(0);
  const newestMessageIdRef = useRef<string | undefined>(undefined);
  const newestSeqRef = useRef<number | null>(null);
  // When this screen opened: a message sent before it is not an arrival, whatever the window
  // read after the open brings (a cached window then the database's newer rows).
  const openedAtRef = useRef(Date.now());

  // Determine if keyboard is open
  const isKeyboardOpen = keyboardHeight > 0;

  // Show scroll down button only when scrolled up AND keyboard is closed
  const shouldShowScrollButton = showScrollToBottom && !isKeyboardOpen;

  // Handle scroll event
  const handleScroll = useCallback(
    (contentOffsetY: number) => {
      // If we've scrolled up more than 200px (offset increases when scrolling up in inverted list)
      if (contentOffsetY > 200 && !showScrollToBottom) {
        setShowScrollToBottom(true);
      } else if (contentOffsetY <= 200 && showScrollToBottom) {
        setShowScrollToBottom(false);
      }
    },
    [showScrollToBottom],
  );

  // Track new messages while scrolled up. An ARRIVAL only: the live window's
  // newest message moved to a later position in the conversation. A window that grew newer
  // (after a jump, a filled gap, a page) or was read again shows OLD messages at its newest end,
  // and counting those said "new messages" for messages long read.
  useEffect(() => {
    if (messages.length > 0) {
      const newest = messages[0];
      const seq = newest.created_seq ?? null;
      const prevSeq = newestSeqRef.current;
      if (
        isLive &&
        showScrollToBottom &&
        newestMessageIdRef.current !== undefined &&
        newest.message_id !== newestMessageIdRef.current &&
        seq !== null &&
        prevSeq !== null &&
        seq > prevSeq &&
        newest.sender_id !== currentUserId &&
        sentAfter(newest.sent_at, openedAtRef.current)
      ) {
        setNewMessagesCount(prev => prev + 1);
      }
      newestMessageIdRef.current = newest.message_id;
      if (seq !== null) newestSeqRef.current = seq;
    }
  }, [messages, showScrollToBottom, currentUserId, isLive]);

  // Another chat or room: a room switch keeps this screen, and the button,
  // shown because the PREVIOUS room was scrolled up, stood over the new room's bottom. Its list
  // starts at the bottom: the button, the count and what counts as new start over.
  useEffect(() => {
    setShowScrollToBottom(false);
    setNewMessagesCount(0);
    newestMessageIdRef.current = undefined;
    newestSeqRef.current = null;
    openedAtRef.current = Date.now();
  }, [conversationId]);

  // Reset count when scrolled to bottom
  useEffect(() => {
    if (!showScrollToBottom) {
      setNewMessagesCount(0);
    }
  }, [showScrollToBottom]);

  return {
    showScrollToBottom,
    shouldShowScrollButton,
    newMessagesCount,
    handleScroll,
    isKeyboardOpen,
  };
}
