/**
 * useLocalQuery — generic reactive read hook over local DB.
 *
 * Subscribes to one or more change-emitter topics. When any fires, re-runs
 * the fetcher and replaces the returned value. Cancellable on unmount.
 *
 * Use sparingly directly — the entity-specific hooks (useMessagesQuery,
 * useConversationsQuery, etc.) wrap this for type safety and topic scoping.
 *
 */

import { useEffect, useRef, useState } from "react";
import { useInfra } from "./useInfraReactivity";

export function useLocalQuery<T>(fetcher: () => Promise<T>, topics: string[], initial: T): T {
  const [value, setValue] = useState<T>(initial);
  // Use ref to keep the latest fetcher without restarting subscription
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  // Null once the account's stack is torn down: the query keeps the
  // value it has and reads nothing until an infra is back.
  const infra = useInfra();

  useEffect(() => {
    if (!infra) return;
    let cancelled = false;

    const refresh = async () => {
      try {
        const next = await fetcherRef.current();
        if (!cancelled) setValue(next);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error("[useLocalQuery] fetch failed", err);
      }
    };

    void refresh();

    const unsubs = topics.map(t => infra.emitter.on(t, () => void refresh()));
    return () => {
      cancelled = true;
      unsubs.forEach(u => u());
    };
    // Topics array contents matter, not identity — caller passes a stable array
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [topics.join("|"), infra]);

  return value;
}
