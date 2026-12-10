/**
 * A message is written at the tap and SEALED WHEN THE OUTBOX SENDS IT.
 *
 * WHY. Sealing a message for a contact this device has not met needs the
 * network: their roster, their prekey bundles, a group's membership chain. It
 * used to run BEFORE anything was written, in the tap's own call, so a socket
 * that dropped during it (the gateway closes them from its side) lost the
 * message: nothing was stored, nothing queued, and the bubble turned red. The
 * outbox is where a write survives the network, so the network work moves to it.
 *
 * THE SHAPE.
 *   1. The tap commits, in ONE local transaction, the message row (its text
 *      sealed under this device's own key, as every own message is), its
 *      receipt, its attachments, and an outbox row `message.create` that holds
 *      everything the server will be sent EXCEPT the ciphertext — and, under
 *      `seal`, what is needed to make it: who it is for and the same self-sealed
 *      body. The plaintext is never in the outbox (the database is encrypted at
 *      rest, but an open one is still read by the app and its logs).
 *   2. When the flusher reaches the row it seals the message (`sealQueuedSend`):
 *      network reads first, then ONE transaction that writes the ratchet and
 *      chain state the seal stepped AND replaces the row's payload with the
 *      ciphertext, `seal` removed. Only then is anything sent.
 *
 * WHY IT IS SAFE FOR THE RATCHET. A seal is idempotent by construction: it has
 * no effect until its transaction commits, and it commits exactly once.
 *   - Everything before the transaction only READS (a roster, a bundle) or
 *     computes in memory (the new session states). A failure there — a dropped
 *     socket, a timeout, a killed app — leaves every session as it was and the
 *     row unsealed, so the next attempt is a fresh seal over the same state.
 *   - The transaction writes the stepped sessions (each guarded by the version
 *     it was loaded at, so a seal that lost a race to another writer rolls back
 *     whole and starts over) together with the payload that carries their
 *     output. A session cannot advance without its message being stored, and a
 *     stored message cannot exist without the sessions that sealed it.
 *   - Once the payload holds `encrypted_content` the row is SEALED. Every later
 *     attempt — after a lost answer, after the app died with the row in flight,
 *     after boot revived it — sends those same bytes under the same idempotency
 *     key and never seals again. A message id is therefore fanned out once, with
 *     one set of keys, whatever happens to the connection.
 *   - The one cost of retrying before the seal commits is that a bundle fetch
 *     claims one of the recipient's one-time prekeys on the server even when the
 *     attempt then fails; the next attempt claims another. The pool running dry
 *     is reported, never absorbed, exactly as for a send tapped twice.
 *
 * FINAL AND TRANSIENT ARE TOLD APART HERE, because the old path could not:
 *   - A transient failure (a transport RpcError, or anything this module does
 *     not recognise) is rethrown untouched. The flusher retries it with backoff
 *     and the message stays PENDING.
 *   - A FINAL answer is an error `refusalOf` maps to a reason: the flusher asks
 *     it, marks the message FAILED with that reason and the outbox row
 *     terminally failed. `refusalOf` is the only place that decides.
 *
 * AN EDIT IS THE SAME. It is a new version of the message, sealed
 * for the same people, and it used to be sealed at its tap — so offline, or on a
 * dropped socket, the edit failed where it was typed. The tap now writes the new
 * text sealed for this device and queues `message.edit` with the same seal
 * request (`queuedEditPayload`); the flusher seals it here, purpose "edit", with
 * the version id that is its `edit_nonce`. The one difference is what the row
 * keeps once sealed: the copy sealed for this device (`own_copy`, never sent),
 * because the acknowledgement of an edit that a newer one already replaced on
 * screen is what the server then holds, and the row keeps that version to put
 * back if the newer one is refused (`MessageRepository.markEditSynced`).
 */

