/**
 * useStorageSettings
 * Hook for managing storage settings with persistence
 */

import { useState, useEffect, useCallback } from "react";
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";

export const STORAGE_SETTINGS_KEY = "@anchat:storage_settings";

export interface StorageSettings {
  maxStorageMB: 100 | 250 | 500 | 1000 | -1; // -1 = no limit
  keepMedia: {
    privateChats: 3 | 7 | 30 | -1; // days, -1 = forever
    // Groups AND their rooms (rooms are stored as conversation_type CHANNEL but
    // belong to the parent group → same retention bucket).
    groups: 3 | 7 | 30 | -1;
  };
}

export const DEFAULT_SETTINGS: StorageSettings = {
  maxStorageMB: 500,
  keepMedia: {
    privateChats: 30, // 1 month
    groups: 7, // 1 week (also covers group rooms)
  },
};

export function useStorageSettings() {
  const [settings, setSettings] = useState<StorageSettings>(DEFAULT_SETTINGS);
  const [isLoading, setIsLoading] = useState(true);

  // Load settings from the phone store
  useEffect(() => {
    const loadSettings = async () => {
      try {
        const stored = await phoneStorage.getItem(STORAGE_SETTINGS_KEY);
        if (stored) {
          const parsed = JSON.parse(stored) as StorageSettings;
          setSettings({ ...DEFAULT_SETTINGS, ...parsed });
        }
      } catch (error) {
        console.warn("[useStorageSettings] Error loading settings:", error);
      } finally {
        setIsLoading(false);
      }
    };

    loadSettings();
  }, []);

  // Save settings to the phone store
  const saveSettings = useCallback(async (newSettings: StorageSettings) => {
    try {
      await phoneStorage.setItem(STORAGE_SETTINGS_KEY, JSON.stringify(newSettings));
      setSettings(newSettings);
    } catch (error) {
      console.error("[useStorageSettings] Error saving settings:", error);
    }
  }, []);

  // Update a single setting
  const updateSetting = useCallback(
    <K extends keyof StorageSettings>(key: K, value: StorageSettings[K]) => {
      const newSettings = { ...settings, [key]: value };
      saveSettings(newSettings);
    },
    [settings, saveSettings],
  );

  // Update keep media setting for specific chat type
  const updateKeepMedia = useCallback(
    (chatType: keyof StorageSettings["keepMedia"], days: 3 | 7 | 30 | -1) => {
      const newSettings = {
        ...settings,
        keepMedia: {
          ...settings.keepMedia,
          [chatType]: days,
        },
      };
      saveSettings(newSettings);
    },
    [settings, saveSettings],
  );

  // Reset to defaults
  const resetToDefaults = useCallback(() => {
    saveSettings(DEFAULT_SETTINGS);
  }, [saveSettings]);

  // Get max storage in bytes
  const getMaxStorageBytes = useCallback(() => {
    if (settings.maxStorageMB === -1) return Infinity;
    return settings.maxStorageMB * 1024 * 1024;
  }, [settings.maxStorageMB]);

  return {
    settings,
    isLoading,
    updateSetting,
    updateKeepMedia,
    resetToDefaults,
    getMaxStorageBytes,
  };
}
