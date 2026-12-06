/**
 * useSenderTiers
 *
 * The server-authoritative tier of the people whose messages the open chat
 * shows, for the badge beside a name. Nothing else: a sender's NAME
 * and AVATAR are not read here. They travel on the message itself —
 * `message.sender`, the row the enriched read joins (`MessageRepository.
 * listByConversationEnriched` / `findByIdEnriched`) — so they follow
 * `users_changed` through `useMessages`' re-query and there is no second store
 * to keep in step with it.
 *
 * The store this replaces, `useMessageSenders`, held its own `senders` map seeded
 * from a module-scope cache and refreshed by its own `users_changed` listener.
 * That listener only replaced a user the map ALREADY held. A member whose
 * profile was not on this device when the chat opened (a private group's member
 * who is not a friend — their profile arrives on the conversation's topic after
 * the first messages) was never in the map, so when the profile landed the
 * listener dropped it as "not a current sender" and the bubble stayed nameless
 * and faceless until the chat was re-opened. The name was in the database; the
 * second source never looked at it.
 */

import { useEffect, useMemo, useState } from "react";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { subscriptionService } from "@/features/subscription/services/SubscriptionService";
import { useTierRefreshTick } from "@/features/subscription/hooks/useTierRefreshTick";
import type { Tier } from "@/features/subscription/types";
import type { User } from "@/db/types";

/** The bundled sender row of each message, one per distinct user, in list order. */
function sendersOf(messages: readonly { sender_id?: string; sender?: User | null }[]): User[] {
  const byId = new Map<string, User>();
  for (const m of messages) {
    const sender = m.sender;
    if (sender?.user_id && !byId.has(sender.user_id)) byId.set(sender.user_id, sender);
  }
  return [...byId.values()];
}

/** The same tiers are no new state: a re-ask answered from the cache must not redraw the chat. */
function sameTiers(a: Map<string, Tier>, b: Map<string, Tier>): boolean {
  if (a.size !== b.size) return false;
  for (const [id, tier] of a) if (b.get(id) !== tier) return false;
  return true;
}

export function useSenderTiers(
  messages: readonly { sender_id?: string; sender?: User | null }[],
): Map<string, Tier> {
  const [senderTiers, setSenderTiers] = useState<Map<string, Tier>>(() => new Map());

  // Null once the account's stack is torn down: the chat can still be
  // mounted for a moment. Nothing is read until an infra is back.
  const infra = useInfra();

  const users = useMemo(() => sendersOf(messages), [messages]);

  // Re-resolved when the SET of senders changes (a profile arriving adds one),
  // not on every message, and when the server announces that a sender's tier
  // changed (below): SubscriptionService caches (5-min success / 30-s failure)
  // and the announcement drops the entry.
  const usersKey = useMemo(
    () =>
      users
        .map(u => u.user_id)
        .sort()
        .join(","),
    [users],
  );
  // Moves when the server announced a change of one sender's tier: a
  // chat that stays open drew the badge it first resolved.
  const refresh = useTierRefreshTick(useMemo(() => users.map(u => u.user_id), [users]));
  useEffect(() => {
    if (!infra || users.length === 0) return;
    let cancelled = false;
    void subscriptionService.resolveTiersForUsers(users).then(map => {
      if (!cancelled) setSenderTiers(prev => (sameTiers(prev, map) ? prev : map));
    });
    return () => {
      cancelled = true;
    };
    // `users` is read through `usersKey`: a new array of the same people is no new question.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [usersKey, infra, refresh]);

  return senderTiers;
}