import type { LocalDb } from "@/infrastructure/db";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { MessageRepository } from "@/data/repositories/MessageRepository";
import {
  conversationLaneBusy,
  inConversationLane,
  retryOnConcurrentStateWrite,
} from "@/data/repositories/ConcurrentStateWrite";
import {
  OwnCopyUnreadableError,
  type DirectMessageCrypto,
} from "@/infrastructure/crypto/DirectMessageCrypto";
import {
  GroupStateUnsendableError,
  type GroupEncryptResult,
  type GroupMessageCrypto,
} from "@/infrastructure/crypto/GroupMessageCrypto";
import {
  NoDeviceSealedError,
  PeerRosterUnverifiableError,
  RecipientInactiveError,
} from "@/infrastructure/crypto/directTargets";
import {
  AccountVanishedError,
  DeviceDisplacedError,
  DeviceLapsedError,
  DeviceRemovedError,
} from "@/infrastructure/crypto/deviceRemoved";
import { NoSharedConversationError } from "@/core/use-cases/peerTrust/noSharedConversation";
import { queueMintedKeyHandOver } from "@/core/use-cases/archive/handOverArchiveKey";
import { queueArchiveKeyLink } from "@/core/use-cases/archive/archiveKeyLinks";
import { BLOCKED_BY_THEM, BLOCKED_BY_YOU } from "@/core/use-cases/blocks/blockOps";
import type { OutboxRow, RpcError } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";
import { SEND_REFUSED, type SendFailureReason, type SendRefusalReason } from "@/shared/sendFailure";
import { EDIT_REFUSED, MESSAGE_DELETED_REASON } from "@/shared/editState";
import { DM_SEND_OP } from "@/core/use-cases/dm/sendDm";
import { GRP_SEND_OP, readdressKeyPrefix } from "@/core/use-cases/groups/grpPlanners";

/** The outbox op of a message sealed when it is sent. */
export const QUEUED_SEND_OP = "message.create";

/** The outbox op of an edit sealed when it is sent. */
export const QUEUED_EDIT_OP = "message.edit";

/** The payload key holding what a row not yet sealed needs; absent once it is. */
const SEAL_KEY = "seal";

/**
 * The payload key of a SEALED edit holding the version's copy sealed under this
 * device's own key. Kept on this device only: stripped from what is sent
 * (`wireOfQueued`), read when the edit is acknowledged (`ownCopyOfSealedEdit`).
 */
const OWN_COPY_KEY = "own_copy";

/**
 * What it takes to seal a queued message, kept in its outbox row until it is.
 *
 * A PUBLIC GROUP'S, AND NOTHING ELSE. A DM is a `dm.send` and a private group's
 * message a `grp.send`: both are deposits, sealed per device by the
 * deposit scheduler. The direct kind this request once had (a DM fanned out into
 * one `message.create`) is gone with its fan-out: a DM has no server
 * row to create, and a row naming it is refused by name (`SealUnreadableError`).
 */
export interface QueuedSendSeal {
  kind: "group";
  /** This account. */
  user_id: string;
  /** Always null: a group's message names no recipient. Kept as the stored shape. */
  recipient_user_id: null;
  /** The version being sent: bound into the body, and the row's `version_id`. */
  version_id: string;
  /** The message's own `sent_at`, ISO: bound into the body, however late it is sealed. */
  sent_at: string;
  /** The body sealed under this device's own key — the message row's `encrypted_content`. */
  self_sealed: string;
}

/** A `message.create` or `message.edit` row that has not been sealed yet, read back. */
export interface QueuedSend {
  /** What is sealed: the message, or an edit of it. */
  purpose: "message" | "edit";
  seal: QueuedSendSeal;
  /** The payload the server is sent, less `encrypted_content`. */
  wire: Record<string, unknown>;
}

/**
 * The payload of a `message.create` that is sealed when it is sent. `wire` must
 * be everything the server takes except `encrypted_content`.
 */
export function queuedSendPayload(
  wire: Record<string, unknown>,
  seal: QueuedSendSeal,
): Record<string, unknown> {
  if ("encrypted_content" in wire) {
    throw new Error("queuedSendPayload: a queued message carries no ciphertext until it is sealed");
  }
  if (seal.kind !== "group" || seal.recipient_user_id !== null) {
    throw new Error("queuedSendPayload: a queued seal is a group's, and names no recipient");
  }
  return { ...wire, [SEAL_KEY]: seal };
}

