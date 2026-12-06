/**
 * The carrier of a private group's sender keys: the planner of a
 * `group.sender-key` row and the applier of the deposit that arrives.
 *
 * WHAT IS HERE AND WHAT IS NOT
 *
 * The scheduler, the pipeline and the door pool are C2's; one pair door per
 * member is C4's. This file only says what a sender-key row IS to them: the key
 * bytes, for one device, that the scheduler seals just in time on the session it
 * sends on. The sealing is therefore the same one a DM copy gets — no second
 * ratchet path — and a key never sits in the outbox in the clear: the row holds
 * it under this device's own seal and the planner opens it only at the plan.
 *
 * ONE `grp.control` PLANNER SLOT, MANY CONTROL TYPES
 *
 * `registerDeliveryOp` keeps one planner per op, and `grp.control` carries
 * introductions, state wants, admin state, exemptions and retries beside the
 * keys. Registering a planner for the keys alone would silently replace the
 * others' (or be replaced by them), so the registration here is a router: the
 * sender-key rows are planned by this file and every other type is handed to the
 * planner the composition root gives as `others`. A row of a type nobody
 * handles is refused by name, never planned by guess.
 */

import type { Tx } from "@/infrastructure/db";
import type { OutboxRow } from "@/infrastructure/sync/types";
import type {
  DepositApplier,
  DepositParked,
  DmEventType,
  DmRowPlanner,
  OpenedDmEvent,
  PeerJobsOutcome,
} from "@/infrastructure/delivery/interfaces";
import { DmRowUnsettleableError } from "@/infrastructure/delivery/interfaces";
import type { ByteControlBody } from "@/infrastructure/delivery/contactDelivery";
import { encodeGroupSenderKey } from "@/data/crypto/v2/groupEvent";
import { SENDER_KEY_LANDED, type SenderKeyLanded } from "@/infrastructure/delivery/senderKeyLanded";
import {
  GROUP_CONTROL_OP,
  SENDER_KEY_EVENT,
  type SenderKeyRow,
} from "@/core/use-cases/groups/queueSenderKeyDistribution";
import {
  receiveSenderKey,
  type ReceiveSenderKeyDeps,
} from "@/core/use-cases/groups/receiveSenderKey";
import type { SenderKeyRecipientRepository } from "@/data/repositories/SenderKeyRecipientRepository";
import { logger } from "@/infrastructure/logger";
import { keyWantRowOf, messageKeysRowOf, planKeyWant, planMessageKeys } from "./groupKeyWant";

/** The event type the deposit carries, in the catalogue's own type (C2 widens it with `grp.*`). */
export const SENDER_KEY_EVENT_TYPE = SENDER_KEY_EVENT as DmEventType;

export class GroupControlUnhandledError extends DmRowUnsettleableError {
  constructor(type: unknown) {
    super(
      GROUP_CONTROL_OP,
      `group-control-unhandled: no planner for the control type ${String(type)}`,
    );
    this.name = "GroupControlUnhandledError";
  }
}

export class SenderKeyRowMalformedError extends DmRowUnsettleableError {
  constructor(detail: string) {
    super(GROUP_CONTROL_OP, `sender-key-row-malformed: ${detail}`);
    this.name = "SenderKeyRowMalformedError";
  }
}

/** A sender-key row as the outbox holds it, or null for a row of another control type. */
export function senderKeyRowOf(row: Pick<OutboxRow, "op" | "payload">): SenderKeyRow | null {
  if (row.op !== GROUP_CONTROL_OP) return null;
  let p: Partial<SenderKeyRow>;
  try {
    p = JSON.parse(row.payload) as Partial<SenderKeyRow>;
  } catch {
    throw new SenderKeyRowMalformedError("not JSON");
  }
  if (p.type !== SENDER_KEY_EVENT) return null;
  if (typeof p.peer_user_id !== "string" || p.peer_user_id === "")
    throw new SenderKeyRowMalformedError("peer_user_id");
  if (typeof p.to_device_id !== "string" || p.to_device_id === "")
    throw new SenderKeyRowMalformedError("to_device_id");
  if (typeof p.event_id !== "string" || !/^[0-9a-f]{32}$/.test(p.event_id))
    throw new SenderKeyRowMalformedError("event_id");
  const b = p.body;
  if (
    !b ||
    typeof b.self_sealed !== "string" ||
    b.self_sealed === "" ||
    typeof b.conversation_id !== "string" ||
    b.conversation_id === ""
  )
    throw new SenderKeyRowMalformedError("body");
  return p as SenderKeyRow;
}

