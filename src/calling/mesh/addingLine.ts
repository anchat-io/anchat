/**
 * An add on its way, as the call screen says it. The same words as an adding tile ("Adding…"):
 * a tile in a group call, where each invitee has one; on a 1:1 call being escalated, a line under
 * the name and timer, the 1:1 layout unchanged (no invitee is drawn before the call is a group
 * call: no tile, no grid). Pure: the screen renders it.
 */

/** What a tile and the line say while an add is on its way. */
export const ADDING_TEXT = "Adding…";

/**
 * The call screen's layout and its adding line: the grid only once the call is a group call;
 * the line only while an add runs on a call that is not one yet.
 * MUTATION: the grid chosen from the add in progress — a 1:1 call turns into a grid of one
 * person before anyone was added.
 */
export function callScreenView(input: { mesh: boolean; addInProgress: boolean }): {
  grid: boolean;
  addingLine: string | null;
} {
  return {
    grid: input.mesh,
    addingLine: input.addInProgress && !input.mesh ? ADDING_TEXT : null,
  };
}
