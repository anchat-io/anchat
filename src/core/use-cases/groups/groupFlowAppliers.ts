/**
 * The planner of a private group's pairwise controls that are not sender keys, and the
 * applier of the one control the membership flows send themselves. A private group's MEMBERSHIP travels in its log (`grp.log-append`, the write loop);
 * what goes pairwise is:
 *   - the group log's own controls (`glog.invite`, `glog.notice`, `glog.slot`, `group.secret`,
 *     `group.secret-want`, `group.rejoin-request`, `group.rejoin-ask`, `group.leave-request`):
 *     queued by the log's runtime and pair-door adapter, applied by the runtime
 *     (`groupPlane.ts`);
 *   - `group.exempt`: a member's Ghost Trail and Wallet Cloak exception (`setPrivateGroupException`).
 *
 * WHAT ARRIVES IS ONLY EVER A CLAIM. Nothing here throws inside a deposit's transaction (a
 * throw rolls the open back and the pipeline asks for it again for ever): every refusal is a
 * named log line and a drop.
 */
import type { Tx } from "@/infrastructure/db";
import type { OutboxRow } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";
import {
  encodeGroupControl,
  isGroupControlEventType,
  type GroupControlEventType,
} from "@/data/crypto/v2/groupEvent";
import type {
  DepositApplier,
  DeliveryEventType,
  DmEventType,
  DmPlan,
  DmRowPlanner,
  PeerJobsOutcome,
} from "@/infrastructure/delivery/interfaces";
import { DmRowUnsettleableError } from "@/infrastructure/delivery/interfaces";
import { controlFields } from "@/infrastructure/delivery/contactDelivery";
import type { ConversationPrivacyExceptionRepository } from "@/data/repositories/ConversationPrivacyExceptionRepository";
import { logHead } from "@/infrastructure/grouplog/head";
import { GroupLogStore } from "@/infrastructure/grouplog/GroupLogStore";
import type { GroupFlowsRuntime } from "./groupFlowsRuntime";
import { GRP_CONTROL_OP } from "./privateGroupFlows";

export class GroupFlowRowMalformedError extends DmRowUnsettleableError {
  constructor(op: string, detail: string) {
    super(op, `group-flow-row-malformed: ${detail}`);
    this.name = "GroupFlowRowMalformedError";
  }
}

const asDmType = (t: string): DmEventType => t as DmEventType;
const asDeliveryType = (t: string): DeliveryEventType => t as DeliveryEventType;

interface RowPayload {
  event_id?: unknown;
  peer_user_id?: unknown;
  own_copy?: unknown;
  /** One device of this account the own copy is for alone (the hand-over to a new own device). */
  to_device_id?: unknown;
  type?: unknown;
  body?: unknown;
}

const isStr = (v: unknown): v is string => typeof v === "string" && v !== "";

function payloadOf(row: OutboxRow): RowPayload {
  try {
    return JSON.parse(row.payload) as RowPayload;
  } catch {
    throw new GroupFlowRowMalformedError(row.op, "not JSON");
  }
}

/** The hand-over's debt (`group_log_sibling_handover`): the store holds no state of its own. */
const handoverStore = new GroupLogStore();

