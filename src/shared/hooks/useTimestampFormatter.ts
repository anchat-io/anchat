/**
 * useTimestampFormatter Hook
 * Format timestamps for display (e.g., "1h", "2d", "now")
 * Extracted from ChatListItem.tsx
 */

import { useCallback } from "react";
import { formatChatTimestamp } from "@/shared/formatters/time";

interface UseTimestampFormatterReturn {
  formatTimestamp: (timestamp: string) => string;
}

export function useTimestampFormatter(): UseTimestampFormatterReturn {
  const formatTimestamp = useCallback((timestamp: string): string => {
    return formatChatTimestamp(new Date(timestamp), { nowLabel: "now" });
  }, []);

  return { formatTimestamp };
}
