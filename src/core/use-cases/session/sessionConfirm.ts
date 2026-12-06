/**
 * The responder confirms by itself.
 *
 * An initiator puts its handshake in front of every message to a device until
 * that device is seen to have answered — its first reply carries the key-confirmation
 * proof. A contact who reads and never replies would leave the initiator
 * carrying ~5 KB on every message for the life of the session. So a responder
 * that has opened a handshake owes the initiator one content-free ratchet
 * message with its proof (`session.confirm`), through the outbox, to that one
 * device's mailbox (`device-mail.send`, migration 0113).
 *
 * QUEUED WITH THE SESSION, SEALED WHEN SENT. The row is enqueued in the
 * transaction that stores the session the handshake made (RatchetSessionStore),
 * and sealed by the flusher at send time — once, its envelope stored in the row
 * in the transaction that steps the session, so a retry sends the same bytes
 * rather than a second message (the archive hand-over's pattern).
 *
 * AND ONLY IF STILL OWED. By the time it is sent, this device may already have
 * sent a message on the session — which carried the proof — or the initiator
 * may have been seen to read one, or the session may have been replaced: each
 * is a reason the confirm is moot, named, and the row goes without a send.
 */
import { LABEL_SESSION_CONFIRM, openLabelled, sealLabelled } from "@/data/crypto/v2/boundPlaintext";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { RpcError, type OutboxOpInput } from "@/infrastructure/sync/types";
import type { RatchetSessionStore } from "@/data/crypto/v2/ratchetSessionStore";
import { RatchetKeyInvalidError, type RatchetKeyPair } from "@/data/crypto/v2/ratchetRoot";
import type { X25519RatchetPair } from "@/data/crypto/v2/ratchetSessionS2";
import { encryptSession } from "@/data/crypto/v2/sessionOps";
import { inSessionSendLane } from "@/data/crypto/v2/sessionSendLane";
import { encodeConfirmEnvelope, encodeRatchetEnvelope } from "@/data/crypto/v2/directEnvelope";
import { sealConfirmation } from "@/data/crypto/v2/pqxdh";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { generateUUID } from "@/shared/uuid";
import { DM_CONTROL_OP, newEventId } from "@/infrastructure/delivery/doorKeeper";
import type { RelationOf } from "@/infrastructure/delivery/planeOf";

export const SESSION_CONFIRM_OP = "device-mail.send";
export const SESSION_CONFIRM_KIND = "session.confirm";

/** The reason `device-mail-send` names when presence does not travel to the recipient. */
const PRESENCE_NOT_SHARED = "presence_not_shared";
/** The key-access refusal (`oh.AckIfNoKeyAccess`): no conversation shared with the recipient. */
const NO_SHARED_CONVERSATION = "no_shared_conversation";

/** Which session a confirm is owed on. */
export interface SessionConfirmRequest {
  peerUserId: string;
  peerDeviceId: string;
  sessionId: string;
}

/** What `device-mail.send` takes (the flusher stamps `sender_device_id`). */
interface SessionConfirmWire {
  mail_id: string;
  recipient_user_id: string;
  recipient_device_id: string;
  kind: typeof SESSION_CONFIRM_KIND;
  /** Base64 of the CONFIRM envelope. */
  envelope: string;
}

/** Why a confirm is not sent — each a fact, logged by name. */
type SessionConfirmMoot =
  /**
   * A confirm says "this device is running", sent without the user doing
   * anything — so it goes only where presence already goes:
   * this account's own devices, or a peer this account shares an accepted,
   * active DM with and no block, and never while incognito.
   */
  | "presence-not-shared"
  /** The session is gone (evicted, its device removed). */
  | "session-gone"
  /** Another session is the one this device sends on now. */
  | "session-replaced"
  /** This device sent on it already; that message carried the proof. */
  | "already-sent"
  /** The initiator was seen to read one of ours: nothing is owed. */
  | "already-confirmed"
  /**
   * The session holds a peer ratchet key no turn can be made with, stored before
   * keys were judged on receipt: nothing can be sent on it.
   */
  | "ratchet-key-invalid";

export type PreparedSessionConfirm =
  { kind: "moot"; reason: SessionConfirmMoot } | { kind: "sealed"; wire: SessionConfirmWire };

interface ConfirmOutbox {
  enqueue(tx: Tx, op: OutboxOpInput): Promise<{ outbox_id: string }>;
}