/** The planner of the non-key `grp.control` types: one control to one peer (or this account's own copy). */
export function groupFlowPlanner(): DmRowPlanner {
  return {
    async plan(row: OutboxRow): Promise<DmPlan> {
      if (row.op !== GRP_CONTROL_OP) throw new GroupFlowRowMalformedError(row.op, "op");
      const p = payloadOf(row);
      if (!isStr(p.event_id) || !/^[0-9a-f]{32}$/.test(p.event_id)) {
        throw new GroupFlowRowMalformedError(row.op, "event_id");
      }
      if (!isStr(p.type) || !isGroupControlEventType(p.type)) {
        throw new GroupFlowRowMalformedError(row.op, "type");
      }
      const type: GroupControlEventType = p.type;
      if (!isStr(p.peer_user_id)) throw new GroupFlowRowMalformedError(row.op, "peer_user_id");
      const fields = { ...(p.body as Record<string, unknown>) };
      if (p.to_device_id !== undefined && !isStr(p.to_device_id)) {
        throw new GroupFlowRowMalformedError(row.op, "to_device_id");
      }
      if (p.to_device_id !== undefined && p.own_copy !== true) {
        // A device named alone is one of this account's: only an own copy names one.
        throw new GroupFlowRowMalformedError(row.op, "to_device_id without own_copy");
      }
      return {
        event: {
          type: asDmType(type),
          eventId: p.event_id,
          conversationId: row.conversation_id ?? undefined,
          body: encodeGroupControl(type, { ...fields, event_id: p.event_id } as never),
        },
        peers: [p.peer_user_id],
        ownCopy: p.own_copy === true,
        ...(isStr(p.to_device_id)
          ? { toDevice: { userId: p.peer_user_id, deviceId: p.to_device_id } }
          : {}),
      };
    },
    async onPeerJobsSettled(row: OutboxRow, outcome: PeerJobsOutcome, tx: Tx) {
      // A refused control is the receiver's no, by name on its jobs; the log is read anyway.
      // Except the hand-over of a group to a new own device (a `group.secret` named to one
      // device): it was marked handed when queued, so a refusal (the device
      // not published when planned: `no-device`) puts the debt back in this, the settling
      // transaction, or the device never holds the group. "sent" settles it; "parked" keeps the
      // row, which the boot sends again.
      if (outcome !== "refused") return;
      const p = payloadOf(row);
      if (p.type !== "group.secret" || !isStr(p.to_device_id) || !isStr(p.peer_user_id)) return;
      // MUTATION: nothing done on a refusal — the hand-over is lost, the device shows no group.
      const now = await handoverStore.siblingHandoverRefused(
        p.peer_user_id,
        p.to_device_id,
        Date.now(),
        tx,
      );
      logger.warn("glog.sibling_handover_refused", { outbox_id: row.outbox_id, now });
    },
  };
}

export interface GroupFlowApplierDeps {
  rt: () => GroupFlowsRuntime;
  privacyExceptions: Pick<ConversationPrivacyExceptionRepository, "findInTx" | "upsertFromSync">;
}

/** `group.exempt`: a member's exception, from a member the log's head lists as ACCEPTED. */
export function groupFlowAppliers(
  deps: GroupFlowApplierDeps,
): ReadonlyArray<readonly [DeliveryEventType, DepositApplier]> {
  const exempt: DepositApplier = {
    async apply(e, tx: Tx) {
      const rt = deps.rt();
      const f = controlFields(e.body);
      const conversationId = f?.conversation_id;
      if (
        !isStr(conversationId) ||
        typeof f?.ghost_trail !== "boolean" ||
        typeof f?.wallet_cloak !== "boolean" ||
        typeof f?.set_at !== "number"
      ) {
        return void logger.warn("group.exempt_malformed", {});
      }
      const head = await logHead(rt.store, conversationId, tx);
      const sender = head?.link.members.find(m => m.userId === e.sender.userId);
      if (!sender || sender.status !== "ACCEPTED") {
        return void logger.warn("group.exempt_refused", { reason: "GROUP_EXEMPT_NOT_MEMBER" });
      }
      const stored = await deps.privacyExceptions.findInTx(conversationId, e.sender.userId, tx);
      if (stored && Date.parse(stored.updated_at) >= (f.set_at as number)) return;
      await deps.privacyExceptions.upsertFromSync(
        {
          conversation_id: conversationId,
          user_id: e.sender.userId,
          ghost_trail_exempt: f.ghost_trail ? 1 : 0,
          voice_mask_exempt: stored?.voice_mask_exempt ?? 0,
          wallet_cloak_exempt: f.wallet_cloak ? 1 : 0,
          updated_at: new Date(f.set_at as number).toISOString(),
          server_seq: stored?.server_seq ?? null,
        },
        tx,
      );
      // The member list and the mention picker draw this flag (useConversation), and they
      // reload on the participants' event, not on the exception row's.
      tx.emit(`participants_changed:${conversationId}`);
    },
  };
  return [[asDeliveryType("group.exempt"), exempt]];
}

/** The registrations the composition root makes for the membership flows' appliers. */
export interface GroupFlowRegistrar {
  registerDeliveryEvent(type: DeliveryEventType, applier: DepositApplier): void;
}

export function registerGroupFlowDelivery(
  reg: GroupFlowRegistrar,
  deps: GroupFlowApplierDeps,
): void {
  for (const [type, applier] of groupFlowAppliers(deps)) reg.registerDeliveryEvent(type, applier);
}
