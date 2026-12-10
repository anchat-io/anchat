/**
 * useChatScreenshotGuard — resolves whether the currently-open chat should
 * have native screenshot blocking active, and what label to surface.
 *
 * Logic (unified on held data — no network, no peer-private reads):
 *   - GROUP : active when `conversation.screenshot_block_enabled === 1`
 *             (admin-controlled, synced to all members).
 *   - DIRECT: active when EITHER participant's flag
 *             `users.screenshot_block_enabled === 1`. The peer's flag lives in
 *             the `full` blob of their ENCRYPTED PROFILE and
 *             `ProfileSync` writes it to the peer's local `users` row, so each
 *             device reads the OTHER party's intent from its own row.
 *             Tier was enforced server-side when the flag was set, so the
 *             value is authoritative — no client-side tier check.
 *
 *             FAIL-CLOSED (`peer-flags-unknown`): a DM whose peer's `full`
 *             profile this device does not hold yet — no key, a stale key, only
 *             the `card` (which never carries the flag) — has no flag to read,
 *             and a missing flag must not read as "off". The guard stays ON until
 *             it is held, and says why (`state`), as a state and not an error.
 *
 * Returns { active, sourceLabel }. ChatScreen owns the native acquire/release
 * side effect (it knows when the screen is mounted); this hook is pure derive.
 * It re-derives whenever `participants` / `conversation` change — and
 * `useConversation` re-queries those on `users_changed`, so a synced profile
 * update re-engages protection live without reopening the chat.
 */

import { useMemo } from "react";
import type { Conversation, User } from "@/db/types";
import { PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";
import { holdsProfile, knownPeerName } from "@/shared/formatters/userDisplay";

/** Why the guard is on (or off) — two facts that must not share one representation. */
export type ScreenshotGuardState =
  | "off"
  | "group-setting"
  | "peer-setting"
  | "own-setting"
  /** The DM peer's `full` profile is not held, so their flag is unknown. */
  | "peer-flags-unknown";

export interface ChatScreenshotGuard {
  active: boolean;
  /** Human-readable origin of the protection. e.g. "@kostas", "Group setting". */
  sourceLabel: string;
  state: ScreenshotGuardState;
}

const INACTIVE: ChatScreenshotGuard = { active: false, sourceLabel: "", state: "off" };

const hasScreenshotBlock = (u: Pick<User, "screenshot_block_enabled">): boolean =>
  Number(u.screenshot_block_enabled ?? 0) === 1;

/**
 * The rule for a set of people (a DM's two, a call's up to four): ON when any person's
 * flag is on, or when any other person's row is missing (`null`) or their `full` profile
 * is not held — their flag is then unknown, and an unknown flag is not "off".
 */
export function personGuard(
  self: User | null | undefined,
  others: ReadonlyArray<User | null>,
): ChatScreenshotGuard {
  const knows = (u: User) => holdsProfile(u) && u.profile_tier === PROFILE_TIER_FULL;
  // The peer's flag is only KNOWN once their `full` profile is held. Until
  // then the screen stays secured (`peer-flags-unknown`).
  if (others.some(o => o !== null && !knows(o))) {
    return { active: true, sourceLabel: "Other participant", state: "peer-flags-unknown" };
  }
  // Prefer naming the OTHER party — that's the usual reason the local user
  // can't screenshot. Fall back to a generic label for self-only.
  const other = others.find((o): o is User => o !== null && hasScreenshotBlock(o));
  if (other) {
    const name = knownPeerName(other);
    return { active: true, sourceLabel: name || "Other participant", state: "peer-setting" };
  }
  if (self && hasScreenshotBlock(self)) {
    return { active: true, sourceLabel: "Your privacy setting", state: "own-setting" };
  }
  if (others.some(o => o === null)) {
    return { active: true, sourceLabel: "Other participant", state: "peer-flags-unknown" };
  }
  return INACTIVE;
}

export function deriveScreenshotGuard(
  conversation: Conversation | null,
  participants: User[],
  currentUserId: string | undefined,
): ChatScreenshotGuard {
  if (!conversation) return INACTIVE;

  // GROUP: a single conversation-level flag protects everyone (admin set it).
  if (conversation.conversation_type === "GROUP") {
    return Number(conversation.screenshot_block_enabled ?? 0) === 1
      ? { active: true, sourceLabel: "Group setting", state: "group-setting" }
      : INACTIVE;
  }

  // DIRECT: protect if EITHER party turned on their profile flag. Both
  // parties' profiles are held locally, so this reads the peer's intent. A DM
  // whose peer row this device does not hold at all reads as an unknown peer:
  // an absent row is not an "off" flag either.
  if (conversation.conversation_type === "DIRECT") {
    const self = participants.find(p => p.user_id === currentUserId) ?? null;
    const others = participants.filter(p => p.user_id !== currentUserId);
    // MUTATION: no peer row read as "off" — the guard falls to this account's own flag.
    return personGuard(self, others.length > 0 ? others : [null]);
  }

  return INACTIVE;
}

export function useChatScreenshotGuard(
  conversation: Conversation | null,
  participants: User[],
  currentUserId: string | undefined,
): ChatScreenshotGuard {
  return useMemo<ChatScreenshotGuard>(
    () => deriveScreenshotGuard(conversation, participants, currentUserId),
    [
      conversation?.conversation_type,
      conversation?.screenshot_block_enabled,
      currentUserId,
      // Re-derive when any participant's flag (or identity) changes.
      participants
        .map(
          p =>
            `${p.user_id}:${Number(p.screenshot_block_enabled ?? 0)}:${p.profile_state ?? "held"}:${p.profile_tier ?? "none"}`,
        )
        .join("|"),
    ],
  );
}