/**
 * The plaintext a confirm carries: the confirm label, empty, naming `suite` — the
 * suite of the session it is sealed in. A `session.confirm` deposit's plan
 * form names `DM_EVENT_SUITE`, and its seal its session's (`withSenderExtensions`).
 */
export function sessionConfirmPlaintext(suite: number): Uint8Array {
  return sealLabelled(LABEL_SESSION_CONFIRM, "", suite);
}

/**
 * Whether an opened plaintext is a confirm and nothing else, under the
 * suite of the session that opened it.
 */
export function isSessionConfirmPlaintext(plaintext: Uint8Array, sessionSuite: number): boolean {
  try {
    return openLabelled(plaintext, LABEL_SESSION_CONFIRM, sessionSuite).length === 0;
  } catch {
    return false;
  }
}

/**
 * Queue the confirm owed on a session a handshake just made, in the
 * transaction that stores it. One row per session: the idempotency key is the
 * session, so the same handshake answered twice owes once.
 *
 * ONLY WHERE THE SERVER WILL TAKE IT. `device-mail-send` takes a
 * confirm only where presence travels, and answers `presence_not_shared` (final)
 * anywhere else; a row queued for such a peer was a call known to be refused.
 * The rule is decided here, with the same function the seal-time check uses
 * (`presenceSharedWith`), read in the session's own transaction. Nothing replaces
 * the confirm for that peer: the initiator keeps carrying its handshake until this
 * device's first real reply, which carries the proof (the behaviour before the
 * confirm existed). The seal-time check stays: the facts can change between the
 * enqueue and the seal.
 *
 * WHICH PLANE: `relationOf` decides, read through this transaction.
 * A contact or an own device gets a `dm.control session.confirm` deposit bound
 * to that one device; a group co-member who is not a contact the device mail as
 * before; an account this device holds no relation with (`none`) gets nothing —
 * device mail to it would name a pair the server does not hold. As with a peer
 * presence is not shared with, the initiator keeps carrying its handshake until
 * this device's first real reply.
 */
export async function enqueueSessionConfirm(
  tx: Tx,
  outbox: ConfirmOutbox,
  request: SessionConfirmRequest,
  selfUserId: string,
  relationOf: RelationOf,
): Promise<void> {
  if (!(await presenceSharedWith(tx, selfUserId, request.peerUserId))) {
    logger.info("session_confirm.not_queued", {
      peerDeviceId: request.peerDeviceId,
      reason: "presence-not-shared",
    });
    return;
  }
  const idempotencyKey = `session.confirm:${request.peerUserId}:${request.peerDeviceId}:${request.sessionId}`;
  // A contact or an own device: a deposit through their door, to
  // that one device. The scheduler seals it just in time on the session it
  // sends on, so the proof rides the deposit; the body is the content-free
  // confirm label and nothing else ("as today").
  const relation = await relationOf(request.peerUserId, tx);
  // MUTATION: `none` falling through to the device mail — a session with an
  // account this device holds no relation with names the pair to the server.
  if (relation === "none") {
    logger.info("session_confirm.not_queued", {
      peerDeviceId: request.peerDeviceId,
      reason: "no_relation",
    });
    return;
  }
  if (relation === "delivery") {
    const eventId = newEventId();
    await outbox.enqueue(tx, {
      op: DM_CONTROL_OP,
      idempotency_key: idempotencyKey,
      payload: {
        type: SESSION_CONFIRM_KIND,
        peer_user_id: request.peerUserId,
        to_device_id: request.peerDeviceId,
        event_id: eventId,
        own_copy: false,
        body: {},
      },
    });
    return;
  }
  await outbox.enqueue(tx, {
    op: SESSION_CONFIRM_OP,
    idempotency_key: idempotencyKey,
    payload: {
      mail_id: generateUUID(),
      recipient_user_id: request.peerUserId,
      recipient_device_id: request.peerDeviceId,
      kind: SESSION_CONFIRM_KIND,
      session_id: request.sessionId,
    },
  });
}

