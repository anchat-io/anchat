/**
 * The intro doors a private lookup found, in memory only, until the person
 * acts on the result.
 *
 * A lookup (C5's `privateLookup`) opens a sealed intro record and learns the
 * account's id and its intro door. The door is what a request is deposited
 * through, so the screen that sends the request must have it — and nothing
 * else should: it is a stranger's capability into someone's mailbox, never
 * written to disk before the request makes it part of a contact record, never
 * put in a route parameter, never logged. The search screen remembers it here;
 * the compose screen takes it once to request. A door that expired is not
 * handed out (a fresh lookup finds the current one).
 */
import type { Tier } from "@/features/subscription/types";
import type { HandedDoor } from "./doorKeeper";

/**
 * The door, and the account's tier as the same lookup's intro door stated it (null: it could
 * not say). The request screen judges the contact rule on that tier.
 */
const found = new Map<string, { door: HandedDoor; tier: Tier | null }>();

export function rememberFoundIntroDoor(userId: string, door: HandedDoor, tier: Tier | null): void {
  found.set(userId, { door: { ...door }, tier });
}

/** The found intro door of `userId`, while alive; null otherwise. */
export function foundIntroDoorOf(userId: string, nowMs: number = Date.now()): HandedDoor | null {
  return foundIntroOf(userId, nowMs)?.door ?? null;
}

/**
 * The tier the lookup that found `userId`'s live intro door stated; null when it could not say,
 * or when no live door is held (nothing found, or it expired): unknown either way, never FREE.
 */
export function foundIntroTierOf(userId: string, nowMs: number = Date.now()): Tier | null {
  return foundIntroOf(userId, nowMs)?.tier ?? null;
}

function foundIntroOf(
  userId: string,
  nowMs: number,
): { door: HandedDoor; tier: Tier | null } | null {
  const d = found.get(userId);
  if (!d) return null;
  if (d.door.expires_min * 60_000 <= nowMs) {
    found.delete(userId);
    return null;
  }
  return { door: { ...d.door }, tier: d.tier };
}

/** The request was queued: the door lives in the contact record from now on. */
export function forgetFoundIntroDoor(userId: string): void {
  found.delete(userId);
}
