/**
 * UsersContext
 *
 * Provides a single source of truth for user data and operations across the app.
 * This prevents multiple components from creating duplicate subscriptions and queries.
 *
 * OPTIMIZATION: Instead of each screen creating its own useUsers hook instance,
 * all screens consume from this shared context. This reduces:
 * - Duplicate AppState listeners
 * - Duplicate database queries
 *
 * NOTE: Components that need custom options (like UserSearchModal with excludeUserIds)
 * can still use the raw useUsers hook directly.
 */

import React, { createContext, useContext, ReactNode } from "react";
import { useUsers, type UseUsersReturn } from "@/presentation/hooks/useUsers";
import { useAuthUser } from "@/shared/hooks/useAuthUser";
import { useDeviceServing } from "@/providers/useDeviceServing";

const UsersContext = createContext<UseUsersReturn | null>(null);

interface UsersProviderProps {
  children: ReactNode;
}

/**
 * UsersProvider - Single instance of useUsers for the entire app
 *
 * Place this high in the component tree (in AppProviders) so all screens
 * share the same subscription and state.
 */
export function UsersProvider({ children }: UsersProviderProps) {
  // The shared list (the add-friend discovery round, the profile screen's
  // warm rows) belongs to a device that serves its account: during onboarding
  // it fetched and stored every discoverable user while the signup steps ran,
  // for nobody.
  const { userId } = useAuthUser();
  const serving = useDeviceServing(userId || undefined);
  const usersState = useUsers({ autoLoad: serving });

  return <UsersContext.Provider value={usersState}>{children}</UsersContext.Provider>;
}

/**
 * Hook to consume users from context
 *
 * Use this instead of useUsers directly in components.
 */
export function useUsersContext(): UseUsersReturn {
  const context = useContext(UsersContext);

  if (!context) {
    throw new Error(
      "useUsersContext must be used within a UsersProvider. " +
        "Make sure UsersProvider is in your component tree.",
    );
  }

  return context;
}