/** A confirm row's payload: what it is owed on, and its envelope once sealed. */
export function readSessionConfirm(payload: Record<string, unknown>): {
  mailId: string;
  request: SessionConfirmRequest;
  sealed: SessionConfirmWire | null;
} {
  const mailId = payload.mail_id;
  const peerUserId = payload.recipient_user_id;
  const peerDeviceId = payload.recipient_device_id;
  const sessionId = payload.session_id;
  if (
    typeof mailId !== "string" ||
    typeof peerUserId !== "string" ||
    typeof peerDeviceId !== "string" ||
    typeof sessionId !== "string" ||
    payload.kind !== SESSION_CONFIRM_KIND
  ) {
    throw new Error("session confirm row names no mail, device or session");
  }
  const request = { peerUserId, peerDeviceId, sessionId };
  if (payload.envelope === undefined) return { mailId, request, sealed: null };
  if (typeof payload.envelope !== "string" || payload.envelope === "") {
    throw new Error("session confirm row carries an unreadable envelope");
  }
  return {
    mailId,
    request,
    sealed: {
      mail_id: mailId,
      recipient_user_id: peerUserId,
      recipient_device_id: peerDeviceId,
      kind: SESSION_CONFIRM_KIND,
      envelope: payload.envelope,
    },
  };
}

export interface PrepareSessionConfirmDeps {
  sessions: Pick<RatchetSessionStore, "loadVersioned" | "sealInto">;
  /** This account: whose send lanes the step runs in (`inSessionSendLanes`). */
  selfUserId: string;
  /** See `presenceSharedWith` — asked before anything is sealed. */
  presenceShared: (peerUserId: string) => Promise<boolean>;
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  /** Fresh ratchet keys, behind the RNG health check: suite 1's pair. */
  freshRatchetKeys: () => RatchetKeyPair;
  /** Suite 2's ratchet pair, X25519 alone. */
  freshRatchetKeysS2: () => X25519RatchetPair;
  /**
   * This device's clock: what every session write records its time on (the
   * row's `updated_at`, a skipped key's age), read back on the same clock by
   * the retention sweep and the unreadable-row hold. Never the server's — that
   * judges the protocol (lapse, the 30-day bound), not this device's books.
   */
  deviceNowMs: () => number;
}

/**
 * Seal the confirm a row owes — or say why it is moot.
 *
 * The session is stepped and the envelope stored in the row in ONE
 * transaction (`store`), so the message exists exactly when the state that
 * produced it does. The anchor is raised after that commits.
 */
export async function prepareSessionConfirm(
  input: { mailId: string; request: SessionConfirmRequest },
  store: (tx: Tx, sealed: Record<string, unknown>) => Promise<void>,
  deps: PrepareSessionConfirmDeps,
): Promise<PreparedSessionConfirm> {
  const { peerUserId, peerDeviceId } = input.request;
  // MUTATION: no rule — a per-device online oracle for anyone who shares a
  // conversation (the server refuses it too: device-mail-send).
  if (!(await deps.presenceShared(peerUserId))) {
    return { kind: "moot", reason: "presence-not-shared" };
  }
  // The load, the step, its commit and its anchor raise in the device's send lane: a
  // deposit seal to the same device committing between this commit and its raise would leave
  // the session two sends ahead of its anchor.
  // MUTATION: no lane — a confirm and a deposit seal commit a gap of two.
  return inSessionSendLane(deps.selfUserId, peerUserId, peerDeviceId, () =>
    sealSessionConfirmInLane(input, store, deps),
  );
}

