// React hook for auth service
import { useState, useEffect } from "react";
import { authStore } from "@/state/stores/authStore";
import type { AuthState } from "@/domain/auth";

/**
 * Hook to access auth state from authStore
 * Subscribes to auth state changes and provides current auth status
 * Note: Session restoration is handled by AuthProvider at app startup
 */
export function useAuthService() {
  const [authState, setAuthState] = useState<AuthState>(authStore.getState());

  // Subscribe to auth state changes
  useEffect(() => {
    const unsubscribe = authStore.subscribe(newState => {
      setAuthState(newState);
    });

    return () => {
      unsubscribe();
    };
  }, []);

  return {
    authStatus: authState.status,
    userId: authState.userId,
    walletAddress: authState.walletAddress,
    chainType: authState.chainType,
    isLoading: authState.status === "loading",
  };
}
