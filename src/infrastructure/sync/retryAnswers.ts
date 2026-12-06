/**
 * What a sender's device answers, queued for the server.
 *
 * Sealed when the answer is decided, in the transaction that commits the
 * session it stepped and records it as answered (`retry_answers`): a crash
 * after the commit sends exactly those envelopes, and never seals them again
 * — sealing twice would step the requester's session past the first.
 *
 * Answers to one requesting device merge into one waiting row, up to the
 * server's bound per call; declines merge by conversation and word. Only a row
 * never attempted is added to (as acknowledgements are, `DeliveryAckQueue`).
 *
 * WHICH PLANE: the caller asks `relationOf` once per request
 * and names the plane here. To a contact (`delivery`) an answer is a
 * `dm.control` deposit to the one device that asked (`to_device_id`): a
 * resend is the bound body itself, kept under this device's own seal until the
 * scheduler seals it for that device just in time on the session it sends on — never sealed here, never through the server's queue. The server's
 * ops are for a group co-member who is not a contact, and only for that.
 */
import type { Tx } from "@/infrastructure/db";
import type { OutboxOpInput } from "@/infrastructure/sync/types";
import { generateUUID } from "@/shared/uuid";
import { DM_CONTROL_OP, newEventId } from "@/infrastructure/delivery/doorKeeper";
import type { OwnSeal } from "@/infrastructure/delivery/interfaces";
import { dmControlCapacity } from "@/data/crypto/v2/dmEvent";
import { declineItemsPerControl } from "@/data/crypto/v2/dmControlBounds";

/** The deposit types a contact's answers travel as. */
export const RETRY_RESEND_DEPOSIT = "retry.resend";
export const RETRY_DECLINE_DEPOSIT = "retry.decline";

interface DeclineItem {
  message_id: string;
  version_id: string;
  requester_device_id: string;
}

/** An answer to a contact's device: the bound body, sealed by the scheduler when sent. */
export interface ContactResend {
  message_id: string;
  version_id: string;
  requester_user_id: string;
  requester_device_id: string;
  /** The bound body again, purpose resend-*, addressed to that device alone. */
  plaintext: Uint8Array;
}

/** The body of a contact's `retry.decline` deposit. */
export interface ContactDeclineBody {
  conversation_id: string;
  reason: DeclineReason;
  items: Array<{ message_id: string; version_id: string }>;
}

/** The two words a decline may say (`oh.RetryDeclineReasons`). */
export type DeclineReason = "superseded" | "unavailable";

interface AnswerOutbox {
  enqueue(tx: Tx, op: OutboxOpInput): Promise<{ outbox_id: string }>;
  findFreshPendingIn(
    tx: Tx,
    op: string,
    conversationId: string,
  ): Promise<Array<{ outbox_id: string; payload: string }>>;
  replacePendingPayload(
    tx: Tx,
    outboxId: string,
    payload: Record<string, unknown>,
  ): Promise<boolean>;
}

export class RetryAnswerQueue {
  constructor(
    private readonly outbox: AnswerOutbox,
    private readonly ownSeal: Pick<OwnSeal, "seal">,
  ) {}

  /**
   * A resend to a contact's device: one `dm.control retry.resend` row per item
   * — its body is one message's bound body, the event the deposit carries. Its plaintext rests in the row only under this device's own seal.
   */
  async resendToContact(tx: Tx, conversationId: string, answer: ContactResend): Promise<void> {
    await this.outbox.enqueue(tx, {
      op: DM_CONTROL_OP,
      idempotency_key: generateUUID(),
      conversation_id: conversationId,
      payload: {
        type: RETRY_RESEND_DEPOSIT,
        peer_user_id: answer.requester_user_id,
        to_device_id: answer.requester_device_id,
        event_id: newEventId(),
        own_copy: false,
        body: {
          message_id: answer.message_id,
          version_id: answer.version_id,
          // MUTATION: the plaintext in the clear — a message's text resting
          // in an outbox row (the profile grant's rule).
          self_sealed: await this.ownSeal.seal(answer.plaintext),
        },
      },
    });
  }

  /**
   * A decline to a contact's device: merged by conversation, device and word
   * into a row not yet planned (a planned row's event is fixed on it).
   */
  async declineToContact(
    tx: Tx,
    conversationId: string,
    reason: DeclineReason,
    item: DeclineItem & { requester_user_id: string },
  ): Promise<void> {
    const entry = { message_id: item.message_id, version_id: item.version_id };
    for (const r of await this.outbox.findFreshPendingIn(tx, DM_CONTROL_OP, conversationId)) {
      const row = JSON.parse(r.payload) as {
        type?: unknown;
        to_device_id?: unknown;
        planned?: unknown;
        body?: ContactDeclineBody;
      };
      if (
        row.type !== RETRY_DECLINE_DEPOSIT ||
        row.planned !== undefined ||
        row.to_device_id !== item.requester_device_id ||
        !row.body ||
        row.body.reason !== reason ||
        // As many as ONE control holds, from the capacity: 200 was a
        // decline no control could carry, refused at its plan.
        row.body.items.length >= declineItemsPerControl(dmControlCapacity("retry.decline"))
      ) {
        continue;
      }
      const body: ContactDeclineBody = { ...row.body, items: [...row.body.items, entry] };
      if (await this.outbox.replacePendingPayload(tx, r.outbox_id, { ...row, body })) return;
    }
    const body: ContactDeclineBody = { conversation_id: conversationId, reason, items: [entry] };
    await this.outbox.enqueue(tx, {
      op: DM_CONTROL_OP,
      idempotency_key: generateUUID(),
      conversation_id: conversationId,
      payload: {
        type: RETRY_DECLINE_DEPOSIT,
        peer_user_id: item.requester_user_id,
        to_device_id: item.requester_device_id,
        event_id: newEventId(),
        own_copy: false,
        body: { ...body },
      },
    });
  }
}