async function sealSessionConfirmInLane(
  input: { mailId: string; request: SessionConfirmRequest },
  store: (tx: Tx, sealed: Record<string, unknown>) => Promise<void>,
  deps: PrepareSessionConfirmDeps,
): Promise<PreparedSessionConfirm> {
  const { peerUserId, peerDeviceId, sessionId } = input.request;
  // Fresh, and only the ACTIVE session: a confirm is a send, and a send goes
  // out on the session this device sends on (a retained session is
  // receive-only).
  const loaded = await deps.sessions.loadVersioned(peerUserId, peerDeviceId, "fresh");
  // An unreadable row is a dead session: nothing to confirm on.
  if (!loaded?.state) return { kind: "moot", reason: "session-gone" };
  const state = loaded.state;
  if (state.sessionId !== sessionId) return { kind: "moot", reason: "session-replaced" };
  if (!state.sendConfirmation || !state.confirmationSeal) {
    return { kind: "moot", reason: "already-confirmed" };
  }
  if (state.totalSent > 0) return { kind: "moot", reason: "already-sent" };

  const nowMs = deps.deviceNowMs();
  // Content-free, and labelled as such: the mail reader takes a confirm and
  // nothing else.
  // By the session's own ratchet (`sessionOps`): on a suite-2 session the confirm
  // takes its block like any sealed message.
  let sent;
  try {
    sent = encryptSession(
      state,
      // Naming the suite of the session it is sealed in.
      sessionConfirmPlaintext(state.suite),
      { suite1: deps.freshRatchetKeys, suite2: deps.freshRatchetKeysS2 },
      nowMs,
    );
  } catch (err) {
    // One session's stored key, of either suite (`encryptSession` names both):
    // this confirm is moot, named; anything else is this device's fault and goes up.
    if (err instanceof RatchetKeyInvalidError) {
      return { kind: "moot", reason: "ratchet-key-invalid" };
    }
    throw err;
  }
  const envelope = toBase64(
    encodeConfirmEnvelope(
      sealConfirmation(state.sendConfirmation, state.confirmationSeal),
      encodeRatchetEnvelope(sent.message),
    ),
  );
  const wire: SessionConfirmWire = {
    mail_id: input.mailId,
    recipient_user_id: peerUserId,
    recipient_device_id: peerDeviceId,
    kind: SESSION_CONFIRM_KIND,
    envelope,
  };
  const pending = await deps.db.runInTransaction(async tx => {
    const anchor = await deps.sessions.sealInto(tx, {
      peerUserId,
      peerDeviceId,
      state: sent.state,
      nowIso: new Date(nowMs).toISOString(),
      write: { kind: "send", expected: { version: loaded.version } },
    });
    await store(tx, { ...wire, session_id: sessionId });
    return anchor;
  });
  await pending.raise();
  return { kind: "sealed", wire };
}

/**
 * The local copy of where presence travels (the server's
 * `oh.PresenceAccess`, plus incognito): an accepted, active DM with both rows
 * current, no block either way, and this account not incognito. This
 * account's own devices always.
 *
 * Incognito with a per-conversation exemption (`ghost_trail_exempt`) is still
 * incognito here: a confirm is not presence the user chose to show — the
 * stricter answer, which costs the peer only the handshake it carries until
 * this device's first reply.
 */
const PRESENCE_SHARED_SQL = `SELECT 1 AS c
  FROM conversation_participants me
  JOIN conversation_participants them
    ON them.conversation_id = me.conversation_id AND them.user_id = ?
  JOIN conversations c ON c.conversation_id = me.conversation_id
 WHERE me.user_id = ?
   AND c.conversation_type = 'DIRECT'
   AND (c.status IS NULL OR c.status = 'ACTIVE')
   AND me.left_at IS NULL AND them.left_at IS NULL
   AND (me.acceptance_status IS NULL OR me.acceptance_status = 'ACCEPTED')
   AND (them.acceptance_status IS NULL OR them.acceptance_status = 'ACCEPTED')
   AND NOT EXISTS (SELECT 1 FROM user_blocks b
        WHERE (b.blocker_user_id = me.user_id AND b.blocked_user_id = them.user_id)
           OR (b.blocker_user_id = them.user_id AND b.blocked_user_id = me.user_id))
   AND NOT EXISTS (SELECT 1 FROM users u
        WHERE u.user_id = me.user_id AND u.ghost_trail_enabled = 1)
 LIMIT 1`;

export async function presenceSharedWith(
  db: { get: <T>(sql: string, args?: readonly string[]) => Promise<T | null> },
  selfUserId: string,
  peerUserId: string,
): Promise<boolean> {
  if (peerUserId === selfUserId) return true;
  return (await db.get<{ c: number }>(PRESENCE_SHARED_SQL, [peerUserId, selfUserId])) !== null;
}

/**
 * Did the server answer a session-confirm row with its presence rule
 * (`device-mail-send`: AUTH_FORBIDDEN `presence_not_shared`) or with the
 * key-access refusal (`no_shared_conversation`)? Both state the fact the local
 * check (`presenceSharedWith`) states — no accepted, active DM — so the row is
 * moot, not refused and not a wait: a confirm is not worth waiting for.
 * Only a confirm: a profile mail with the second answer WAITS for the shared
 * conversation (`waitOf`), and any other refusal stays a refusal.
 */
export function isMootRefusedConfirm(row: { op: string; payload: string }, err: unknown): boolean {
  return (
    row.op === SESSION_CONFIRM_OP &&
    (JSON.parse(row.payload) as { kind?: unknown }).kind === SESSION_CONFIRM_KIND &&
    err instanceof RpcError &&
    err.code === "AUTH_FORBIDDEN" &&
    (err.details?.reason === PRESENCE_NOT_SHARED || err.details?.reason === NO_SHARED_CONVERSATION)
  );
}
