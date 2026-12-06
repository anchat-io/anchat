/**
 * useBootFlags - Simple AsyncStorage-based boot optimization
 *
 * Prevents redundant initializations across app reloads by persisting flags:
 * - encryptionDone: encryption upsert already completed for this user/version
 * - conversationsLoaded: conversation subscriptions already completed
 *
 * Flags are cleared on version change or user switch.
 */

import { useEffect, useState } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";

interface BootFlags {
  encryptionDone?: boolean;
  conversationsLoaded?: boolean;
  timestamp?: number;
  userId?: string;
  appVersion?: string;
}

const BOOT_FLAGS_KEY = "boot_flags_v2";

export function useBootFlags(userId?: string, appVersion?: string) {
  const [flags, setFlags] = useState<BootFlags>({});

  // Load flags on mount
  useEffect(() => {
    const loadFlags = async () => {
      try {
        const raw = await AsyncStorage.getItem(BOOT_FLAGS_KEY);
        if (raw) {
          const parsed = JSON.parse(raw) as BootFlags;
          // Reset flags if user changed or app version changed
          if (
            parsed.userId !== userId ||
            parsed.appVersion !== appVersion ||
            !parsed.timestamp ||
            Date.now() - parsed.timestamp > 3600000 // 1 hour stale
          ) {
            await AsyncStorage.removeItem(BOOT_FLAGS_KEY);
            setFlags({});
          } else {
            setFlags(parsed);
          }
        }
      } catch (e) {
        // Ignore errors; start fresh
      }
    };
    loadFlags();
  }, [userId, appVersion]);

  const setFlag = async (key: keyof BootFlags, value: any) => {
    const newFlags = { ...flags, [key]: value, timestamp: Date.now(), userId, appVersion };
    setFlags(newFlags);
    try {
      await AsyncStorage.setItem(BOOT_FLAGS_KEY, JSON.stringify(newFlags));
    } catch (e) {
      console.warn("[useBootFlags] Failed to persist flags:", e);
    }
  };

  const clearFlags = async () => {
    setFlags({});
    try {
      await AsyncStorage.removeItem(BOOT_FLAGS_KEY);
    } catch (e) {
      console.warn("[useBootFlags] Failed to clear flags:", e);
    }
  };

  return { flags, setFlag, clearFlags };
}
