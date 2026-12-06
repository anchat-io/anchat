/**
 * useChatPresence — the DM peer's presence, read from the local users table,
 * which the door poll (`door.presence` every 20 s while the chat
 * is open) writes.
 */

import type { User, UserStatus } from "@/db/types";
import { useEffect, useMemo, useState } from "react";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";

interface UseChatPresenceOptions {
  conversationId: string;
  currentUserId: string;
  participants?: User[];
  /** A DIRECT conversation: the only kind whose peer's presence is polled. */
  isDirect: boolean;
}

interface UseChatPresenceReturn {
  otherUserId: string | null;
  otherUserStatus: UserStatus | null;
  otherUserLastSeen: string | null;
}

export function useChatPresence({
  conversationId,
  currentUserId,
  participants = [],
  isDirect,
}: UseChatPresenceOptions): UseChatPresenceReturn {
  const [otherUserStatus, setOtherUserStatus] = useState<UserStatus | null>(null);
  const [otherUserLastSeen, setOtherUserLastSeen] = useState<string | null>(null);

  const otherUserId = useMemo(() => {
    if (participants.length === 2) {
      return participants.find(p => p.user_id !== currentUserId)?.user_id ?? null;
    }
    return null;
  }, [participants, currentUserId]);

  // Load other user presence from local DB
  useEffect(() => {
    if (!otherUserId) return;
    let infra;
    try {
      infra = getLocalFirstInfra();
    } catch {
      return;
    }
    const load = async () => {
      try {
        const row = await infra.db.get<{ status: UserStatus | null; last_seen: string | null }>(
          `SELECT status, last_seen FROM users WHERE user_id = ?`,
          [otherUserId],
        );
        if (row) {
          // NULL is "nothing known" — a peer this device stopped hearing — and stays so: OFFLINE would be a fact it lacks.
          setOtherUserStatus(row.status);
          setOtherUserLastSeen(row.last_seen || null);
        }
      } catch {
        // best-effort
      }
    };
    void load();
    // Presence now fires on `presence_changed:global` (decoupled from the
    // message-list-churning `users_changed`); keep users_changed for profile rows.
    const off = infra.emitter.on("users_changed", () => void load());
    const offPresence = infra.emitter.on("presence_changed:global", () => void load());
    const interval = setInterval(load, 15000);
    return () => {
      off();
      offPresence();
      clearInterval(interval);
    };
  }, [otherUserId]);

  // The peer's presence, read through their door: every 20 s
  // while this DM is open. The answer lands in `users` (the load above reads
  // it); a hidden answer or no open door is written as nothing known. There is
  // no "in this chat now" any more: it rode the per-conversation room ping,
  // which told the server who was in which chat with whom, and is gone with it.
  useEffect(() => {
    if (!isDirect || !otherUserId) return;
    let infra;
    try {
      infra = getLocalFirstInfra();
    } catch {
      return;
    }
    // A chat opened from a push can mount before the device's relations are
    // built: the poll starts when they are, never before (reading them early
    // throws RelationsNotWiredError out of this effect).
    const ready = infra;
    let stop: (() => void) | null = null;
    let disposed = false;
    void ready.whenRelationsWired().then(wired => {
      if (!wired || disposed) return;
      stop = ready.relations.presence.watchOpenChat(otherUserId);
    });
    return () => {
      disposed = true;
      stop?.();
    };
  }, [isDirect, otherUserId]);

  // TYPING IS GONE.
  //
  // Removed whole rather than hidden: the header was its only renderer, so
  // leaving the machinery would have meant an RPC on every keystroke and a
  // per-conversation subscription feeding something nobody could see.
  //
  // The metadata mattered more than the traffic. `typing.update` told the
  // server WHEN someone was writing, including the messages they thought
  // better of and never sent — a behavioural signal the app had no use for and
  // no way to show. In a product whose point is that the server learns as
  // little as possible, that is the wrong default to keep running for a
  // feature nobody is looking at.
  //
  // The status dot stays. It is presence, not typing; typing only borrowed it.
  //
  // `typing-update` is gone from both environments: deleted on
  // devnet and testnet, and the op dropped from rpc-router's async allowlist
  // in the same c-shared redeploy. Nothing server-side answers `typing.update`
  // any more, so re-adding a typing indicator means shipping a new function,
  // not re-pointing at an idle one — and the metadata argument above applies
  // to that decision first.

  return useMemo(
    () => ({ otherUserId, otherUserStatus, otherUserLastSeen }),
    [otherUserId, otherUserStatus, otherUserLastSeen],
  );
}
