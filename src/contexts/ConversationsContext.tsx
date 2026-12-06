/**
 * ConversationsContext
 *
 * Provides a single source of truth for conversations across the app.
 * This prevents multiple components from creating duplicate subscriptions and queries.
 *
 * OPTIMIZATION: Instead of each screen creating its own useConversations hook instance,
 * all screens consume from this shared context. This reduces:
 * - Duplicate PubSub subscriptions (8x → 1x)
 * - Duplicate AppState listeners
 * - Duplicate database queries
 */

import React, { createContext, useContext, ReactNode } from "react";
import {
  useConversations,
  type UseConversationsReturn,
} from "@/presentation/hooks/useConversations";
import { useAuthUser } from "@/shared/hooks";

const ConversationsContext = createContext<UseConversationsReturn | null>(null);

interface ConversationsProviderProps {
  children: ReactNode;
}

/**
 * ConversationsProvider - Single instance of useConversations for the entire app
 *
 * Place this high in the component tree (in AppProviders) so all screens
 * share the same subscription and state.
 */
export function ConversationsProvider({ children }: ConversationsProviderProps) {
  const { userId } = useAuthUser();

  const conversationsState = useConversations({
    userId: userId || "",
  });

  return (
    <ConversationsContext.Provider value={conversationsState}>
      {children}
    </ConversationsContext.Provider>
  );
}

/**
 * Hook to consume conversations from context
 *
 * Use this instead of useConversations directly in components.
 */
export function useConversationsContext(): UseConversationsReturn {
  const context = useContext(ConversationsContext);

  if (!context) {
    throw new Error(
      "useConversationsContext must be used within a ConversationsProvider. " +
        "Make sure ConversationsProvider is in your component tree.",
    );
  }

  return context;
}
