/**
 * The call screen's tiles kept in the store: at every change of the call's people, its state, or
 * the add this phone is running (`call:add_progress`), the store's `meshTiles` is the one tile
 * derivation (`callTilesOf`) of the call now, and `pendingAdd` the running add. For every call: a
 * 1:1 call whose add ended writes its empty list back, and the grid goes.
 * MUTATION: written for group calls only — the tap draws nothing, and an ended add's tile stays.
 */

import type { Call } from "@/calling/types/CallTypes";
import { useCallStore } from "@/calling/state/callStore";
import { callTilesOf, type PendingInvitee } from "./meshParticipants";

/** What the tiles are read from: the manager. */
export interface CallTilesSource {
  getCurrentCall(): Call | null;
  pendingAdd(): PendingInvitee[] | null;
}

/** The events the tiles follow. */
export const CALL_TILE_EVENTS = [
  "call:participant_joined",
  "call:participant_left",
  "call:state_changed",
  "call:add_progress",
] as const;

/** Write the tiles of the call now (the event's call, else the manager's) and the running add. */
export function syncCallTiles(
  source: CallTilesSource,
  selfUserId: string,
  payload?: { call?: Call | null } | null,
): void {
  const pending = source.pendingAdd();
  const call = payload?.call ?? source.getCurrentCall();
  const store = useCallStore.getState();
  store.setPendingAdd(pending);
  store.setMeshTiles(call ? callTilesOf(call, selfUserId, pending) : []);
}
