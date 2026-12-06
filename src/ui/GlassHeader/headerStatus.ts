/**
 * ST-1's rules for the header's status pill, pure so a spec holds them.
 */

import type { ConnectionStatusMode } from "@/infrastructure/sync/connection/useConnectionStatusLabel";

/**
 * What the pill draws before its label: nothing while all is well
 * (the location alone, no dot), the small spinner while it is not (reconnecting, offline, a
 * catch-up), as before the dots.
 */
export function statusMarkOf(mode: ConnectionStatusMode): "none" | "spinner" {
  return mode === "ok" ? "none" : "spinner";
}

/**
 * Whether the pill draws the waiting count: only a count that was READ and is above 0. Unknown
 * (`null`, not read yet) draws nothing, exactly like "nothing waiting": it never says 0.
 */
export function showsWaitingCount(count: number | null): count is number {
  return count !== null && count > 0;
}

/** What assistive technology hears for the pill's count. */
export function waitingCountLabel(count: number): string {
  return count === 1 ? "1 waiting to send" : `${count} waiting to send`;
}