/**
 * The seal request a row still carries, or null for a row already sealed (or
 * enqueued sealed by an earlier build): that one is sent as it is.
 */
export function readQueuedSend(payload: Record<string, unknown>): QueuedSend | null {
  const { [SEAL_KEY]: raw, ...wire } = payload;
  if (raw === undefined) return null;
  const seal = raw as Partial<QueuedSendSeal> | null;
  if (
    !seal ||
    // MUTATION: "direct" accepted again — a row no reader seals is retried for ever.
    seal.kind !== "group" ||
    typeof seal.user_id !== "string" ||
    typeof seal.version_id !== "string" ||
    typeof seal.sent_at !== "string" ||
    typeof seal.self_sealed !== "string" ||
    seal.recipient_user_id !== null ||
    typeof wire.message_id !== "string" ||
    typeof wire.conversation_id !== "string" ||
    typeof wire.encryption_version !== "number" ||
    "encrypted_content" in wire
  ) {
    throw new SealUnreadableError("a queued message row carries an unreadable seal request");
  }
  // The same three facts are stored twice, in the request and in what the
  // server is sent. The seal binds the request's; the server stores the
  // payload's; a row where they differ would seal a body no reader can match
  // to its row — every recipient would refuse it for good.
  if (
    seal.version_id !== wire.version_id ||
    seal.sent_at !== wire.sent_at ||
    seal.user_id !== wire.sender_id
  ) {
    throw new SealUnreadableError(
      "a queued message row names a version, time or sender that its seal request does not",
    );
  }
  return { purpose: "message", seal: seal as QueuedSendSeal, wire };
}

/**
 * The payload of a `message.edit` sealed when it is sent. `wire`
 * must be everything message-edit takes except `encrypted_content`; the seal's
 * version is the edit's `edit_nonce` and the time it binds is its `edited_at`.
 */
export function queuedEditPayload(
  wire: Record<string, unknown>,
  seal: QueuedSendSeal,
): Record<string, unknown> {
  if ("encrypted_content" in wire) {
    throw new Error("queuedEditPayload: a queued edit carries no ciphertext until it is sealed");
  }
  if (seal.version_id !== wire.edit_nonce || seal.sent_at !== wire.edited_at) {
    throw new Error("queuedEditPayload: the seal binds the edit's own version and time");
  }
  return queuedSendPayload(wire, seal);
}

/**
 * The seal request a `message.edit` row still carries, or null for a row already
 * sealed (or enqueued sealed by an older build): that one is sent as
 * it is. The same checks as `readQueuedSend`, against the edit's own fields.
 */
export function readQueuedEdit(payload: Record<string, unknown>): QueuedSend | null {
  const { [SEAL_KEY]: raw, ...wire } = payload;
  if (raw === undefined) return null;
  const seal = raw as Partial<QueuedSendSeal> | null;
  if (
    !seal ||
    // MUTATION: "direct" accepted again — a row no reader seals is retried for ever.
    seal.kind !== "group" ||
    typeof seal.user_id !== "string" ||
    typeof seal.version_id !== "string" ||
    typeof seal.sent_at !== "string" ||
    typeof seal.self_sealed !== "string" ||
    seal.recipient_user_id !== null ||
    typeof wire.message_id !== "string" ||
    typeof wire.conversation_id !== "string" ||
    typeof wire.encryption_version !== "number" ||
    "encrypted_content" in wire ||
    OWN_COPY_KEY in wire
  ) {
    throw new SealUnreadableError("a queued edit row carries an unreadable seal request");
  }
  // The version and the time the seal binds are the ones the server stores: a
  // row where they differ would seal a body no reader can match to the version.
  if (seal.version_id !== wire.edit_nonce || seal.sent_at !== wire.edited_at) {
    throw new SealUnreadableError(
      "a queued edit row names a version or time that its seal request does not",
    );
  }
  return { purpose: "edit", seal: seal as QueuedSendSeal, wire };
}

