/**
 * BlockedUsersContext
 *
 * Provides a single source of truth for blocked users across the app.
 * This prevents multiple components from creating duplicate subscriptions and queries.
 *
 * OPTIMIZATION: Instead of each screen creating its own useBlockedUsers hook instance,
 * all screens consume from this shared context. This reduces:
 * - Duplicate PubSub subscriptions (2x → 1x)
 * - Duplicate database queries (2 queries per instance × N instances)
 */

import React, { createContext, useContext, ReactNode } from "react";
import { useBlockedUsers, type UseBlockedUsersReturn } from "@/presentation/hooks/useBlockedUsers";
import { useAuthUser } from "@/shared/hooks";

const BlockedUsersContext = createContext<UseBlockedUsersReturn | null>(null);

interface BlockedUsersProviderProps {
  children: ReactNode;
}

/**
 * BlockedUsersProvider - Single instance of useBlockedUsers for the entire app
 *
 * Place this high in the component tree (in AppProviders) so all screens
 * share the same subscription and state.
 */
export function BlockedUsersProvider({ children }: BlockedUsersProviderProps) {
  const { userId } = useAuthUser();

  const blockedUsersState = useBlockedUsers({
    userId: userId || "",
    enableRealtime: true,
  });

  return (
    <BlockedUsersContext.Provider value={blockedUsersState}>
      {children}
    </BlockedUsersContext.Provider>
  );
}

/**
 * Hook to consume blocked users from context
 *
 * Use this instead of useBlockedUsers directly in components
 * that need the shared blocked/blockedBy lists.
 */
export function useBlockedUsersContext(): UseBlockedUsersReturn {
  const context = useContext(BlockedUsersContext);

  if (!context) {
    throw new Error(
      "useBlockedUsersContext must be used within a BlockedUsersProvider. " +
        "Make sure BlockedUsersProvider is in your component tree.",
    );
  }

  return context;
}
