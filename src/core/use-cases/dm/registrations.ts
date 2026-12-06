/**
 * The content plane's `dm.*` ops and their planners, in one list for the
 * composition root to register (`registerDmOp`). A new content op
 * is a line here and a planner beside it; nothing else decides which op a
 * planner answers for.
 */

import type { DmRowPlanner } from "@/infrastructure/delivery/interfaces";
import { DM_DELETE_OP, dmDeletePlanner } from "./deleteDm";
import { DM_EDIT_OP, dmEditPlanner } from "./editDm";
import { DM_PIN_OP, dmPinPlanner } from "./pinDm";
import { DM_REACT_OP, dmReactPlanner } from "./reactDm";
import { DM_RECEIPT_OP, dmReceiptPlanner } from "./receiptDm";
import { DM_SEND_OP, dmSendPlanner, type DmPlannerDeps } from "./sendDm";

export type DmContentOp =
  | typeof DM_SEND_OP
  | typeof DM_EDIT_OP
  | typeof DM_DELETE_OP
  | typeof DM_REACT_OP
  | typeof DM_PIN_OP
  | typeof DM_RECEIPT_OP;

export function dmContentPlanners(
  deps: DmPlannerDeps,
): ReadonlyArray<readonly [DmContentOp, DmRowPlanner]> {
  return [
    [DM_SEND_OP, dmSendPlanner(deps)],
    [DM_EDIT_OP, dmEditPlanner(deps)],
    [DM_DELETE_OP, dmDeletePlanner(deps)],
    [DM_REACT_OP, dmReactPlanner(deps)],
    [DM_PIN_OP, dmPinPlanner(deps)],
    [DM_RECEIPT_OP, dmReceiptPlanner()],
  ];
}