/** What is sent of a queued row: its payload less what only this device keeps. */
export function wireOfQueued(payload: Record<string, unknown>): Record<string, unknown> {
  const { [OWN_COPY_KEY]: _own, ...wire } = payload;
  return wire;
}

/**
 * The copy sealed for this device of a sealed edit's version, or null for a row
 * that keeps none (sealed by an older build). Throws on one that is
 * not a string: a corrupt row is not "none".
 */
export function ownCopyOfSealedEdit(payload: Record<string, unknown>): string | null {
  const own = payload[OWN_COPY_KEY];
  if (own === undefined) return null;
  if (typeof own !== "string") throw new Error("a sealed edit keeps an unreadable own copy");
  return own;
}

/**
 * A message whose seal can NEVER succeed — its request is unreadable or
 * contradicts its own payload, or the version it was stored as is not the one
 * its crypto makes. Final: retrying runs the same check on the same
 * bytes, and parking the job for the next boot to revive would show a clock for
 * ever. `refusalOf` is the one place that says so.
 */
export class SealUnreadableError extends Error {
  constructor(why: string, cause?: unknown) {
    super(cause instanceof Error ? `${why}: ${cause.message}` : why);
    this.name = "SealUnreadableError";
  }
}

/**
 * ONE PLACE decides final versus transient for a send: the final
 * answer an error is, or null when it is not one (a transport failure, a
 * gateway fault, a state race, a Keychain not readable yet, anything
 * unrecognised). Those are retried, and an error this does not know stays
 * retried rather than becoming a red message. The flusher asks this and
 * nothing else.
 */
export function refusalOf(err: unknown): SendRefusalReason | null {
  if (err instanceof RecipientInactiveError) return SEND_REFUSED.recipientInactive;
  if (err instanceof NoSharedConversationError) return SEND_REFUSED.noSharedConversation;
  if (
    err instanceof DeviceRemovedError ||
    err instanceof DeviceDisplacedError ||
    err instanceof DeviceLapsedError ||
    err instanceof AccountVanishedError
  ) {
    return SEND_REFUSED.deviceStopped;
  }
  // Final only when every refusal is a finding about the keys; a device that
  // has not published yet or a credential at the edge of its window is a state
  // the next attempt may find changed.
  if (err instanceof NoDeviceSealedError) return err.isFinal ? SEND_REFUSED.noDeviceSealable : null;
  // A roster that was SERVED and refused. Not "published none yet", not "dated
  // ahead", not the base `DirectMessageCryptoError` (which stays retried).
  if (err instanceof PeerRosterUnverifiableError) return SEND_REFUSED.rosterUnverified;
  if (err instanceof GroupStateUnsendableError) {
    return err.isFinal ? SEND_REFUSED.groupStateUnverified : null;
  }
  // The copy was reached and does not open, or the request cannot be sealed.
  // The Keychain or identity not being readable YET is neither: it is not an
  // OwnCopyUnreadableError (the config load is outside its catch).
  if (err instanceof OwnCopyUnreadableError || err instanceof SealUnreadableError) {
    return SEND_REFUSED.sealUnreadable;
  }
  return null;
}

/**
 * A job the tap wrote that nothing has sealed or sent: waiting or parked (never
 * in flight), with its seal request still in it. What `deleteMessage` may take
 * back. A payload that is not JSON throws — a corrupt row is not "sealed".
 */
export function isUnsealedJob(job: OutboxRow): boolean {
  if (job.status !== "PENDING" && job.status !== "FAILED") return false;
  return (JSON.parse(job.payload) as Record<string, unknown>)[SEAL_KEY] !== undefined;
}

/**
 * Why the SERVER's final refusal of a `message.create` is a failed message: its
 * own named reason when it has one (a block), and its code otherwise.
 */