export interface SenderKeyCarrierDeps {
  /** Opens the distribution copy a row holds under this device's own seal (`openSenderKeyCopy`). */
  openSelfSealed: (sealed: string) => Uint8Array;
  /** Opens a kept message key a `group.message-keys` row holds sealed (`openArchiveKeyBytes`). */
  openMessageKey: (sealed: string) => Uint8Array;
  recipients: Pick<SenderKeyRecipientRepository, "markRefused">;
  nowIso: () => string;
  /** Every other `grp.control` type, planned by its owner. */
  others: DmRowPlanner;
}

/** The planner of `grp.control`: sender-key rows here, any other type to `others`. */
export function groupControlPlanner(deps: SenderKeyCarrierDeps): DmRowPlanner {
  return {
    async plan(row: OutboxRow, tx: Tx) {
      // A key want goes to ONE device of another account (or an own sibling): planned here,
      // beside the keys it is about, never by the flows' planner, which names a device only for
      // an own copy.
      const want = keyWantRowOf(row);
      if (want) return planKeyWant(want);
      // Its answer: the kept keys opened from this device's own seal only here, at the plan.
      const answer = messageKeysRowOf(row);
      if (answer) return planMessageKeys(answer, deps.openMessageKey);
      const key = senderKeyRowOf(row);
      if (!key) return deps.others.plan(row, tx);
      return {
        event: {
          type: SENDER_KEY_EVENT_TYPE,
          eventId: key.event_id,
          conversationId: key.body.conversation_id,
          body: encodeGroupSenderKey({
            eventId: key.event_id,
            conversationId: key.body.conversation_id,
            inner: deps.openSelfSealed(key.body.self_sealed),
          }),
        },
        peers: [key.peer_user_id],
        ownCopy: false,
        toDevice: { userId: key.peer_user_id, deviceId: key.to_device_id },
      };
    },
    async onPeerJobsSettled(row: OutboxRow, outcome: PeerJobsOutcome, tx: Tx, refusal?: string) {
      if (messageKeysRowOf(row)) {
        // An answer refused: the asker's waits stay unanswered and it asks again past its hour.
        if (outcome === "refused") logger.warn("groupCrypto.message_keys_refused", {});
        return;
      }
      const want = keyWantRowOf(row);
      if (want) {
        // A want refused is asked again by the next wait past its hour; nothing to undo.
        if (outcome === "refused") {
          logger.warn("groupCrypto.key_want_refused", {
            conversationId: want.body.conversation_id,
            refusal: refusal ?? null,
          });
        }
        return;
      }
      const key = senderKeyRowOf(row);
      if (!key) return deps.others.onPeerJobsSettled(row, outcome, tx, refusal);
      // MUTATION: nothing on a refusal — the record says the device holds the
      // key for ever, it is never owed it again and reads nothing of the epoch.
      if (outcome === "refused") {
        await deps.recipients.markRefused(
          key.body.conversation_id,
          key.peer_user_id,
          key.to_device_id,
          deps.nowIso(),
          tx,
        );
        logger.warn("groupCrypto.sender_key_refused", {
          conversationId: key.body.conversation_id,
          userId: key.peer_user_id,
          deviceId: key.to_device_id,
        });
      }
    },
    async onWaitingCopyExpired(row: OutboxRow, job: { recipientUserId: string }, tx: Tx) {
      // A want whose copy expired is asked again by the next wait past its hour.
      if (keyWantRowOf(row) || messageKeysRowOf(row)) return;
      const key = senderKeyRowOf(row);
      if (!key) return deps.others.onWaitingCopyExpired?.(row, job, tx);
      // The hand-over recorded as paid when queued: its copy never went, so it is owed again.
      // MUTATION: not un-paid — the device is recorded as holding a key it never received.
      await deps.recipients.markRefused(
        key.body.conversation_id,
        key.peer_user_id,
        key.to_device_id,
        deps.nowIso(),
        tx,
      );
      logger.warn("groupCrypto.sender_key_copy_expired", {
        conversationId: key.body.conversation_id,
      });
    },
  };
}

/** The registrations C2's registry accepts, narrowed to what the carrier needs. */
export interface SenderKeyRegistrar {
  registerDeliveryOp(op: typeof GROUP_CONTROL_OP, planner: DmRowPlanner): void;
  registerDeliveryEvent(type: typeof SENDER_KEY_EVENT, applier: DepositApplier): void;
}

export interface SenderKeyApplierDeps extends Omit<ReceiveSenderKeyDeps, "onProfileGrant"> {
  onProfileGrant?: ReceiveSenderKeyDeps["onProfileGrant"];
  /** After the commit: a key landed, so the messages waiting on it are reopened. */
  keyLanded: (conversationId: string) => void;
  /** Runs `work` once `tx` has committed (`makeAfterCommit`), never when it rolls back. */
  afterCommit: (tx: Tx, work: () => void) => void;
}

