/**
 * useClipboard Hook
 * Manage clipboard operations with user feedback
 * Extracted from UserProfileScreen.tsx and ChatScreen.tsx
 */

import { useCallback } from "react";
import { showAlert } from "@/shared/alert";
import * as Clipboard from "expo-clipboard";

interface UseClipboardReturn {
  copyToClipboard: (text: string, message?: string) => Promise<void>;
}

export function useClipboard(): UseClipboardReturn {
  const copyToClipboard = useCallback(async (text: string, message = "Copied to clipboard") => {
    try {
      await Clipboard.setStringAsync(text);
      showAlert("Copied", message);
    } catch (error) {
      console.error("[useClipboard] Error copying to clipboard:", error);
      showAlert("Error", "Failed to copy to clipboard");
    }
  }, []);

  return {
    copyToClipboard,
  };
}
