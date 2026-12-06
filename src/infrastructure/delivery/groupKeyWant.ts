/**
 * A receiver asks a sender device for the key it does not hold (`group.key-want`).
 *
 * THE GAP IT CLOSES. A sender records a key hand-over as paid when it queues it. A key lost on
 * the way in (refused on receipt, a waiting copy that expired) therefore never came back until
 * the sender's NEXT epoch: every later message of that sender waited on the receiver as
 * `group-key-pending`, with nothing that would ever deliver the key.
 *
 * THE RECEIVER (`queueKeyWant`, from the deposit pipeline's wait, in the wait's own transaction).
 * A group message that has waited on its key for `KEY_WANT_AFTER_MS`, re-filed at least once, or
 * that waits BEHIND a held chain (asked at its filing: nothing else will bring its key), against a
 * VERIFIED chain, names its sender device and epoch: one `group.key-want` is queued to that
 * DEVICE, `{conversation_id, sender_device_id, epoch, min_message_number, numbers}`. Bounded two
 * ways, durably: per chain by the sender's own answer spacing (`group_key_wants.sent_ms`, local
 * 0297; inside it nothing is asked or recorded, so a pass of filings coalesces into one want), and
 * per message NUMBER by the hour (`group_key_want_numbers`, local 0299): a want names only numbers
 * not asked yet, or asked over an hour ago and unanswered, and never one the author declined.
 *
 * THE SENDER (`keyWantApplier`). It answers only when ALL hold: the asking account is an
 * ACCEPTED member by the sender's verified chain (`GROUP_CONTROL_SENDERS`: `member`); the asking
 * device is listed live by that account's verified roster here (this account's own included: an
 * own sibling may ask); the epoch is the sender's CURRENT epoch for the conversation; this device
 * is the sender device named; and this device did not ANSWER a want of that device for that chain
 * within `KEY_WANT_ANSWER_EVERY_MS` (`group_key_want_answers`, local 0330; measured from the last
 * answered want, never from the device's last hand-over: a re-hand of the current position says
 * nothing of the numbers below it). Inside the bound it gets nothing. Outside it, it
 * is always answered with the keys of every entitled number it asked, and unless it says it holds
 * the chain (`chain_held: true`) that ONE record is owed again (`oweAgain`, keeping the position
 * the device was first entitled from) and the re-hand runs after the commit
 * (`rehandAnswering`). Anything else is ignored by name (`groupCrypto.key_want_ignored {why}`).
 *
 * A HELD COPY IS OPENABLE WHEN IT IS DELIVERED (`makeHeldCopyKeys`). When the scheduler
 * inserts the job of a group content copy (epoch e, number n) for a device that holds no hand-over
 * of e from at or below n (no record, or one whose first position is above n: a member whose door
 * came after the send, re-handed at the chain's current position), it writes, in the same
 * transaction, the device's entitlement to n (`group_copy_key_entitlements`) and queues ONE
 * `group.message-keys` row to it with the kept key of n — the answer form below, unasked. The
 * copy never waits for a want; a want for n later is given its key by the entitlement.
 *
 * WHAT A WANT RECOVERS. A sender chain is a one-way hash ratchet: the sender holds its chain
 * at its CURRENT position only (`OwnSenderKey`), and every message that waited was sent — so
 * stepped past — before the want arrives. The re-hand hands the chain from the current position,
 * which opens what the sender sends next. The messages that WAITED are answered from the keys
 * the author kept of its own messages (`group_message_keys`): the want names their
 * NUMBERS (`numbers`, at most `KEY_WANT_NUMBERS_MAX`; a held deposit's ids are sealed), and the
 * author answers ONE `group.message-keys` to the asking device with the key of each number the
 * device is entitled to: at or after its record's `from_message_number` (the position it was first
 * handed the epoch from; no record or a null position: none), or one a held copy addressed to it
 * entitled (`group_copy_key_entitlements`). Nothing per number is remembered: a number re-asked
 * because its first answer was lost gets its key again. It answers even with no key, so the
 * receiver learns its want was answered; the answer copies the want's `numbers`, so the receiver
 * marks answered exactly the numbers asked. A want from a member device this device cannot serve
 * (no key, an old epoch) is answered too, with no key. The keys row is queued in the want's
 * own transaction, the re-hand after it commits, so the keys never trail the chain (B7.2).
 * Only the CURRENT epoch is recoverable: a rotation retires the records of older epochs
 * (`retireBefore`), and a want for one is ignored (`old-epoch`).
 *
 * THE RECEIVER OF THE KEYS (`messageKeysApplier`) stores them one-shot, without needing the chain
 * (`group_message_one_shot_keys`, local 0298), only from the chain's own sender device: for a
 * number a want of this device named, or UNASKED (a held copy's keys) when that device's account
 * is an accepted member of the verified chain here, at most `UNASKED_KEYS_MAX` held per chain. It
 * marks answered the asked numbers alone (listed in the answer's `numbers`, or carrying a key).
 * The opener (`groupPayloadOpener`) opens a message behind
 * the held chain with its one-shot key, verified under the HELD chain's signing key
 * (`openWithMessageKey`), and deletes the key; with no key it waits until its NUMBER is answered
 * and is refused `message_key_not_given` once that number was answered without a key.
 *
 * SECURITY. A want only makes the sender re-hand its CURRENT key to a device it already holds as
 * a member device, and give it the keys of its OWN messages that device was entitled to (at or
 * after the position it was first handed, or a copy this device addressed to it): nothing it was
 * not owed. A held copy's keys go only to a device a copy of that very message was addressed to,
 * judged as a want is (accepted member, live device, current epoch). The bound caps the cost at
 * one answered want per member device and chain per ten minutes.
 */

