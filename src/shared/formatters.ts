/**
 * Utility functions for formatting and common calculations
 */

/**
 * Get initials from a name for avatar display
 * @param name Full name or display name
 * @returns 1-2 character initials in uppercase
 */
export const getInitials = (name: string): string => {
  if (!name) return "?";
  // Code points, not code units — see getInitial in avatarHelper.ts. A name
  // beginning outside the BMP yields half a surrogate pair from `w[0]`.
  if (name.length <= 3) return name.toUpperCase();

  const words = name.split(" ");
  if (words.length > 1) {
    return words
      .slice(0, 2)
      .map(w => [...w][0] ?? "")
      .join("")
      .toUpperCase();
  }

  return name.substring(0, 2).toUpperCase();
};

/**
 * A call's elapsed time: `05:30` under an hour, `01:00:00` past it.
 *
 * There were four of these and only two rolled minutes into hours, so the live
 * call screen and the mini overlay printed `61:00` for an hour and one minute —
 * a number that is not a time. The two that did handle hours disagreed with
 * each other on padding, and the one that was correct in every respect
 * (`DurationDisplay` in CallTimer.tsx) was rendered by nothing at all. Someone
 * had already solved it, in a component, and the screens kept the selector.
 *
 * Hours are zero-padded so a running clock does not change width as it passes
 * 09:59:59 — the digits beside it would shift on every tick otherwise. Minutes
 * are padded for the same reason, which is why `MM:SS` stays two-and-two rather
 * than collapsing to `5:30`. Hours are omitted entirely below one, because
 * `00:05:30` reads as a stopwatch, not as a call that has been going five
 * minutes.
 *
 * A duration is non-negative by definition, so a negative input is clamped
 * rather than rendered. It is reachable: `callDuration` is recomputed as
 * `Date.now() - callStartTime`, which goes negative if the device clock steps
 * backwards mid-call. There is nothing truthful to print in that moment and
 * nothing the reader could do about it — `-1:-1` would be worse than `00:00`.
 * The same guard catches NaN, which would otherwise print `NaN:NaN`.
 */
export const formatCallDuration = (totalSeconds: number): string => {
  const safe = Number.isFinite(totalSeconds) ? Math.max(0, Math.floor(totalSeconds)) : 0;
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  const mmss = `${minutes.toString().padStart(2, "0")}:${seconds.toString().padStart(2, "0")}`;
  return hours > 0 ? `${hours.toString().padStart(2, "0")}:${mmss}` : mmss;
};
