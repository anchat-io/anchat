/**
 * useAuthUser Hook
 * Get current authenticated user from auth store
 */

import { useState, useEffect } from "react";
import { authStore } from "@/state/stores/authStore";

export function useAuthUser() {
  const [state, setState] = useState(authStore.getState());

  useEffect(() => {
    const unsubscribe = authStore.subscribe(setState);
    return () => {
      unsubscribe();
    };
  }, []);

  return {
    userId: state.userId,
    walletAddress: state.walletAddress,
    chainType: state.chainType,
    isAuthenticated: state.status === "authenticated",
  };
}
