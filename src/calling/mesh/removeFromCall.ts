/**
 * What the host's phone says when it removes someone from a group call: the tile's action,
 * then a confirmation naming the person. Pure texts and a pure flow over the two dialogs, so
 * a spec holds them; the call screen draws them (`offerRemoveFromCall`).
 */

/** The tile's action, offered on the host's phone alone (`MeshCalls.removable`). */
export const REMOVE_FROM_CALL_ACTION = "Remove from call";
/** The confirmation's buttons. */
export const REMOVE_CONFIRM = "Remove";
export const REMOVE_CANCEL = "Cancel";

/** The confirmation, naming the person. */
export function removeConfirmTitle(name: string): string {
  return `Remove ${name} from the call?`;
}

/** The two dialogs the flow needs: an action sheet of one action, and a confirmation. */
export interface RemoveDialogs {
  /** Offer `action`; `onChoose` runs if it is chosen. */
  sheet(action: string, cancel: string, onChoose: () => void): void;
  /** Ask `title`; `onConfirm` runs on the destructive button. */
  confirm(title: string, confirm: string, cancel: string, onConfirm: () => void): void;
}

/**
 * Tap on `userId`'s tile: when this phone may remove them, the action, then the confirmation,
 * then `remove`. Nothing at all for anyone it may not remove.
 */
export function offerRemoveFromCall(input: {
  userId: string;
  name: string;
  canRemove: (userId: string) => boolean;
  remove: (userId: string) => void;
  dialogs: RemoveDialogs;
}): void {
  if (!input.canRemove(input.userId)) return;
  input.dialogs.sheet(REMOVE_FROM_CALL_ACTION, REMOVE_CANCEL, () =>
    input.dialogs.confirm(removeConfirmTitle(input.name), REMOVE_CONFIRM, REMOVE_CANCEL, () =>
      // Read again at the tap: the call may have changed while the dialogs were up.
      input.canRemove(input.userId) ? input.remove(input.userId) : undefined,
    ),
  );
}

/** What a tap on a mesh tile carries. */
export interface PressedTile {
  userId: string;
  displayName: string;
  isLocal?: boolean;
  unnamed?: boolean;
}

/**
 * Where a tap on a mesh tile goes: to the remove flow (`offer`) for someone this phone may
 * remove, else to the screen's own tap (the controls shown or hidden), as anywhere else on
 * the screen.
 */
export function pressMeshTile(
  tile: PressedTile,
  to: {
    canRemove: (userId: string) => boolean;
    offer: (userId: string, name: string) => void;
    screenTap: () => void;
  },
): void {
  if (tile.isLocal || tile.unnamed || !to.canRemove(tile.userId)) {
    to.screenTap();
    return;
  }
  to.offer(tile.userId, tile.displayName);
}
