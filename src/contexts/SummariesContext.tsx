/**
 * SummariesContext
 *
 * Provides a single source of truth for conversation summaries across the app.
 * This prevents multiple components from creating duplicate subscriptions and queries.
 *
 * OPTIMIZATION: Instead of each screen creating its own useSummaries hook instance,
 * all screens consume from this shared context. This reduces:
 * - Duplicate PubSub subscriptions (6x → 1x)
 * - Duplicate database queries
 * - Memory usage from duplicate state
 */

import React, { createContext, useContext, ReactNode } from "react";
import { useSummaries, type UseSummariesReturn } from "@/presentation/hooks/useSummaries";
import { useAuthUser } from "@/shared/hooks";

// The context value IS the hook's return — an empty `interface X extends Y`
// is just an alias for Y, so say that.
type SummariesContextValue = UseSummariesReturn;

const SummariesContext = createContext<SummariesContextValue | null>(null);

interface SummariesProviderProps {
  children: ReactNode;
}

/**
 * SummariesProvider - Single instance of useSummaries for the entire app
 *
 * Place this high in the component tree (in AppProviders) so all screens
 * share the same subscription and state.
 */
export function SummariesProvider({ children }: SummariesProviderProps) {
  const { userId } = useAuthUser();

  // Single instance of useSummaries for the entire app
  const summariesState = useSummaries({
    userId: userId || "",
    limit: 100,
  });

  return <SummariesContext.Provider value={summariesState}>{children}</SummariesContext.Provider>;
}

/**
 * Hook to consume summaries from context
 *
 * Use this instead of useSummaries directly in components.
 * Falls back to creating a local instance if context is not available (for testing).
 */
export function useSummariesContext(): UseSummariesReturn {
  const context = useContext(SummariesContext);

  if (!context) {
    throw new Error(
      "useSummariesContext must be used within a SummariesProvider. " +
        "Make sure SummariesProvider is in your component tree.",
    );
  }

  return context;
}