export function failureReasonOfRpc(err: RpcError): SendFailureReason {
  const named = err.details?.reason;
  if (named === BLOCKED_BY_YOU || named === BLOCKED_BY_THEM) return SEND_REFUSED.blocked;
  if (err.code === "DEVICE_REVOKED") return SEND_REFUSED.deviceStopped;
  return `rejected:${err.code}`;
}

/**
 * Why the server's final refusal of a `message.edit` is a refused edit: the message deleted before it landed, by name; the send's
 * reasons otherwise (a stopped device, a block, the code).
 */
export function editFailureReasonOfRpc(err: RpcError): string {
  if (err.details?.reason === MESSAGE_DELETED_REASON) return EDIT_REFUSED.messageDeleted;
  return failureReasonOfRpc(err);
}

/**
 * The `message.create` job a write ABOUT this message must wait for, or
 * undefined when there is nothing to wait for.
 *
 * The server knows an edit, a delete, a reaction, a pin or an attachment only
 * through its message and refuses them for good if the message has not landed.
 * A message is sealed when the outbox sends it, so its job can be backing off —
 * a roster fetch that failed — while a write behind it is due; linked as its
 * child, the write waits for it (or is failed with it, if it was refused).
 *
 * Linked only while the job is unsettled: a SYNCED row is pruned in time, and a
 * child must never outlive its parent's row (PARENT_MISSING). A job refused for
 * good is settled too: nothing behind it waits for it. Read BEFORE the
 * caller's transaction: this is a read on the write connection, and inside a
 * transaction it would wait behind it.
 *
 * A private group's message is a `grp.send`, and may be sent again to
 * members owed it (`readdress:<id>:…`) after its first send settled:
 * those are found too, so a delete never reaches an owed member before the
 * message it deletes. A row has one parent: of the unsettled sends,
 * the newest is the one waited for (a re-address is queued after the send it
 * repeats; an unplanned one of a deleted message is moot at its plan).
 */
export async function pendingCreateJobOf(
  outbox: Pick<OutboxRepository, "findByOpAndKey" | "findByOpAndKeyPrefix">,
  messageId: string,
): Promise<string | undefined> {
  // A message is first sent by exactly one op: a DM's `dm.send` (deposits), a private
  // group's `grp.send` or a public group's `message.create` — never two.
  const first =
    (await outbox.findByOpAndKey(DM_SEND_OP, messageId)) ??
    (await outbox.findByOpAndKey(GRP_SEND_OP, messageId)) ??
    (await outbox.findByOpAndKey(QUEUED_SEND_OP, messageId));
  // MUTATION: the re-addresses not read — a delete overtakes the copy an owed member is sent.
  const readdresses = await outbox.findByOpAndKeyPrefix(GRP_SEND_OP, readdressKeyPrefix(messageId));
  // Nor while it was refused for good: it will never land, and a write chained
  // under it would only be closed PARENT_FAILED — a DM's delete, whose deposits take the copies
  // this account's own devices may hold, and the release of its files with it.
  const unsettled = [...(first ? [first] : []), ...readdresses].filter(
    job => job.status !== "SYNCED" && !(job.status === "FAILED" && job.terminal === 1),
  );
  return unsettled.at(-1)?.outbox_id;
}

interface SealQueuedSendDeps {
  /** `getFresh`: the row was written moments ago, on the write connection. */
  db: Pick<LocalDb, "getFresh" | "runInTransaction">;
  /** `enqueue` is the group commit's own (a key's distribution, a hand-over). */
  outbox: Pick<OutboxRepository, "enqueue" | "updatePayload" | "discardTree">;
  messageRepo: Pick<MessageRepository, "removeUndelivered">;
  directCrypto: DirectMessageCrypto;
  groupCrypto: GroupMessageCrypto;
  /**
   * Not read since a queued seal is a group's alone: only a DM's
   * fan-out recorded the devices it addressed. Kept until the composition root
   * stops passing it (its owner's one-line change).
   */
  addressedDevices?: unknown;
  /** Test seam: this device's clock. */
  now?: () => Date;
}