import type { Tx } from "@/infrastructure/db";
import type { OutboxOpInput, OutboxRow } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";
import {
  encodeGroupControl,
  GROUP_CONTROL_SENDERS,
  mintGroupEventId,
} from "@/data/crypto/v2/groupEvent";
import type { ChainVerdict } from "@/data/crypto/v2/groupState";
import { liveDevices } from "@/data/crypto/v2/roster";
import type { SenderKeyStore } from "@/data/crypto/v2/senderKeyStore";
import type { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import type { GroupMessageKeyRepository } from "@/data/repositories/RetryRecordRepositories";
import type { GroupMessageOneShotKeyRepository } from "@/data/repositories/GroupMessageOneShotKeyRepository";
import { senderKeyPublicHalf } from "@/data/crypto/v2/senderKey";
import { parseGroupPayload } from "@/data/crypto/v2/groupEnvelope";
import type { GroupCopyKeyRepository } from "@/data/repositories/GroupCopyKeyRepository";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { DEPOSITS_WAITING } from "@/config/deliveryTiming";
import { SENDER_KEY_LANDED, type SenderKeyLanded } from "./senderKeyLanded";
import type { SenderKeyRecipientRepository } from "@/data/repositories/SenderKeyRecipientRepository";
import { GROUP_CONTROL_OP } from "@/core/use-cases/groups/queueSenderKeyDistribution";
import { keyRecipients, type MemberTrust } from "@/core/use-cases/groups/distributeSenderKey";
import type { GroupMemberStatus } from "@/data/crypto/v2/groupStateV4";
import { controlFields } from "./contactDelivery";
import {
  DmRowUnsettleableError,
  type DepositApplier,
  type DmEventType,
  type DmPlan,
  type OpenedDmEvent,
} from "./interfaces";

export const KEY_WANT_EVENT = "group.key-want" as const;
/** A message waits this long on its key before its receiver asks: its first re-ask. */
export const KEY_WANT_AFTER_MS = 2 * 60_000;
/** One want per (sender device, conversation, epoch) at most this often, durably. */
export const KEY_WANT_EVERY_MS = 60 * 60_000;
/** The sender answers one asking device per conversation at most this often. */
export const KEY_WANT_ANSWER_EVERY_MS = 10 * 60_000;
/** The author's answer to a want: the keys of the numbers it named. */
export const MESSAGE_KEYS_EVENT = "group.message-keys" as const;
/** Message numbers one want names at most (B7.1); waits past it are asked by a later want. */
export const KEY_WANT_NUMBERS_MAX = 200;
/** Keys one chain may hold here that no want asked for (a held copy's). */
export const UNASKED_KEYS_MAX = 200;

/** A `grp.control` row of a key want, as the outbox holds it. */
export interface KeyWantRow {
  type: typeof KEY_WANT_EVENT;
  peer_user_id: string;
  to_device_id: string;
  event_id: string;
  own_copy: false;
  body: {
    conversation_id: string;
    sender_device_id: string;
    epoch: number;
    min_message_number: number;
    /** The waiting numbers, ascending, distinct, `min_message_number` first (B7.1). */
    numbers: number[];
    /**
     * The asker holds the sender's chain of this epoch: it wants the keys of these numbers only,
     * no re-hand. Absent: it holds none (a want of an older build is read the same).
     */
    chain_held?: true;
  };
}

/**
 * A `grp.control` row of the author's answer, as the outbox holds it: each key under this
 * device's own seal (`group_message_keys.sealed_key` as kept), opened only at the plan — a key
 * never rests in the outbox in the clear.
 */
export interface MessageKeysRow {
  type: typeof MESSAGE_KEYS_EVENT;
  peer_user_id: string;
  to_device_id: string;
  event_id: string;
  own_copy: false;
  body: {
    conversation_id: string;
    sender_device_id: string;
    epoch: number;
    /**
     * The chain's signing key the keys were kept under; null only with no key (an epoch the
     * sender no longer holds, or no key at all: nothing to verify).
     */
    signing_public: string | null;
    keys: Array<{ message_number: number; sealed_key: string }>;
    /**
     * The numbers the want asked, copied from it: what this answer answers, a number with no
     * key declined. Absent on a row queued by an older build.
     */
    numbers?: number[];
  };
}

export class KeyWantRowMalformedError extends DmRowUnsettleableError {
  constructor(detail: string) {
    super(GROUP_CONTROL_OP, `key-want-row-malformed: ${detail}`);
    this.name = "KeyWantRowMalformedError";
  }
}

const isStr = (v: unknown): v is string => typeof v === "string" && v !== "";
const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
/** 1..`KEY_WANT_NUMBERS_MAX` counts, strictly ascending. */
const isNumbers = (v: unknown): v is number[] =>
  Array.isArray(v) &&
  v.length >= 1 &&
  v.length <= KEY_WANT_NUMBERS_MAX &&
  v.every((n, i) => isCount(n) && (i === 0 || n > (v[i - 1] as number)));
/** Base64 of exactly 32 bytes (a message key, a signing public key). */
const isKey32 = (v: unknown): v is string => {
  if (!isStr(v)) return false;
  try {
    return fromBase64(v).length === 32;
  } catch {
    return false;
  }
};

/** A signing key, or null only for an answer that carries no key. */
const signerFits = (v: unknown, keyCount: number): boolean =>
  isKey32(v) || (v === null && keyCount === 0);

/** A key want's row, or null for a row of another control type. */
export function keyWantRowOf(row: Pick<OutboxRow, "op" | "payload">): KeyWantRow | null {
  if (row.op !== GROUP_CONTROL_OP) return null;
  let p: Partial<KeyWantRow>;
  try {
    p = JSON.parse(row.payload) as Partial<KeyWantRow>;
  } catch {
    throw new KeyWantRowMalformedError("not JSON");
  }
  if (p.type !== KEY_WANT_EVENT) return null;
  if (!isStr(p.peer_user_id)) throw new KeyWantRowMalformedError("peer_user_id");
  if (!isStr(p.to_device_id)) throw new KeyWantRowMalformedError("to_device_id");
  if (!isStr(p.event_id) || !/^[0-9a-f]{32}$/.test(p.event_id)) {
    throw new KeyWantRowMalformedError("event_id");
  }
  const b = p.body;
  if (
    !b ||
    !isStr(b.conversation_id) ||
    b.sender_device_id !== p.to_device_id ||
    !isCount(b.epoch) ||
    !isCount(b.min_message_number) ||
    !isNumbers(b.numbers) ||
    b.numbers[0] !== b.min_message_number ||
    (b.chain_held !== undefined && b.chain_held !== true)
  ) {
    throw new KeyWantRowMalformedError("body");
  }
  return p as KeyWantRow;
}

/** The author's answer's row, or null for a row of another control type. */
export function messageKeysRowOf(row: Pick<OutboxRow, "op" | "payload">): MessageKeysRow | null {
  if (row.op !== GROUP_CONTROL_OP) return null;
  let p: Partial<MessageKeysRow>;
  try {
    p = JSON.parse(row.payload) as Partial<MessageKeysRow>;
  } catch {
    throw new KeyWantRowMalformedError("not JSON");
  }
  if (p.type !== MESSAGE_KEYS_EVENT) return null;
  if (!isStr(p.peer_user_id)) throw new KeyWantRowMalformedError("peer_user_id");
  if (!isStr(p.to_device_id)) throw new KeyWantRowMalformedError("to_device_id");
  if (!isStr(p.event_id) || !/^[0-9a-f]{32}$/.test(p.event_id)) {
    throw new KeyWantRowMalformedError("event_id");
  }
  const b = p.body;
  if (
    !b ||
    !isStr(b.conversation_id) ||
    !isStr(b.sender_device_id) ||
    !isCount(b.epoch) ||
    !Array.isArray(b.keys) ||
    !signerFits(b.signing_public, b.keys.length) ||
    b.keys.length > KEY_WANT_NUMBERS_MAX ||
    !b.keys.every(k => isCount(k?.message_number) && isStr(k?.sealed_key)) ||
    (b.numbers !== undefined && !isNumbers(b.numbers))
  ) {
    throw new KeyWantRowMalformedError("message-keys body");
  }
  return p as MessageKeysRow;
}

/**
 * The plan of the author's answer: each key opened from this device's own seal here, at the
 * plan, and carried inside the pairwise-sealed control to the ONE asking device.
 */
export function planMessageKeys(
  row: MessageKeysRow,
  openKey: (sealed: string) => Uint8Array,
): DmPlan {
  const b = row.body;
  const fields = {
    conversation_id: b.conversation_id,
    sender_device_id: b.sender_device_id,
    epoch: b.epoch,
    signing_public: b.signing_public,
    keys: b.keys.map(k => ({
      message_number: k.message_number,
      message_key: toBase64(openKey(k.sealed_key)),
    })),
    ...(b.numbers !== undefined ? { numbers: b.numbers } : {}),
  };
  return {
    event: {
      type: MESSAGE_KEYS_EVENT as DmEventType,
      eventId: row.event_id,
      conversationId: b.conversation_id,
      body: encodeGroupControl(MESSAGE_KEYS_EVENT, { ...fields, event_id: row.event_id }),
    },
    peers: [row.peer_user_id],
    ownCopy: false,
    toDevice: { userId: row.peer_user_id, deviceId: row.to_device_id },
  };
}

/** The plan of a key want: to the ONE sender device it names, an own sibling included. */
export function planKeyWant(row: KeyWantRow): DmPlan {
  return {
    event: {
      type: KEY_WANT_EVENT as DmEventType,
      eventId: row.event_id,
      conversationId: row.body.conversation_id,
      body: encodeGroupControl(KEY_WANT_EVENT, { ...row.body, event_id: row.event_id }),
    },
    peers: [row.peer_user_id],
    ownCopy: false,
    toDevice: { userId: row.peer_user_id, deviceId: row.to_device_id },
  };
}

/** What one `group.message-keys` row carries (`MessageKeysRow`), before it is queued. */
interface MessageKeysAnswer {
  peerUserId: string;
  toDeviceId: string;
  conversationId: string;
  senderDeviceId: string;
  epoch: number;
  signingPublic: string | null;
  keys: MessageKeysRow["body"]["keys"];
  /** The want's numbers it answers; absent on a held copy's keys, which answer no want. */
  numbers?: number[];
}

/**
 * Queue ONE `group.message-keys` row in `tx`: the one carrier of an author's kept keys, the
 * answer to a want and a held copy's keys alike (one plan, `planMessageKeys`; one applier).
 */
async function queueMessageKeys(
  outbox: { enqueue(tx: Tx, op: OutboxOpInput): Promise<{ outbox_id: string }> },
  a: MessageKeysAnswer,
  tx: Tx,
): Promise<void> {
  const eventId = mintGroupEventId();
  const row: MessageKeysRow = {
    type: MESSAGE_KEYS_EVENT,
    peer_user_id: a.peerUserId,
    to_device_id: a.toDeviceId,
    event_id: eventId,
    own_copy: false,
    body: {
      conversation_id: a.conversationId,
      sender_device_id: a.senderDeviceId,
      epoch: a.epoch,
      signing_public: a.signingPublic,
      keys: a.keys,
      ...(a.numbers !== undefined ? { numbers: a.numbers } : {}),
    },
  };
  await outbox.enqueue(tx, {
    op: GROUP_CONTROL_OP,
    idempotency_key: eventId,
    conversation_id: a.conversationId,
    payload: row as unknown as Record<string, unknown>,
  });
}

// ── The receiver ────────────────────────────────────────────────────────────

export interface KeyWantQueueDeps {
  /** The group's verified chain as this device holds it (`privateChainVerdict`), through `tx`. */
  chainFor: (conversationId: string, tx: Tx) => Promise<ChainVerdict>;
  waiting: Pick<DepositWaitingRepository, "keyWaitNumbers" | "unaskedKeyWaitNumbers">;
  outbox: { enqueue(tx: Tx, op: OutboxOpInput): Promise<{ outbox_id: string }> };
  nowMs: () => number;
  /**
   * Whether this device holds the sender's chain of that epoch (`sender_keys`), through `tx`: the
   * want then says `chain_held` and asks for keys only.
   */
  holdsChain: (wait: KeyWait, tx: Tx) => Promise<boolean>;
}

/** The chain a group message waits on, as its held wait names it. */
export interface KeyWait {
  /** The conversation the payload names (a group or one of its rooms: keys are per room). */
  groupId: string;
  senderUserId: string;
  senderDeviceId: string;
  epoch: number;
}

/**
 * Queue one `group.key-want` for the chain `wait` names, in the wait's own transaction, naming the
 * waiting numbers no want asked yet (or asked over an hour ago, unanswered). Not queued when the
 * chain is not verified here, when a want of the chain went within the sender's answer spacing,
 * or when every waiting number was asked. Answers what it did.
 */
export async function queueKeyWant(
  deps: KeyWantQueueDeps,
  wait: KeyWait,
  tx: Tx,
): Promise<"sent" | "bounded" | "unverified"> {
  const chain = await deps.chainFor(wait.groupId, tx);
  // MUTATION: asked on any chain — a device that has not read the group asks for a key it could
  //   not judge, and asks the sender for nothing it is owed.
  if (chain.kind !== "verified") return "unverified";
  const now = deps.nowMs();
  const last = await tx.get<{ sent_ms: number }>(
    `SELECT sent_ms FROM group_key_wants
      WHERE conversation_id = ? AND sender_user_id = ? AND sender_device_id = ? AND epoch = ?`,
    [wait.groupId, wait.senderUserId, wait.senderDeviceId, wait.epoch],
  );
  // The chain's spacing is the sender's own (`too-soon`): a want inside it would be dropped
  // unanswered, and its numbers recorded as asked for an hour. So nothing is recorded; the next
  // re-filing past it sends ONE want naming every number not asked yet (the behind filings of a
  // pass coalesce here).
  // MUTATION: no chain spacing — the behind filings of 4..8 a minute after the answer to 3 each
  //   send a want the sender drops `too-soon`, and their numbers wait an hour to be asked again.
  if (last && now - last.sent_ms < KEY_WANT_ANSWER_EVERY_MS) return "bounded";
  // The numbers that wait and may be named, lowest first: what the author answers with keys
  // (B7.1). The hourly bound is per NUMBER: a number asked within the hour and unanswered is not
  // named again, one answered without its key never is. Waits past the cap are named later.
  // MUTATION: every waiting number named — a number already asked is asked again every ten
  //   minutes, and one the author declined is asked for a month.
  const numbers = await deps.waiting.unaskedKeyWaitNumbers(
    tx,
    wait,
    now - KEY_WANT_EVERY_MS,
    KEY_WANT_NUMBERS_MAX,
  );
  if (numbers.length === 0) {
    // Every waiting number was asked: bounded. No wait at all is the caller's fault, named.
    if ((await deps.waiting.keyWaitNumbers(tx, wait, 1)).length === 0) {
      throw new Error("a key want with no wait on its chain: the caller filed none in this tx");
    }
    return "bounded";
  }
  const lowest = numbers[0];
  // The chain row keeps the spacing; each named number is asked now and unanswered until its
  // answer comes (`group_key_want_numbers`, local 0299).
  await tx.execute(
    `INSERT INTO group_key_wants
       (conversation_id, sender_user_id, sender_device_id, epoch, sent_ms)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(conversation_id, sender_user_id, sender_device_id, epoch)
     DO UPDATE SET sent_ms = excluded.sent_ms`,
    [wait.groupId, wait.senderUserId, wait.senderDeviceId, wait.epoch, now],
  );
  for (const n of numbers) {
    await tx.execute(
      `INSERT INTO group_key_want_numbers
         (conversation_id, sender_user_id, sender_device_id, epoch, message_number, asked_ms,
          answered_ms)
       VALUES (?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT(conversation_id, sender_user_id, sender_device_id, epoch, message_number)
       DO UPDATE SET asked_ms = excluded.asked_ms, answered_ms = NULL`,
      [wait.groupId, wait.senderUserId, wait.senderDeviceId, wait.epoch, n, now],
    );
  }
  // A chain held here needs no re-hand: the want asks for the keys of its numbers only.
  // MUTATION: never said — every answer re-seals the sender's chain for a device that holds it.
  const chainHeld = await deps.holdsChain(wait, tx);
  const eventId = mintGroupEventId();
  const row: KeyWantRow = {
    type: KEY_WANT_EVENT,
    peer_user_id: wait.senderUserId,
    to_device_id: wait.senderDeviceId,
    event_id: eventId,
    own_copy: false,
    body: {
      conversation_id: wait.groupId,
      sender_device_id: wait.senderDeviceId,
      epoch: wait.epoch,
      min_message_number: lowest,
      numbers,
      ...(chainHeld ? { chain_held: true as const } : {}),
    },
  };
  await deps.outbox.enqueue(tx, {
    op: GROUP_CONTROL_OP,
    idempotency_key: eventId,
    conversation_id: wait.groupId,
    payload: row as unknown as Record<string, unknown>,
  });
  logger.info("groupCrypto.key_want_sent", {
    conversationId: wait.groupId,
    epoch: wait.epoch,
    min_message_number: lowest,
    numbers: numbers.length,
    chain_held: chainHeld,
  });
  return "sent";
}

// ── The sender ──────────────────────────────────────────────────────────────

export interface KeyWantApplierDeps {
  selfUserId: string;
  selfDeviceId: string;
  chainFor: (conversationId: string, tx: Tx) => Promise<ChainVerdict>;
  /** The verified roster this device holds for an account (its own included), through `tx`. */
  trustOf: (userId: string, tx: Tx) => Promise<MemberTrust | null>;
  keys: Pick<SenderKeyStore, "loadOwn">;
  recipients: Pick<SenderKeyRecipientRepository, "handOverOf" | "oweAgain">;
  /**
   * The held copies' entitlements and the want's bound (local 0330): what a copy addressed to the
   * asking device entitled it to, and when a want of it for this chain was last answered.
   */
  answers: Pick<GroupCopyKeyRepository, "entitledNumbers" | "lastAnswered" | "recordAnswered">;
  /** The server's clock: what a roster entry's window and the ten minutes are judged at. */
  nowMs: () => number;
  /** Runs `work` once `tx` has committed (`makeAfterCommit`), its failure named. */
  afterCommit: (tx: Tx, work: () => Promise<void>) => void;
  /** The re-hand of one conversation; whether that device was handed the key (`rehandAnswering`). */
  rehandAnswering: (conversationId: string, device: string) => Promise<boolean>;
  /** The keys this device kept of its own messages, by chain position (B7.1). */
  messageKeys: Pick<GroupMessageKeyRepository, "atPosition">;
  outbox: { enqueue(tx: Tx, op: OutboxOpInput): Promise<{ outbox_id: string }> };
}

type Ignored =
  | "malformed"
  | "another-device"
  | "own-device"
  | "no-chain"
  | "not-a-member"
  | "no-roster"
  | "device-not-listed"
  | "no-key"
  | "old-epoch"
  | "too-soon";

/** The sender's applier of an arrived `group.key-want`, inside the deposit's transaction. */
export function keyWantApplier(deps: KeyWantApplierDeps): DepositApplier {
  const ignored = (why: Ignored, conversationId: string | null, extra?: Record<string, unknown>) =>
    void logger.info("groupCrypto.key_want_ignored", { why, conversationId, ...extra });
  return {
    async apply(e: OpenedDmEvent, tx: Tx): Promise<void> {
      const f = controlFields(e.body);
      const conversationId = f?.conversation_id;
      if (
        !isStr(conversationId) ||
        !isStr(f?.sender_device_id) ||
        !isCount(f?.epoch) ||
        !isCount(f?.min_message_number) ||
        !isNumbers(f?.numbers) ||
        f.numbers[0] !== f.min_message_number ||
        // Absent from a want of an older build: it holds no chain, as today.
        (f.chain_held !== undefined && typeof f.chain_held !== "boolean")
      ) {
        return ignored("malformed", isStr(conversationId) ? conversationId : null);
      }
      const epoch = f.epoch;
      const numbers = f.numbers;
      const chainHeld = f.chain_held === true;
      // MUTATION: not compared — any device of this account answers, and re-hands its own key
      //   for a chain another device holds.
      if (f.sender_device_id !== deps.selfDeviceId)
        return ignored("another-device", conversationId);
      if (e.sender.userId === deps.selfUserId && e.sender.deviceId === deps.selfDeviceId) {
        return ignored("own-device", conversationId);
      }
      const chain = await deps.chainFor(conversationId, tx);
      if (chain.kind !== "verified") return ignored("no-chain", conversationId);
      // A private group's verdict carries each member's status (`privateChainVerdict`).
      const members = chain.members as unknown as ReadonlyArray<{
        userId: string;
        status: GroupMemberStatus;
      }>;
      // The rule the catalogue names for it (`member`): an ACCEPTED member of the verified chain.
      // MUTATION: not asked — a removed member's device is handed the current key on request.
      if (
        GROUP_CONTROL_SENDERS[KEY_WANT_EVENT] !== "member" ||
        !keyRecipients(members).includes(e.sender.userId)
      ) {
        return ignored("not-a-member", conversationId);
      }
      const nowMs = deps.nowMs();
      const trust = await deps.trustOf(e.sender.userId, tx);
      if (!trust) return ignored("no-roster", conversationId);
      // MUTATION: the roster not read — a device the asking account revoked is handed the key.
      if (!liveDevices(trust.roster, nowMs).some(d => d.deviceId === e.sender.deviceId)) {
        return ignored("device-not-listed", conversationId);
      }
      // The answer to the ONE asking device, queued in this transaction: `numbers` copied from
      // the want, so the asker marks answered exactly what it asked (never the chain).
      const answer = (signingPublic: string | null, keys: MessageKeysRow["body"]["keys"]) =>
        queueMessageKeys(
          deps.outbox,
          {
            peerUserId: e.sender.userId,
            toDeviceId: e.sender.deviceId,
            conversationId,
            senderDeviceId: deps.selfDeviceId,
            epoch,
            signingPublic,
            keys,
            // MUTATION: not copied — the asker cannot tell a declined number from one not asked,
            //   and asks for it hourly for a month.
            numbers,
          },
          tx,
        );
      // From here the asker is a member device by this device's verified state: a want this
      // device cannot serve is answered with no key, so the asker refuses its messages by name
      // instead of asking hourly for thirty days. Nothing is re-handed for it.
      const own = await deps.keys.loadOwn(conversationId, deps.selfUserId, deps.selfDeviceId, tx);
      if (!own) {
        // MUTATION: ignored silently — the asker asks for these numbers every hour for a month.
        await answer(null, []);
        return ignored("no-key", conversationId);
      }
      // MUTATION: any epoch answered — a want for a retired epoch re-hands the current key for
      //   nothing (or, read the other way, resurrects nothing it could).
      if (own.key.epoch !== epoch) {
        await answer(null, []);
        return ignored("old-epoch", conversationId, { epoch, current: own.key.epoch });
      }
      const device = {
        conversationId,
        epoch,
        userId: e.sender.userId,
        deviceId: e.sender.deviceId,
      };
      // The bound is on ANSWERED wants of this device for this chain, measured from the last one
      // answered: never from its last hand-over (a re-hand of the current position just recorded
      // says nothing of the numbers below it), and a device with no record is
      // bounded the same. Answered with nothing: the asker spaces its wants by the same ten
      // minutes.
      // MUTATION: bounded by the record's `distributed_at` — the held copies a door's re-hand
      //   just followed wait an hour for their keys.
      // MUTATION: no bound — one member device makes this device seal its keys on every want.
      const last = await deps.answers.lastAnswered(tx, device);
      if (last !== null && nowMs - last < KEY_WANT_ANSWER_EVERY_MS) {
        return ignored("too-soon", conversationId);
      }
      const record = await deps.recipients.handOverOf(
        conversationId,
        epoch,
        e.sender.userId,
        e.sender.deviceId,
        tx,
      );
      // The keys of the messages that waited, decided in this apply with the re-hand. A
      // member is never given the key of a message it was not entitled to: below its record's
      // first position (or with no position at all) unless a copy of that very message was
      // addressed to it.
      // MUTATION: the entitlement not read — a device handed the epoch late reads what was said
      //   before it was owed it.
      const entitledFrom = record?.fromMessageNumber ?? null;
      // MUTATION: the held copies' rows not read — a copy delivered below the re-hand's start is
      //   declined to the very device it was addressed to.
      const byCopy = await deps.answers.entitledNumbers(tx, device, numbers);
      const signingPublic = toBase64(senderKeyPublicHalf(own.key).signingPublicKey);
      const keys: MessageKeysRow["body"]["keys"] = [];
      let below = 0;
      let missing = 0;
      let givenByCopy = 0;
      for (const n of numbers) {
        const byRecord = entitledFrom !== null && n >= entitledFrom;
        if (!byRecord && !byCopy.has(n)) {
          below++;
          continue;
        }
        const kept = await deps.messageKeys.atPosition(conversationId, epoch, n, tx);
        // A key kept under another signing key is not this chain's: never given as if it were.
        if (!kept || kept.signing_public !== signingPublic) {
          missing++;
          continue;
        }
        keys.push({ message_number: n, sealed_key: kept.sealed_key });
        if (!byRecord) givenByCopy++;
      }
      // Queued first (in this transaction): the re-hand's row comes after it commits, so the keys
      // never trail the chain. Answered even with no key: the receiver learns it was answered.
      // Nothing per number is remembered: a number asked again (its answer lost) is given again.
      // MUTATION: not queued with no key — a behind-chain message waits for an answer for a month.
      await answer(signingPublic, keys);
      // The bound counts from this answer, in its transaction.
      // MUTATION: not recorded — the bound never holds and every want is answered.
      await deps.answers.recordAnswered(tx, device, nowMs);
      logger.info("groupCrypto.message_keys_answered", {
        conversationId,
        epoch,
        asked: numbers.length,
        given: keys.length,
        given_by_copy: givenByCopy,
        skipped_below_entitlement: below,
        missing,
        chain_held: chainHeld,
      });
      // A device that holds the chain asked for keys alone: nothing is re-sealed for it.
      // MUTATION: re-handed all the same — every answer re-seals the chain for a device holding it.
      if (chainHeld) return;
      if (record) {
        await deps.recipients.oweAgain(
          conversationId,
          epoch,
          e.sender.userId,
          e.sender.deviceId,
          new Date(nowMs).toISOString(),
          tx,
        );
      }
      const target = `${e.sender.userId}:${e.sender.deviceId}`;
      deps.afterCommit(tx, async () => {
        const handed = await deps.rehandAnswering(conversationId, target);
        // Nothing handed: the re-hand's guards stopped it (a rotation due, the head moved, the
        // clock unmeasured). The record stays owed, so the next send hands it.
        logger.info("groupCrypto.key_want_answered", { conversationId, epoch, handed });
      });
    },
  };
}

// ── A held copy's keys, at its job's insert ───────────────────────

export interface HeldCopyKeysDeps {
  selfUserId: string;
  selfDeviceId: string;
  chainFor: (conversationId: string, tx: Tx) => Promise<ChainVerdict>;
  /** The verified roster this device holds for an account (its own included), through `tx`. */
  trustOf: (userId: string, tx: Tx) => Promise<MemberTrust | null>;
  keys: Pick<SenderKeyStore, "loadOwn">;
  recipients: Pick<SenderKeyRecipientRepository, "firstPositionsOf">;
  messageKeys: Pick<GroupMessageKeyRepository, "atPosition">;
  entitlements: Pick<GroupCopyKeyRepository, "entitle">;
  outbox: { enqueue(tx: Tx, op: OutboxOpInput): Promise<{ outbox_id: string }> };
  nowMs: () => number;
}

/** The scheduler's port: called in the transaction that inserts a group content copy's jobs. */
export interface HeldCopyKeys {
  /**
   * `payload` is the copy's group payload (this device's own, one chain position); `devices` the
   * member devices its jobs are being inserted for, in `tx`.
   */
  oweCopies(
    tx: Tx,
    payload: Uint8Array,
    devices: ReadonlyArray<{ userId: string; deviceId: string }>,
  ): Promise<void>;
}

type CopyKeysSkipped =
  "not-a-member" | "no-roster" | "device-not-listed" | "conversation-closed" | "missing";

const utf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * THE INVARIANT: when a job delivers group message (e, n) to device d, d can open n. A device
 * holding a hand-over of e from at or below n opens it on its chain; for any other (no record, or
 * a record whose first position is above n — a member whose door came after the send, re-handed
 * at the chain's current position) the copy's job is inserted with, in the same transaction, the
 * device's entitlement to n and ONE `group.message-keys` row to it with the kept key of n. The
 * keys row is a pairwise control, never part of the copy: a group copy is the chain's one payload
 * under the outer deposit seal, with no pairwise session to carry a key (`groupDeposit.ts`).
 *
 * The device is judged as a want's asker is: an accepted member of the verified chain, listed
 * live by its verified roster, at this device's CURRENT epoch. Anything else owes nothing here
 * (its copy waits, and a want of it is judged by the same rules), said by name.
 */
export function makeHeldCopyKeys(deps: HeldCopyKeysDeps): HeldCopyKeys {
  return {
    async oweCopies(tx, payload, devices) {
      if (devices.length === 0) return;
      const { context } = parseGroupPayload(utf8.decode(payload));
      const conversationId = context.groupId;
      const epoch = context.epoch;
      const n = context.messageNumber;
      // Only this device's own copies are its to owe.
      if (
        context.senderUserId !== deps.selfUserId ||
        context.senderDeviceId !== deps.selfDeviceId
      ) {
        throw new Error("held copy keys: a payload this device did not write");
      }
      const firsts = await deps.recipients.firstPositionsOf(conversationId, epoch, tx);
      // MUTATION: every device owed — each message queues keys to every member device.
      // MUTATION: only a device with no record — one re-handed above n before its copy waits.
      const uncovered = devices.filter(d => {
        const from = firsts.get(`${d.userId}:${d.deviceId}`);
        return from === undefined || from === null || from > n;
      });
      if (uncovered.length === 0) return;
      const said = { conversationId, epoch, message_number: n };
      const chain = await deps.chainFor(conversationId, tx);
      if (chain.kind !== "verified") {
        logger.info("groupCrypto.copy_keys_not_owed", {
          ...said,
          why: "no-chain",
          devices: uncovered.length,
        });
        return;
      }
      const own = await deps.keys.loadOwn(conversationId, deps.selfUserId, deps.selfDeviceId, tx);
      // A rotation since the send retired e: no want of it is answered, nothing is owed for it.
      if (!own || own.key.epoch !== epoch) {
        logger.info("groupCrypto.copy_keys_not_owed", {
          ...said,
          why: own ? "old-epoch" : "no-key",
          devices: uncovered.length,
        });
        return;
      }
      const members = chain.members as unknown as ReadonlyArray<{
        userId: string;
        status: GroupMemberStatus;
      }>;
      const accepted = new Set(keyRecipients(members));
      const signingPublic = toBase64(senderKeyPublicHalf(own.key).signingPublicKey);
      const kept = await deps.messageKeys.atPosition(conversationId, epoch, n, tx);
      // A key kept under another signing key is not this chain's: never given as if it were.
      const key = kept && kept.signing_public === signingPublic ? kept.sealed_key : null;
      const nowMs = deps.nowMs();
      const trusts = new Map<string, MemberTrust | null>();
      const skipped: Partial<Record<CopyKeysSkipped, number>> = {};
      const skip = (why: CopyKeysSkipped) => void (skipped[why] = (skipped[why] ?? 0) + 1);
      let owed = 0;
      for (const d of uncovered) {
        // MUTATION: membership not read — a removed member's device is given the key of a copy.
        if (!accepted.has(d.userId)) {
          skip("not-a-member");
          continue;
        }
        if (!trusts.has(d.userId)) trusts.set(d.userId, await deps.trustOf(d.userId, tx));
        const trust = trusts.get(d.userId) ?? null;
        if (!trust) {
          skip("no-roster");
          continue;
        }
        // MUTATION: the roster not read — a device the account revoked is handed a message key.
        if (!liveDevices(trust.roster, nowMs).some(r => r.deviceId === d.deviceId)) {
          skip("device-not-listed");
          continue;
        }
        // The entitlement first: it stands even when the key is no longer kept (a want of n is
        // then answered without it, by name, as for any number).
        // MUTATION: not written — a want for n after its keys row was lost is declined.
        const entitled = await deps.entitlements.entitle(
          tx,
          { conversationId, epoch, userId: d.userId, deviceId: d.deviceId },
          n,
          nowMs,
        );
        if (!entitled) {
          skip("conversation-closed");
          continue;
        }
        if (key === null) {
          skip("missing");
          continue;
        }
        // MUTATION: not queued — the copy waits on the device for a want, an hour at worst.
        await queueMessageKeys(
          deps.outbox,
          {
            peerUserId: d.userId,
            toDeviceId: d.deviceId,
            conversationId,
            senderDeviceId: deps.selfDeviceId,
            epoch,
            signingPublic,
            keys: [{ message_number: n, sealed_key: key }],
          },
          tx,
        );
        owed++;
      }
      logger.info("groupCrypto.copy_keys_owed", {
        ...said,
        devices: uncovered.length,
        owed,
        ...skipped,
      });
    },
  };
}

// ── The receiver of the keys ────────────────────────────────────────────────

export interface MessageKeysApplierDeps {
  oneShot: Pick<
    GroupMessageOneShotKeyRepository,
    "wantSent" | "put" | "askedNumbers" | "markNumbersAnswered" | "pruneBefore" | "countOf"
  >;
  /** The group's verified chain as this device holds it (`privateChainVerdict`), through `tx`. */
  chainFor: (conversationId: string, tx: Tx) => Promise<ChainVerdict>;
  /** Seals a 32-byte key under this device's own wrap key (`sealArchiveKeyBytes`). */
  sealKey: (key: Uint8Array) => string;
  nowMs: () => number;
}

type KeysIgnored =
  "malformed" | "not-the-sender" | "not-asked" | "unasked-not-a-member" | "unasked-past-cap";

/**
 * The receiver's applier of an arrived `group.message-keys`, inside the deposit's
 * transaction. Stored WITHOUT the chain (B7.2): the opener judges each key under the HELD chain's
 * signing key when it opens. Taken only from the chain's own sender device (the certificate's
 * sender, never the payload's word). A key for a number a want of this device named (its row in
 * `group_key_want_numbers`) is taken; one no want named (a held copy's keys) only
 * when that device's account is an ACCEPTED member of the verified chain here, and while the
 * chain holds fewer than `UNASKED_KEYS_MAX` keys. What it answers is per NUMBER: each asked number
 * the answer lists in `numbers`, and each that came with a key, is marked answered; no other
 * number is (a chain-level mark refused messages no want had named).
 */
export function messageKeysApplier(deps: MessageKeysApplierDeps): DepositApplier {
  const ignored = (why: KeysIgnored, conversationId: string | null, extra?: object) =>
    void logger.info("groupCrypto.message_keys_ignored", { why, conversationId, ...extra });
  return {
    async apply(e: OpenedDmEvent, tx: Tx): Promise<void> {
      const f = controlFields(e.body);
      const conversationId = f?.conversation_id;
      const keysIn = f?.keys;
      if (
        !isStr(conversationId) ||
        !isStr(f?.sender_device_id) ||
        !isCount(f?.epoch) ||
        !Array.isArray(keysIn) ||
        !signerFits(f?.signing_public, keysIn.length) ||
        keysIn.length > KEY_WANT_NUMBERS_MAX ||
        !keysIn.every(
          k =>
            isCount((k as { message_number?: unknown })?.message_number) &&
            isKey32((k as { message_key?: unknown })?.message_key),
        ) ||
        // Absent from an older build's answer and from a held copy's keys; present, it must
        // be what a want names.
        // MUTATION: not read — an answer naming garbage marks numbers this device never asked.
        (f?.numbers !== undefined && !isNumbers(f.numbers))
      ) {
        return ignored("malformed", isStr(conversationId) ? conversationId : null);
      }
      // MUTATION: the payload's device believed — another device of the account answers for a
      //   chain it never held.
      if (e.sender.deviceId !== f.sender_device_id)
        return ignored("not-the-sender", conversationId);
      const chain = {
        groupId: conversationId,
        senderUserId: e.sender.userId,
        senderDeviceId: e.sender.deviceId,
        epoch: f.epoch,
      };
      const now = deps.nowMs();
      const keyed = keysIn as Array<{ message_number: number; message_key: string }>;
      const listed = (f.numbers as number[] | undefined) ?? [];
      // The numbers a want of this device named: the proof it asked, kept until the answer comes
      // even when the message is out of its key wait at this moment (held under another reason).
      const asked = (await deps.oneShot.wantSent(tx, chain))
        ? await deps.oneShot.askedNumbers(tx, chain, [
            ...new Set([...listed, ...keyed.map(k => k.message_number)]),
          ])
        : new Set<number>();
      const unasked = keyed.filter(k => !asked.has(k.message_number));
      // Keys no want named (a held copy's): only from an accepted member of the chain
      // as this device verified it, and at most `UNASKED_KEYS_MAX` held per chain.
      let unaskedRoom = 0;
      if (unasked.length > 0) {
        const verdict = await deps.chainFor(conversationId, tx);
        const member =
          verdict.kind === "verified" &&
          keyRecipients(
            verdict.members as unknown as ReadonlyArray<{
              userId: string;
              status: GroupMemberStatus;
            }>,
          ).includes(e.sender.userId);
        // MUTATION: unasked keys stored from anyone — anyone this device has a session with
        //   fills the table.
        if (!member) {
          ignored(asked.size > 0 ? "unasked-not-a-member" : "not-asked", conversationId, {
            unasked: unasked.length,
          });
          if (asked.size === 0) return;
        } else {
          unaskedRoom = Math.max(0, UNASKED_KEYS_MAX - (await deps.oneShot.countOf(tx, chain)));
          // MUTATION: no cap — one member device fills this device's key table without end.
          if (unaskedRoom < unasked.length) {
            ignored("unasked-past-cap", conversationId, {
              unasked: unasked.length,
              room: unaskedRoom,
            });
          }
        }
      }
      let stored = 0;
      let storedUnasked = 0;
      for (const k of keyed) {
        if (!asked.has(k.message_number)) {
          // MUTATION: stored for any number — keys of messages this device never asked for rest
          //   here, past the bound and from non-members.
          if (storedUnasked >= unaskedRoom) continue;
          storedUnasked++;
        }
        await deps.oneShot.put(
          tx,
          chain,
          {
            messageNumber: k.message_number,
            sealedKey: deps.sealKey(fromBase64(k.message_key)),
            signingPublic: f.signing_public as string,
          },
          now,
        );
        stored++;
      }
      if (asked.size === 0 && stored === 0) return;
      // Answered: what the answer lists (a number with no key is declined, and refused by name at
      // its open) and what came with a key (opened by it). Only numbers this device asked.
      // MUTATION: the chain marked — a behind-chain message no want named is refused unasked.
      const answered = [...asked];
      await deps.oneShot.markNumbersAnswered(tx, chain, answered, now);
      await deps.oneShot.pruneBefore(tx, now - DEPOSITS_WAITING.expireAfterMs);
      // What waited on the chain is asked again now, as for a sender key that landed: the
      // listener wakes the sender's waits and starts the retry pass when it woke any
      // (`wireDelivery`). Never woken here in the transaction: the listener
      // then found nothing left to wake, started no pass, and the message stayed shut until
      // the ten-minute round.
      // MUTATION: `makeKeyWaitsDue` in this transaction — the key is stored and nothing opens.
      tx.emit(SENDER_KEY_LANDED, {
        userId: chain.senderUserId,
        groupId: chain.groupId,
        senderDeviceId: chain.senderDeviceId,
        epoch: chain.epoch,
      } satisfies SenderKeyLanded);
      logger.info("groupCrypto.message_keys_received", {
        conversationId,
        epoch: f.epoch,
        given: keysIn.length,
        stored,
        stored_unasked: storedUnasked,
        answered: answered.length,
      });
    },
  };
}
