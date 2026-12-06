/**
 * "Send me these again" — queued for the sender's devices.
 *
 * One `message.retry-request` outbox row per (conversation, sender, class),
 * merged into while it waits, up to the server's bound per request: a broken
 * session leaves a run of messages shut, and they are asked for together.
 * Queued in the transaction that records them as asked (`message_retries`), so
 * nothing is recorded as asked that was not queued, and the other way round.
 *
 * Only a row never attempted is added to, as with acknowledgements
 * (`DeliveryAckQueue`): a row the flusher has claimed is what it sends. The
 * row is signed by this device as it is sent, every attempt (`OutboxFlusher`),
 * so its `requested_at` is always the time of the attempt.
 *
 * WHICH PLANE: `relationOf` decides, once per
 * request of any class, read through this transaction. The group class goes to
 * the author's pair door as a `grp.control` row of the same shape. A contact (or this account) is asked by a
 * `dm.control retry.request` deposited to every device of theirs — the
 * requester cannot know which of them sealed the message (a row keeps its
 * sender's account, not its sealing device), and each device judges whether
 * the message is its own to answer. The server's queue stays for the DM
 * classes until its function goes; a group request on the `account` plane
 * is refused by name. A sender this
 * device holds no relation with (`none`: a contact closed since, with no shared
 * group) is asked nothing: no row is queued and nothing is recorded as asked,
 * so the items stay candidates for the day a relation appears.
 */
import type { Tx } from "@/infrastructure/db";
import type { OutboxOpInput } from "@/infrastructure/sync/types";
import { mintVersionId } from "@/data/crypto/v2/boundPlaintext";
import type { MessageRetryRepository } from "@/data/repositories/MessageRetryRepository";
import { MAX_RETRY_ITEMS, type RetryClass, type RetryItem } from "@/data/crypto/v2/retryRequest";
import { dmControlCapacity } from "@/data/crypto/v2/dmEvent";
import { retryRequestItemsPerControl } from "@/data/crypto/v2/dmControlBounds";
import { DM_CONTROL_OP, newEventId } from "@/infrastructure/delivery/doorKeeper";
import type { RelationOf } from "@/infrastructure/delivery/planeOf";
import { GROUP_CONTROL_OP } from "@/core/use-cases/groups/queueSenderKeyDistribution";
import { logger } from "@/infrastructure/logger";

/** The deposit type a contact's request travels as. */
export const RETRY_REQUEST_DEPOSIT = "retry.request";

/** What the row holds until it is signed. */
export interface RetryRequestPayload {
  request_id: string;
  conversation_id: string;
  sender_user_id: string;
  class: RetryClass;
  items: RetryItem[];
  /**
   * When the user opened the conversation (this device's clock), or null: a
   * user action lifts the presence rule — for a few minutes only
   * (`USER_ACTION_FRESH_MS`), so a row that waited out a backoff or an
   * offline spell does not go hours later in the name of a tap.
   */
  user_action_at: string | null;
}

/** How long a user's action speaks for a queued request. */
const USER_ACTION_FRESH_MS = 10 * 60 * 1000;

/** Whether the row still carries the user's action, at `nowMs` on this device's clock. */
export function userActionStands(payload: RetryRequestPayload, nowMs: number): boolean {
  if (payload.user_action_at === null) return false;
  const at = Date.parse(payload.user_action_at);
  return Number.isFinite(at) && nowMs - at >= 0 && nowMs - at < USER_ACTION_FRESH_MS;
}

export class RetryOnAccountPlaneError extends Error {
  constructor(senderUserId: string, retryClass: string) {
    super(`retry-on-account-plane: ${retryClass} retry for ${senderUserId} has no server queue`);
    this.name = "RetryOnAccountPlaneError";
  }
}

interface RetryOutbox {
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

/** Where each item went: the request that names it. */
export interface Placed {
  requestId: string;
  items: RetryItem[];
}

const sameItem = (a: RetryItem, b: RetryItem) =>
  a.message_id === b.message_id && a.version_id === b.version_id;

/**
 * One waiting row as the queue reads it, on either plane: the request it holds,
 * and how to write a grown request back into that row.
 */
interface WaitingRequest {
  outboxId: string;
  payload: RetryRequestPayload;
  rowPayload: (p: RetryRequestPayload) => Record<string, unknown>;
}

export class RetryRequestQueue {
  constructor(
    private readonly outbox: RetryOutbox,
    private readonly relationOf: RelationOf,
  ) {}