/** A seal at the tap that would have waited (on the conversation's lane): left to the outbox. */
class TapSealLeftToOutboxError extends Error {
  constructor() {
    super("a seal is already running in this conversation: the outbox seals this row");
    this.name = "TapSealLeftToOutboxError";
  }
}

/** Why a queued send needs no seal at all. */
type MootReason = "message-gone" | "message-deleted";

/** The job's row was removed (a wipe) between the check and the seal's commit. */
class SealRowGone extends Error {
  constructor() {
    super("the outbox row of a message being sealed is gone");
    this.name = "SealRowGone";
  }
}

/**
 * Seal a queued message or edit and store the result in its row — see the file
 * header for why a retry of this is safe. Returns the payload to store (an
 * edit's carries its own copy, which `wireOfQueued` strips before it is sent),
 * or null when there is nothing to send: the message is gone from this device,
 * or was deleted before it was sent. A null has been SETTLED here, in one
 * transaction — the job and everything hanging off it removed, and a deleted
 * message whose create never left taken off the device (an edit of a deleted
 * message leaves the message to its delete) — so the flusher only has to stop.
 *
 * Throws the original error for anything else; whether that is a final answer
 * is `refusalOf`'s to say.
 */
export async function sealQueuedSend(
  input: { outboxId: string; queued: QueuedSend },
  deps: SealQueuedSendDeps,
): Promise<Record<string, unknown> | null> {
  // Sealed at its tap meanwhile, or being: that seal is the row's, and what it stored is sent.
  // MUTATION: not waited for — a pass seals the row the tap is sealing, and with the vault
  // closed meets the lock and holds a sealed row for the unlock.
  const atTap = tapSeals.get(input.outboxId);
  if (atTap) {
    await atTap;
    const row = await deps.db.getFresh<{ payload: string }>(
      `SELECT payload FROM outbox WHERE outbox_id = ?`,
      [input.outboxId],
    );
    // Settled by the tap's seal (the message gone or deleted): nothing to send.
    if (!row) return null;
    const payload = JSON.parse(row.payload) as Record<string, unknown>;
    const still =
      input.queued.purpose === "edit" ? readQueuedEdit(payload) : readQueuedSend(payload);
    if (still === null) return payload;
    // The tap's seal did not land (the history closed first, a fact to wait for): sealed here.
    return sealQueuedSendWith({ outboxId: input.outboxId, queued: still }, deps);
  }
  return sealQueuedSendWith(input, deps);
}

/**
 * The seals made at their taps, by outbox row, from before the tap's transaction commits until
 * the seal settles: a pass that reaches the row meanwhile waits for it (`sealQueuedSend`).
 */
const tapSeals = new Map<string, Promise<void>>();

/**
 * Held from inside the tap's transaction, as its row is written: the row is never sealed by a
 * pass while its tap seals it. Returns the settle: the seal the tap runs once it has committed,
 * or nothing (its transaction did not commit, or it does not seal).
 */
export function holdTapSeal(outboxId: string): (seal: Promise<unknown> | null) => void {
  let settle!: () => void;
  const held = new Promise<void>(resolve => (settle = resolve));
  tapSeals.set(outboxId, held);
  return seal => {
    const done = () => {
      if (tapSeals.get(outboxId) === held) tapSeals.delete(outboxId);
      settle();
    };
    if (seal) seal.then(done, done);
    else done();
  };
}

/**
 * The FIRST seal of a public group's message or edit with no attachments, run by its tap, before
 * the tap resolves: the same seal the outbox runs (`sealQueuedSend`), so a send started just
 * before a lock goes out with the vault closed, its row carrying the sealed, signed payload. Its
 * first step takes the account's signing secret from the history, before anything else of the
 * seal is awaited, and zeroes it when the seal ends: never kept beyond this call, never carried
 * past it. A seal that cannot be made now (the history closed already, a key on its way, the
 * network) leaves the row as it was: the outbox seals it, and waits for the unlock if it must.
 * Never throws.
 */
