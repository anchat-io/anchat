/**
 * The private group's half of the delivery plane, registered in ONE place
 * ("CompositionRoot.ts (one registration place)"): the planners of the `grp.*` ops
 * and the appliers of every group event type, for the stack that runs now.
 *
 * WHY A MODULE AND NOT LINES IN THE ROOT. The registry (`interfaces.ts`) keeps ONE
 * planner per op and ONE applier per type, and a second registration silently
 * replaces the first: `grp.control` is planned for the sender keys, the membership
 * flows' controls, the group log's controls and a group's retry request, by several owners.
 * The root passes each owner's parts here and this file is the only place that says
 * who answers for what, so a spec can prove every op and type has exactly one answer
 * (`tests/specs/group-plane-wiring.test.ts`) without building an account's stack.
 *
 * THE `grp.control` ROUTER (the carrier's own, `registerSenderKeyCarrier`): sender-key
 * rows are planned by the carrier; every other row goes to `groupControlOthers`, which
 * splits what is left by its `type` — `retry.*` to the contacts' planner (the same
 * signed request a DM class asks), the rest to the flows' planner (the group
 * log's controls and `group.exempt`). A row of a type nobody plans is refused by
 * name there. A private group's membership is its log's (`grp.log-append`), not a deposit.
 */

import {
  GROUP_LOG_CONTROL_TYPES,
  GroupLogControlMalformedError,
  readGroupLogControl,
  type GroupLogControlHandler,
} from "@/infrastructure/grouplog/control";
import { logger } from "@/infrastructure/logger";
import { grpContentPlanners, type GrpPlannerDeps } from "@/core/use-cases/groups/grpPlanners";
import {
  groupFlowPlanner,
  registerGroupFlowDelivery,
  type GroupFlowApplierDeps,
} from "@/core/use-cases/groups/groupFlowAppliers";
import type { Tx } from "@/infrastructure/db";
import type { OutboxRow } from "@/infrastructure/sync/types";
import { groupContentAppliers, type GroupApplierDeps } from "./groupEventApplier";
import {
  registerDeliveryEvent,
  registerDeliveryOp,
  registerGroupEvent,
  type DepositApplier,
  type DmPlan,
  type DmRowPlanner,
  type PeerJobsOutcome,
} from "./interfaces";
import {
  registerSenderKeyCarrier,
  type SenderKeyApplierDeps,
  type SenderKeyCarrierDeps,
} from "./senderKeyCarrier";
import {
  KEY_WANT_EVENT,
  keyWantApplier,
  MESSAGE_KEYS_EVENT,
  messageKeysApplier,
  type KeyWantApplierDeps,
  type MessageKeysApplierDeps,
} from "./groupKeyWant";

/** The type a `grp.control` row names, or null when its payload is not an object with one. */
function controlTypeOf(row: Pick<OutboxRow, "payload">): string | null {
  try {
    const t = (JSON.parse(row.payload) as { type?: unknown } | null)?.type;
    return typeof t === "string" ? t : null;
  } catch {
    return null;
  }
}

/**
 * Every `grp.control` row that is not a sender key: a `retry.*` goes to the contacts'
 * planner, anything else to the group flows'. The flows' planner refuses a type that is
 * not a group control, by name, so a row of an unknown type is never planned by guess.
 */
export function groupControlOthers(parts: {
  groupFlows: DmRowPlanner;
  contacts: DmRowPlanner;
}): DmRowPlanner {
  const plannerOf = (row: OutboxRow): DmRowPlanner =>
    controlTypeOf(row)?.startsWith("retry.") ? parts.contacts : parts.groupFlows;
  return {
    plan: (row: OutboxRow, tx: Tx): Promise<DmPlan> => plannerOf(row).plan(row, tx),
    onPeerJobsSettled: (row: OutboxRow, outcome: PeerJobsOutcome, tx: Tx, refusal?: string) =>
      plannerOf(row).onPeerJobsSettled(row, outcome, tx, refusal),
  };
}

export interface GroupContentPlaneDeps {
  planners: GrpPlannerDeps;
  appliers: GroupApplierDeps;
}

/** The six `grp.*` content planners and the six content appliers (needs no relations). */
export function registerGroupContentPlane(deps: GroupContentPlaneDeps): void {
  for (const [op, planner] of grpContentPlanners(deps.planners)) registerDeliveryOp(op, planner);
  for (const [type, applier] of groupContentAppliers(deps.appliers)) {
    registerGroupEvent(type, applier);
  }
}

export interface GroupControlPlaneDeps {
  /**
   * C3's carrier minus the router's `others`, which is built here, with what answers a key want
   * (`group.key-want`, planned by the carrier's router, applied here).
   */
  carrier: Omit<SenderKeyCarrierDeps, "others"> &
    SenderKeyApplierDeps & { keyWant: KeyWantApplierDeps; messageKeys: MessageKeysApplierDeps };
  /** The flows: the non-key controls it plans and `group.exempt`, which it applies. */
  flows: GroupFlowApplierDeps;
  /** The contacts' planner (`contactRowPlanner`): what plans a group's `retry.request`. */
  contactPlanner: DmRowPlanner;
  /** The group log's controls (`grouplog/control.ts`), applied by its runtime. */
  groupLog: GroupLogControlHandler;
}

/** The `grp.control` router, the flows' applier, and the group log's controls. */
export function registerGroupControlPlane(deps: GroupControlPlaneDeps): void {
  const reg = { registerDeliveryOp, registerDeliveryEvent };
  registerSenderKeyCarrier(reg, {
    ...deps.carrier,
    others: groupControlOthers({
      groupFlows: groupFlowPlanner(),
      contacts: deps.contactPlanner,
    }),
  });
  // MUTATION: not registered — a want is `NotWiredError` and no key is ever re-handed on one.
  registerDeliveryEvent(KEY_WANT_EVENT, {
    apply: (e, tx) => keyWantApplier(deps.carrier.keyWant).apply(e, tx),
  });
  // MUTATION: not registered — the keys of the messages that waited never land.
  registerDeliveryEvent(MESSAGE_KEYS_EVENT, {
    apply: (e, tx) => messageKeysApplier(deps.carrier.messageKeys).apply(e, tx),
  });
  registerGroupFlowDelivery(reg, deps.flows);
  for (const type of GROUP_LOG_CONTROL_TYPES) {
    registerDeliveryEvent(type, groupLogControlApplier(type, deps.groupLog));
  }
}

/** The applier of one group-log control type: read strictly, handed to the group log. */
export function groupLogControlApplier(
  type: (typeof GROUP_LOG_CONTROL_TYPES)[number],
  groupLog: GroupLogControlHandler,
): DepositApplier {
  return {
    apply: async (e, tx) => {
      const fields = (e.body as { fields?: Record<string, unknown> } | null)?.fields ?? null;
      let c;
      try {
        c = readGroupLogControl(type, fields ?? {});
      } catch (err) {
        if (!(err instanceof GroupLogControlMalformedError)) throw err;
        // Dropped by name: a control that does not read changes nothing (the log is read anyway).
        logger.warn("glog.control_malformed", { type, reason: err.message });
        return;
      }
      await groupLog.onControl(e.sender, c, tx);
    },
  };
}