  async note(
    tx: Tx,
    v: {
      conversationId: string;
      senderUserId: string;
      retryClass: RetryClass;
      items: readonly RetryItem[];
      userActionAt: string | null;
    },
  ): Promise<Placed[]> {
    // Every class travels as a deposit to the sender: a contact for a
    // DM class, a co-member's pair door for the group class, `relationOf`
    // deciding. There is no server queue of requests: what a group request asks —
    // the chain step's key — is answered by the author alone.
    // MUTATION: the group class read as `account` — the request has no queue to go
    // to and the asker waits for ever.
    const plane = await this.relationOf(v.senderUserId, tx);
    // MUTATION: `none` read as a relation — a closed contact is asked, through a
    // door it no longer holds.
    if (plane === "none") {
      logger.info("retry.request_not_queued", {
        reason: "no_relation",
        retryClass: v.retryClass,
        items: v.items.length,
      });
      return [];
    }
    if (plane === "account") {
      // A participant row the server hosts means a PUBLIC group, whose readers ask
      // for keys and never for messages: no retry of any class has a queue there.
      throw new RetryOnAccountPlaneError(v.senderUserId, v.retryClass);
    }
    const placed: Placed[] = [];
    // As many items as ONE control holds, from the capacity, never the
    // reader's bound alone: 200 made a request no control could carry.
    const perControl = Math.min(
      MAX_RETRY_ITEMS,
      retryRequestItemsPerControl(dmControlCapacity("retry.request")),
    );
    let rest = [...v.items];
    const waiting = (await this.waiting(tx, v.conversationId)).filter(
      r => r.payload.sender_user_id === v.senderUserId && r.payload.class === v.retryClass,
    );
    for (const row of waiting) {
      if (rest.length === 0) break;
      const fresh = rest.filter(it => !row.payload.items.some(held => sameItem(held, it)));
      const room = perControl - row.payload.items.length;
      const adding = fresh.slice(0, Math.max(room, 0));
      const already = rest.filter(it => row.payload.items.some(held => sameItem(held, it)));
      if (adding.length === 0 && already.length === 0) continue;
      const payload: RetryRequestPayload = {
        ...row.payload,
        items: [...row.payload.items, ...adding],
        // A user's action reaches every item of the row it joins; the latest
        // one is what counts.
        user_action_at: latest(row.payload.user_action_at, v.userActionAt),
      };
      // Claimed since this transaction read it: what it sends was read under
      // the claim. The items go in a row of their own — the defined path.
      if (!(await this.outbox.replacePendingPayload(tx, row.outboxId, row.rowPayload(payload)))) {
        continue;
      }
      placed.push({ requestId: payload.request_id, items: [...already, ...adding] });
      rest = rest.filter(
        it => !adding.some(a => sameItem(a, it)) && !already.some(a => sameItem(a, it)),
      );
    }
    while (rest.length > 0) {
      const items = rest.slice(0, perControl);
      rest = rest.slice(perControl);
      const payload: RetryRequestPayload = {
        // 128 random bits: the request's id, kept on the row and named by its answer.
        request_id: mintVersionId(),
        conversation_id: v.conversationId,
        sender_user_id: v.senderUserId,
        class: v.retryClass,
        items,
        user_action_at: v.userActionAt,
      };
      await this.outbox.enqueue(tx, {
        op: v.retryClass === "group" ? GROUP_CONTROL_OP : DM_CONTROL_OP,
        idempotency_key: payload.request_id,
        payload: contactRequestRow(payload, newEventId()),
        conversation_id: v.conversationId,
      });
      placed.push({ requestId: payload.request_id, items });
    }
    return placed;
  }

  /** The rows of this plane still open to more items (a group request's are `grp.control`). */
  private async waiting(tx: Tx, conversationId: string): Promise<WaitingRequest[]> {
    const rows: WaitingRequest[] = [];
    for (const op of [DM_CONTROL_OP, GROUP_CONTROL_OP]) {
      for (const r of await this.outbox.findFreshPendingIn(tx, op, conversationId)) {
        const row = JSON.parse(r.payload) as ContactRequestRow & { planned?: unknown };
        // A planned row has its event fixed on it already (the scheduler keeps
        // the bytes it planned): what it deposits is that, never a grown copy.
        if (row.type !== RETRY_REQUEST_DEPOSIT || row.planned !== undefined) continue;
        rows.push({
          outboxId: r.outbox_id,
          payload: row.body,
          rowPayload: p => contactRequestRow(p, row.event_id),
        });
      }
    }
    return rows;
  }
}

/** A contact's request row (`dm.control`): the request in its body, signed when planned. */
interface ContactRequestRow {
  type: typeof RETRY_REQUEST_DEPOSIT;
  peer_user_id: string;
  event_id: string;
  own_copy: false;
  body: RetryRequestPayload;
}

function contactRequestRow(payload: RetryRequestPayload, eventId: string): Record<string, unknown> {
  const row: ContactRequestRow = {
    type: RETRY_REQUEST_DEPOSIT,
    peer_user_id: payload.sender_user_id,
    event_id: eventId,
    own_copy: false,
    body: { ...payload },
  };
  return { ...row };
}

/**
 * The request a contact's `dm.control retry.request` row holds, or null for a
 * row of another type (the planner's read; a malformed request throws).
 */
export function contactRetryRequestOf(payload: {
  type?: unknown;
  body?: unknown;
}): RetryRequestPayload | null {
  if (payload.type !== RETRY_REQUEST_DEPOSIT) return null;
  const b = payload.body as Partial<RetryRequestPayload> | null;
  if (
    !b ||
    typeof b.request_id !== "string" ||
    typeof b.conversation_id !== "string" ||
    typeof b.sender_user_id !== "string" ||
    typeof b.class !== "string" ||
    !Array.isArray(b.items) ||
    (b.user_action_at !== null && typeof b.user_action_at !== "string")
  ) {
    throw new Error("retry request row names no request");
  }
  return b as RetryRequestPayload;
}

function latest(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return a > b ? a : b;
}

/**
 * A contact's request settled on the delivery plane (the scheduler's verdict on
 * its deposits, `onPeerJobsSettled`): what its rows become, in that
 * transaction. Sent: they stay asked, and the answer comes back as a deposit.
 * Every device refused it (a door closed, a vanish): refused for good,
 * `unroutable`, as the server's "no device to route to" was. Out of attempts:
 * held, to be asked again (`attempts`), never forgotten.
 */
export async function settleContactRetryRequest(
  requestId: string,
  outcome: "sent" | "refused" | "parked",
  retries: Pick<MessageRetryRepository, "hold" | "refuse">,
  nowIso: string,
  tx: Tx,
): Promise<number> {
  // MUTATION: nothing on a refusal — the rows stay "asked" for ever, and the
  // message is never asked for again nor shown as refused.
  if (outcome === "refused") return retries.refuse(requestId, "unroutable", nowIso, tx);
  if (outcome === "parked") return retries.hold(requestId, "attempts", nowIso, tx);
  return 0;
}