/** Applies an arrived `group.sender-key`, inside the pipeline's transaction for its deposit. */
export function senderKeyApplier(deps: SenderKeyApplierDeps): DepositApplier {
  return {
    async apply(e: OpenedDmEvent, tx: Tx): Promise<void | DepositParked> {
      const conversationId = e.conversationId;
      const inner = (e.body as Partial<ByteControlBody> | null)?.inner ?? null;
      if (!conversationId || !inner) {
        // A control framed another way, or one that names no conversation: not a
        // key this build can read, and not a reason to stop the page.
        logger.warn("groupCrypto.sender_key_malformed", {
          hasConversation: !!conversationId,
          framed: inner !== null,
        });
        return;
      }
      const outcome = await receiveSenderKey(
        { conversationId, sender: e.sender, inner, nowIso: new Date().toISOString() },
        deps,
        tx,
      );
      if (outcome.kind === "stored") {
        deps.afterCommit(tx, () => {
          outcome.after();
          deps.keyLanded(conversationId);
        });
        // MUTATION: not emitted — a message that came ahead of its key waits ten minutes.
        // The stored key's own chain, never the carrier's: only its waits are asked again.
        tx.emit(SENDER_KEY_LANDED, {
          userId: outcome.chain.senderUserId,
          groupId: outcome.chain.groupId,
          senderDeviceId: outcome.chain.senderDeviceId,
          epoch: outcome.chain.epoch,
        } satisfies SenderKeyLanded);
        logger.info("groupCrypto.sender_key_received", { conversationId, from: e.sender.userId });
      } else if (outcome.kind === "parked" && outcome.noState) {
        // No state of the group read here yet (a phone linked by QR was
        // handed a co-member's key before its first read of the group's log). Parked under its
        // own slot (one per sender device and conversation), the state asked for; the first
        // read moves the head and the pipeline applies it again (`GROUP_LOG_HEAD_MOVED`).
        // MUTATION: parked without its slot — a resent key piles up and nothing counts the
        //   sender's parks.
        logger.info("groupCrypto.sender_key_parked_no_state", {
          conversationId,
          from: e.sender.userId,
          named_rev: outcome.namedRev,
        });
        return {
          park: "group-state-ahead",
          noStateKey: {
            conversationId,
            senderDeviceId: e.sender.deviceId,
            epoch: outcome.epoch ?? 0,
          },
        };
      } else if (outcome.kind === "parked") {
        // The ordinary way here (private group df608e46…): a key is bound at
        // its author's log TAIL (`groupStateRev: chain.log.headRev`, `groupBodySealer.ts`). On an
        // accept the inviter rekeys at once, which appends an entry (the joiner's accept was
        // rev 2, the rekey rev 3) without changing the membership hash, and its next send mints
        // at rev 3. The joiner holds rev 2 until the rekey's `glog.notice` arrives, and that
        // deposit may come after the key's: rev 3 > its tail is `unknown-group-state`, so the
        // key is parked and applied again when the head moves; the pipeline then takes the
        // sender's messages that waited for it in the same pass (`DepositPipeline.retryWaiting`).
        // MUTATION: nothing returned — the pipeline files the event as applied and the
        // key, sealed under a head this device has not reached, is lost for the whole epoch.
        logger.info("groupCrypto.sender_key_parked", {
          conversationId,
          from: e.sender.userId,
          named_rev: outcome.namedRev,
          tail_rev: outcome.tailRev,
          hash_is_current: outcome.hashIsCurrent,
        });
        return { park: "group-state-ahead" };
      } else if (outcome.kind === "refused" && outcome.reason === "empty-park-capped") {
        logger.warn("groupCrypto.sender_key_empty_park_capped", {
          conversationId,
          from: e.sender.userId,
          parked: outcome.detail,
        });
      } else if (outcome.kind === "refused") {
        logger.warn("groupCrypto.sender_key_refused_on_receipt", {
          conversationId,
          from: e.sender.userId,
          reason: outcome.reason,
          detail: outcome.detail,
        });
      } else {
        logger.info("groupCrypto.sender_key_" + outcome.kind, {
          conversationId,
          from: e.sender.userId,
        });
      }
    },
  };
}

/** Register the carrier with C2's registry: the `grp.control` router and the key applier. */
export function registerSenderKeyCarrier(
  reg: SenderKeyRegistrar,
  deps: SenderKeyCarrierDeps & SenderKeyApplierDeps,
): void {
  reg.registerDeliveryOp(GROUP_CONTROL_OP, groupControlPlanner(deps));
  reg.registerDeliveryEvent(SENDER_KEY_EVENT, senderKeyApplier(deps));
}
