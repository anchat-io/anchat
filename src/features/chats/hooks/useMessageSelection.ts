/**
 * useMessageSelection Hook
 *
 * Manages multi-select mode for messages, enabling bulk operations like deletion.
 * Follows the pattern established by useUserSearchFlow.
 */

import { useCallback, useState, useRef } from "react";
import * as Haptics from "expo-haptics";

interface UseMessageSelectionReturn {
  // State
  isSelectionMode: boolean;
  selectedMessageIds: Set<string>;
  selectedCount: number;

  // Actions
  enterSelectionMode: (initialMessageId?: string) => void;
  exitSelectionMode: () => void;
  toggleMessageSelection: (messageId: string) => void;
  selectAll: (messageIds: string[]) => void;
  clearSelection: () => void;
  isMessageSelected: (messageId: string) => boolean;
}

export function useMessageSelection(): UseMessageSelectionReturn {
  const [isSelectionMode, setIsSelectionMode] = useState(false);
  const [selectedMessageIds, setSelectedMessageIds] = useState<Set<string>>(new Set());

  // Use ref to track selection for stable callback
  const selectedIdsRef = useRef<Set<string>>(selectedMessageIds);
  selectedIdsRef.current = selectedMessageIds;

  const selectedCount = selectedMessageIds.size;

  /**
   * Enter selection mode, optionally selecting an initial message
   */
  const enterSelectionMode = useCallback((initialMessageId?: string) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    setIsSelectionMode(true);
    if (initialMessageId) {
      setSelectedMessageIds(new Set([initialMessageId]));
    }
  }, []);

  /**
   * Exit selection mode and clear all selections
   */
  const exitSelectionMode = useCallback(() => {
    setIsSelectionMode(false);
    setSelectedMessageIds(new Set());
  }, []);

  /**
   * Toggle selection of a specific message
   */
  const toggleMessageSelection = useCallback((messageId: string) => {
    Haptics.selectionAsync();
    setSelectedMessageIds(prev => {
      const next = new Set(prev);
      if (next.has(messageId)) {
        next.delete(messageId);
      } else {
        next.add(messageId);
      }
      return next;
    });
  }, []);

  /**
   * Select all provided message IDs
   */
  const selectAll = useCallback((messageIds: string[]) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setSelectedMessageIds(new Set(messageIds));
  }, []);

  /**
   * Clear all selections (but stay in selection mode)
   */
  const clearSelection = useCallback(() => {
    setSelectedMessageIds(new Set());
  }, []);

  /**
   * Check if a specific message is selected - stable callback using ref
   */
  const isMessageSelected = useCallback(
    (messageId: string) => selectedIdsRef.current.has(messageId),
    [],
  );

  return {
    isSelectionMode,
    selectedMessageIds,
    selectedCount,
    enterSelectionMode,
    exitSelectionMode,
    toggleMessageSelection,
    selectAll,
    clearSelection,
    isMessageSelected,
  };
}
