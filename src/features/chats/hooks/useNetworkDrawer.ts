/**
 * useNetworkDrawer Hook
 * Manage network status drawer visibility state
 * Extracted from ChatsScreen.tsx
 */

import { useState, useCallback } from "react";

interface UseNetworkDrawerReturn {
  isNetworkDrawerVisible: boolean;
  openNetworkDrawer: () => void;
  closeNetworkDrawer: () => void;
}

export function useNetworkDrawer(): UseNetworkDrawerReturn {
  const [isNetworkDrawerVisible, setIsNetworkDrawerVisible] = useState(false);

  const openNetworkDrawer = useCallback(() => {
    setIsNetworkDrawerVisible(true);
  }, []);

  const closeNetworkDrawer = useCallback(() => {
    setIsNetworkDrawerVisible(false);
  }, []);

  return {
    isNetworkDrawerVisible,
    openNetworkDrawer,
    closeNetworkDrawer,
  };
}
