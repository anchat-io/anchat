/**
 * An add on its way, as the call screen draws it: "Adding…" on the tile of each person being
 * added (`callTilesOf`), on a 1:1 call as in a group call. Pure: the screen renders it.
 */

/** What an adding tile says. */
export const ADDING_TEXT = "Adding…";

/**
 * The call screen's layout: the grid for a group call, and for a 1:1 call this phone is adding
 * to, from the tap (the peer's tile and the invitees'). What only a group call may do (Remove,
 * the call's name) still reads the group call itself, never this.
 * MUTATION: the grid from `mesh` alone — nothing is shown at the tap.
 */
export function callScreenView(input: { mesh: boolean; pendingAdd: unknown[] | null }): {
  grid: boolean;
} {
  return { grid: input.mesh || input.pendingAdd !== null };
}