export async function sealQueuedSendAtTap(
  input: { outboxId: string; queued: QueuedSend },
  deps: SealQueuedSendDeps,
): Promise<void> {
  let signingSecretKey: Uint8Array | null = null;
  try {
    // MUTATION: left to the outbox pass — a send tapped just before the lock waits for the unlock.
    signingSecretKey = await deps.groupCrypto.openAccountSigningKey();
    await sealQueuedSendWith(input, deps, signingSecretKey);
  } catch (err) {
    logger.info("sealQueuedSend.at_tap_left_to_outbox", {
      messageId: input.queued.wire.message_id,
      purpose: input.queued.purpose,
      error: err instanceof Error ? err.name : String(err),
    });
  } finally {
    signingSecretKey?.fill(0);
  }
}

async function sealQueuedSendWith(
  input: { outboxId: string; queued: QueuedSend },
  deps: SealQueuedSendDeps,
  signingSecretKey?: Uint8Array,
): Promise<Record<string, unknown> | null> {
  const { wire } = input.queued;
  const messageId = wire.message_id as string;
  const conversationId = wire.conversation_id as string;

  const settleMoot = async (reason: MootReason): Promise<null> => {
    await deps.db.runInTransaction(async tx => {
      await deps.outbox.discardTree(input.outboxId, tx);
      if (reason === "message-deleted" && input.queued.purpose === "message") {
        await deps.messageRepo.removeUndelivered(messageId, tx);
      }
    });
    logger.info("sealQueuedSend.moot", { messageId, reason, purpose: input.queued.purpose });
    return null;
  };

  // A conversation erased from this device takes its messages with it; sealing
  // for a message that is not here would step sessions for nothing.
  const present = await deps.db.getFresh<{ deleted_at: string | null }>(
    `SELECT deleted_at FROM messages WHERE message_id = ?`,
    [messageId],
  );
  if (!present) return settleMoot("message-gone");
  // Deleted here before it was sent: `deleteMessage` takes the job back itself,
  // and this is the guard for a delete that reached the row while the job was
  // in flight. A message nobody will see is not sealed for anyone, and the
  // deleted row is not left behind for ever.
  if (present.deleted_at !== null) return settleMoot("message-deleted");

  try {
    return await sealOnce(
      input.outboxId,
      messageId,
      conversationId,
      input.queued,
      deps,
      signingSecretKey,
    );
  } catch (err) {
    // A wipe removed the job while the seal ran: the seal's transaction rolled
    // back whole (no session stepped), and there is nothing to send.
    if (err instanceof SealRowGone) return settleMoot("message-gone");
    throw err;
  }
}

