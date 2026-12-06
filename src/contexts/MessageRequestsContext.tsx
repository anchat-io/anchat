/**
 * MessageRequestsContext
 *
 * Provides a single source of truth for message requests across the app.
 * This prevents multiple components from creating duplicate subscriptions and queries.
 *
 * OPTIMIZATION: Instead of each screen creating its own useMessageRequests hook instance,
 * all screens consume from this shared context. This reduces:
 * - Duplicate PubSub subscriptions
 * - Duplicate database queries (3 queries per instance × N instances)
 * - Memory usage from duplicate state
 */

import React, { createContext, useContext, ReactNode } from "react";
import {
  useMessageRequests,
  type UseMessageRequestsReturn,
} from "@/presentation/hooks/useMessageRequests";
import { useAuthUser } from "@/shared/hooks";

// The context value IS the hook's return — an empty `interface X extends Y`
// is just an alias for Y, so say that.
type MessageRequestsContextValue = UseMessageRequestsReturn;

const MessageRequestsContext = createContext<MessageRequestsContextValue | null>(null);

interface MessageRequestsProviderProps {
  children: ReactNode;
}

/**
 * MessageRequestsProvider - Single instance of useMessageRequests for the entire app
 *
 * Place this high in the component tree (in AppProviders) so all screens
 * share the same subscription and state.
 */
export function MessageRequestsProvider({ children }: MessageRequestsProviderProps) {
  const { userId } = useAuthUser();

  // Single instance of useMessageRequests for the entire app
  // enableRealtime is always true since we want global real-time updates
  const messageRequestsState = useMessageRequests({
    userId: userId || "",
    enableRealtime: true,
  });

  return (
    <MessageRequestsContext.Provider value={messageRequestsState}>
      {children}
    </MessageRequestsContext.Provider>
  );
}

/**
 * Hook to consume message requests from context
 *
 * Use this instead of useMessageRequests directly in components.
 */
export function useMessageRequestsContext(): UseMessageRequestsReturn {
  const context = useContext(MessageRequestsContext);

  if (!context) {
    throw new Error(
      "useMessageRequestsContext must be used within a MessageRequestsProvider. " +
        "Make sure MessageRequestsProvider is in your component tree.",
    );
  }

  return context;
}
