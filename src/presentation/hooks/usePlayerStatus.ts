/**
 * A player's status for the screen, never lost between the player's creation and the screen
 * listening to it.
 *
 * WHY. A status hook that reads the player while it renders and attaches its listener only in
 * an effect after the commit misses whatever the player emitted in between. A replaced player
 * on a busy JS thread (the return to the app, the decrypted copy opened again) becomes ready in
 * that gap: its one "ready" event goes to nobody, an idle player emits nothing more, and the
 * screen waits for a load that has already happened.
 *
 * THE RULE. A state learned from events is read after the listener is attached, never before:
 * subscribe first, then read the fact. Whatever the player did before the read is in the read;
 * whatever it does after is an event. Events are delivered in the order they were emitted, and
 * every native transition emits, so the last status delivered after the read is the player's
 * latest: an older queued event can only be followed by the newer one.
 *
 * The status answered is always this player's own, or null until it has been read once; never a
 * previous player's.
 */

import { useCallback, useEffect, useState } from "react";

import { logger } from "@/infrastructure/logger";

export const PLAYER_STATUS_EVENT = "playbackStatusUpdate";

/** What the hook needs of a player: its status now, and its status events. */
export interface PlayerStatusSource<S> {
  readonly currentStatus: S;
  addListener(
    eventName: typeof PLAYER_STATUS_EVENT,
    listener: (status: S) => void,
  ): { remove(): void };
}

export interface LivePlayerStatus<S> {
  /** The status of THIS player, or null until it has been read once. Never another player's. */
  status: S | null;
  /** Read the player's status now (the fact), e.g. before judging it at a bound. */
  reread: () => void;
}

export function usePlayerStatus<S>(player: PlayerStatusSource<S>): LivePlayerStatus<S> {
  const [held, setHeld] = useState<{ player: PlayerStatusSource<S>; status: S } | null>(null);

  const reread = useCallback(() => {
    let status: S;
    try {
      status = player.currentStatus;
    } catch (err) {
      // A released player: its events have ended too; the next player has its own read.
      logger.warn("audio.player_status_read_failed", { error: String(err) });
      return;
    }
    setHeld({ player, status });
  }, [player]);

  useEffect(() => {
    const subscription = player.addListener(PLAYER_STATUS_EVENT, status =>
      setHeld({ player, status }),
    );
    // AFTER the listener: whatever the player did before this line is in the read, whatever
    // it does after is an event.
    // MUTATION: read left out (or made before addListener) — a player that became ready between
    // its creation and this effect is never seen loaded.
    reread();
    return () => subscription.remove();
  }, [player, reread]);

  // MUTATION: answered without the player test — a render shows the previous player's status.
  return { status: held !== null && held.player === player ? held.status : null, reread };
}