async function sealOnce(
  outboxId: string,
  messageId: string,
  conversationId: string,
  queued: QueuedSend,
  deps: SealQueuedSendDeps,
  signingSecretKey?: Uint8Array,
): Promise<Record<string, unknown>> {
  // A seal at the tap (it holds the signing key it opened) answers from local state or not at all.
  const atTap = signingSecretKey !== undefined;
  const { seal, wire, purpose } = queued;
  const startedAt = Date.now();
  // The plaintext, from the copy sealed under this device's own key.
  //
  // Only a copy that was reached and does not open is final
  // (`OwnCopyUnreadableError`, which `refusalOf` maps). The Keychain or the
  // identity not being readable yet rejects with its own error and is retried.
  const body = await deps.directCrypto.openOwn(seal.self_sealed);
  const sentAtMs = Date.parse(seal.sent_at);
  const raiseAnchors: Array<() => Promise<void>> = [];
  const sealed: Array<Record<string, unknown>> = [];

  // At the tap, a seal already running in the conversation (the outbox's, which may be waiting
  // on the network) is not waited for: the row is left to the outbox. Checked and entered in one
  // turn, nothing awaited between.
  // MUTATION: the lane waited for — the tap waits on another seal's network read.
  if (atTap && conversationLaneBusy(conversationId)) throw new TapSealLeftToOutboxError();
  // One at a time per conversation, and again from the top when it
  // lost the race for the state it stepped (migration 0061): the attempt that
  // lost rolled back whole, row payload included, so nothing sealed under the
  // stale state was kept.
  await inConversationLane(conversationId, () =>
    retryOnConcurrentStateWrite(
      async () => {
        raiseAnchors.length = 0;
        sealed.length = 0;
        const now = deps.now?.() ?? new Date();
        const clock = { nowIso: now.toISOString(), nowMs: now.getTime() };

        // A group's: the only kind a queued seal has (see `QueuedSendSeal`).
        const groupSend: GroupEncryptResult = await deps.groupCrypto.encrypt({
          conversationId,
          messageId,
          versionId: seal.version_id,
          purpose,
          text: body.text,
          linkPreview: body.linkPreview,
          attachmentKeys: body.attachmentKeys,
          sentAtMs,
          ...clock,
          ...(signingSecretKey ? { signingSecretKey, localOnly: true } : {}),
        });
        const ciphertext = groupSend.payload;
        // The tap stamped the row from `sendVersionFor`; the crypto states it
        // again for the payload it made. They are the same fact, so a
        // difference is a bug, and a row naming a reader that cannot open
        // its own payload is the one mistake that cannot be repaired later.
        if (groupSend.encryptionVersion !== wire.encryption_version) {
          throw new SealUnreadableError(
            `message ${messageId} was stored as encryption version ${String(wire.encryption_version)}, ` +
              `its group sealed it as ${groupSend.encryptionVersion}`,
          );
        }

        // An edit's row keeps the copy sealed for this device of its version: what the row holds as the server's once it is
        // acknowledged, should a newer edit already be showing.
        const sealedWire =
          purpose === "edit"
            ? { ...wire, encrypted_content: ciphertext, [OWN_COPY_KEY]: seal.self_sealed }
            : { ...wire, encrypted_content: ciphertext };
        await deps.db.runInTransaction(async tx => {
          // The ratchets this seal advanced land HERE, with the payload that
          // carries their output. A session saved without its message would
          // re-spend a key; a message stored without its session would be
          // decryptable twice.
          // The row may have been removed since the check (a wipe): then this
          // transaction ends here, rolled back, with nothing stepped.
          if ((await deps.outbox.updatePayload(outboxId, sealedWire, tx)) === 0) {
            throw new SealRowGone();
          }
          // The sender chain this message stepped, the pairwise sessions a
          // fan-out advanced, and the key's distribution with the record of
          // who holds it — queued by the commit itself (see GroupEncryptResult).
          raiseAnchors.push(await groupSend.commit(tx, deps.outbox));
          if (groupSend.archiveKeyMinted) {
            // A key only this device holds, owed to EVERY current member and
            // queued behind the message it was minted for, in this same
            // transaction: the sender going offline
            // right after this send must not leave the group unable to open it.
            await queueMintedKeyHandOver(
              tx,
              groupSend.archiveKeyMinted,
              { conversationId, parentOutboxId: outboxId },
              deps.outbox,
            );
            // The key before it, sealed under this one and left on the server, so
            // whoever is handed this key reaches the history with nobody online.
            // A row of its own, not a child of the message: it reads the keys held
            // when it is sent, so a key taken back with a refused message files
            // nothing, and what it owes for other keys does not end with this one.
            // MUTATION: not queued — after a removal a newcomer opens nothing older
            //   than the newest key until another member's phone runs.
            await queueArchiveKeyLink(tx, conversationId, deps.outbox);
          }
        });
        sealed.push(sealedWire);
      },
      (err, attempt) =>
        logger.info("sealQueuedSend: state moved during the seal, starting over", {
          messageId,
          attempt,
          detail: err.message,
        }),
    ),
  );

  // After the commit, never before — raising the anchor first would leave
  // a rolled-back seal anchored, and the session would refuse to send forever.
  for (const raise of raiseAnchors) await raise();
  // Said once per message, whatever it took to get here: the line that tells a
  // device log "this message was fanned out, with these keys, now".
  logger.info("sealQueuedSend.sealed", {
    messageId,
    kind: seal.kind,
    purpose,
    total_ms: Date.now() - startedAt,
  });
  return sealed[0];
}
