/**
 * Local store for ratchet sessions (migration 0045).
 *
 * `sealed_state` is opaque here, exactly as `sealed_secret` is in
 * `DevicePrekeySecretRepository`: this class moves rows, it never opens them.
 * Sealing and opening live where the wrap key is, so there is one place in the
 * codebase that can turn a row into key material.
 *
 * SESSIONS PER PEER DEVICE, NOT PER PEER: a contact with three phones is three
 * ratchets, because there is no account-level key to ratchet with.
 *
 * AND A SET OF THEM PER DEVICE, ONE ACTIVE (migration 0071). The active
 * session is the one this device SENDS on; the others are retained to READ,
 * because envelopes sealed under a session keep arriving after a handshake or
 * a message on another session has moved this device on. One session per
 * device, overwritten by every handshake, is what crossed two devices that
 * started sessions with each other at once: each kept only the other's, and
 * each sealed under the one the other had thrown away. The partial unique
 * index of 0071 holds "at most one active"; `KEEP_RETAINED` bounds the rest.
 *
 * THE HIGH-WATER MARK IS WRITTEN, NEVER LOWERED
 *
 * `send_highwater` is stored alongside the blob for ordinary reads, but the
 * update is `MAX(existing, incoming)`. A restored backup writing its own lower
 * mark back over the database would erase the only evidence that it was
 * restored, and the guard would then agree with the state it is supposed to
 * catch. Each row holds one session for good now, so the mark always describes
 * that session — the reset-on-session-change rule 0045 needed went with the
 * overwrite that made it necessary. The Keychain remains the authority; this
 * column is its copy.
 */

import type { ReadVia, Tx } from "@/infrastructure/db";
import { ConcurrentStateWrite, type SessionExpectation } from "./ConcurrentStateWrite";
import { eraseSuiteFloorsExcept } from "./SuiteFloorRepository";
import { DEPOSITS_WAITING } from "@/config/deliveryTiming";

export interface RatchetSessionRow {
  peer_user_id: string;
  peer_device_id: string;
  sealed_state: string;
  send_highwater: number;
  updated_at: string;
  /** Which session this row holds — the row's identity since migration 0071. */
  session_id: string;
  /**
   * The handshake the session came from, `SHA-256(header bytes)` (migration
   * 0112) — what a message carrying that handshake is routed by.
   * Null for a session stored before it.
   */
  handshake_id: string | null;
  /** Moves on every write (migration 0061) — what a save is checked against. */
  row_version: number;
  /** 1 = the session this device sends on with that peer device (0071). */
  active: number;
  /**
   * The state's RECEIVING header keys, sealed apart from it (migration 0335):
   * opaque here like `sealed_state`, rewritten with it by every save. What a drop of the
   * session for its device's removal keeps (`revoked_session_marks`): enough to recognise
   * that session's envelopes, never to open one. Null only for a row no save has written
   * since 0335.
   */
  sealed_header_keys: string | null;
}

/** A session dropped with its device, as the matcher reads it (migration 0335). */
export interface RevokedSessionMark {
  peer_device_id: string;
  session_id: string;
  sealed_header_keys: string;
}

/**
 * How long a dropped session's mark is kept: the server's deposit retention.
 * Nothing the device sealed before its removal can be delivered later than that.
 */
export const REVOKED_SESSION_MARK_LIFE_MS = DEPOSITS_WAITING.expireAfterMs;

/** One session held with a peer's device, without its state. */
interface RatchetSessionRef {
  peer_device_id: string;
  session_id: string;
  active: number;
}

/**
 * How many sessions a device keeps with one peer device beside the active one.
 *
 * Enough for the crossings that happen — two sessions started at once, a
 * re-handshake while the old session still has envelopes in flight, and a
 * reset on top of either — and small enough that a receive trying each of them
 * stays cheap. The oldest goes first.
 */
export const KEEP_RETAINED = 4;

interface DbHandle {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
  /** The write-handle reads — see `ReadVia` and LocalDb.getFresh. */
  getFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAllFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

const COLUMNS = `peer_user_id, peer_device_id, sealed_state, send_highwater, updated_at,
                 session_id, handshake_id, row_version, active, sealed_header_keys`;

/**
 * A row written to a session: the fields a save carries. Its header keys are never left
 * out: a session saved without them could not be recognised once its device is dropped.
 */
export type RatchetSessionWrite = Omit<
  RatchetSessionRow,
  "row_version" | "active" | "sealed_header_keys"
> & { sealed_header_keys: string };

/** `dropped_at` and the marks' age bound, in SQLite's clock as `markEvicted` writes it. */
const NOW_SQL = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;
const MARK_EXPIRED_SQL = `dropped_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?)`;
const MARK_LIFE_ARG = `-${Math.floor(REVOKED_SESSION_MARK_LIFE_MS / 1000)} seconds`;

/** What a receive's save must find: the session it opened, as it read it — or none yet. */
type ReceivedRowExpectation = { sessionId: string; version: number } | "new";

export class RatchetSessionRepository {
  constructor(private readonly db: DbHandle) {}

  /**
   * The ACTIVE session with one of a peer's devices — the one a send uses —
   * or null if there is none yet.
   *
   * `via` is REQUIRED, unlike most reads here. A ratchet state is the one row
   * whose stale copy is never merely old: decrypting against it and saving the
   * result writes the conversation backwards, and a session created by the
   * previous message in the same sync batch is invisible to the read
   * connection altogether. Every caller is inside a transaction or has just
   * committed one, so the caller says which (`ReadVia`).
   */
  async find(
    peerUserId: string,
    peerDeviceId: string,
    via: ReadVia,
  ): Promise<RatchetSessionRow | null> {
    const sql = `SELECT ${COLUMNS} FROM ratchet_sessions
        WHERE peer_user_id = ? AND peer_device_id = ? AND active = 1`;
    return this.one(sql, [peerUserId, peerDeviceId], via);
  }

  /**
   * Is this account on the vanish tombstone (`purged_users`)? The one
   * look every session writer and every open asks before it derives anything
   * from, or stores anything for, an account that is gone. Same
   * `via` rule as every read here.
   */
  async peerPurged(peerUserId: string, via: ReadVia): Promise<boolean> {
    const sql = `SELECT 1 AS purged FROM purged_users WHERE user_id = ? LIMIT 1`;
    const row =
      via === "fresh"
        ? await this.db.getFresh<{ purged: number }>(sql, [peerUserId])
        : await via.get<{ purged: number }>(sql, [peerUserId]);
    return row !== null;
  }

  /**
   * The generation of the Keychain anchors this database was written under
   * (migration 0308), or null when it has adopted none yet. Same
   * `via` rule as every read here.
   */
  async sendHighwaterGeneration(rootId: string, via: ReadVia): Promise<string | null> {
    const sql = `SELECT generation FROM send_highwater_generation WHERE root_id = ?`;
    const row =
      via === "fresh"
        ? await this.db.getFresh<{ generation: string }>(sql, [rootId])
        : await via.get<{ generation: string }>(sql, [rootId]);
    return row ? row.generation : null;
  }

  /**
   * Adopt the anchors' generation: written once, never replaced. A database
   * that already names one keeps it — a different one is the refusal
   * `verifySendHighwaterGeneration` makes, never something to overwrite.
   * `via` "fresh" only from outside a transaction (the lane rule).
   */
  async adoptSendHighwaterGeneration(
    rootId: string,
    generation: string,
    via: ReadVia,
  ): Promise<void> {
    const sql = `INSERT INTO send_highwater_generation (root_id, generation) VALUES (?, ?)
                 ON CONFLICT(root_id) DO NOTHING`;
    if (via === "fresh") await this.db.execute(sql, [rootId, generation]);
    else await via.execute(sql, [rootId, generation]);
  }

  /** One session by its id — a receive, which may be reading a retained one. */
  async findSession(
    peerUserId: string,
    peerDeviceId: string,
    sessionId: string,
    via: ReadVia,
  ): Promise<RatchetSessionRow | null> {
    const sql = `SELECT ${COLUMNS} FROM ratchet_sessions
        WHERE peer_user_id = ? AND peer_device_id = ? AND session_id = ?`;
    return this.one(sql, [peerUserId, peerDeviceId, sessionId], via);
  }

  /**
   * Every session held with a peer, active ones first, then the most recently
   * written — the order a receive tries them in. Same `via` rule.
   */
  async listForPeer(peerUserId: string, via: ReadVia): Promise<RatchetSessionRef[]> {
    const sql = `SELECT peer_device_id, session_id, active FROM ratchet_sessions
        WHERE peer_user_id = ?
        ORDER BY active DESC, updated_at DESC, peer_device_id, session_id`;
    return via === "fresh"
      ? this.db.getAllFresh<RatchetSessionRef>(sql, [peerUserId])
      : via.getAll<RatchetSessionRef>(sql, [peerUserId]);
  }

  /**
   * Every session this device holds, active or retained, with its sealed state: where the
   * sweep of expired skipped keys looks (`sweepSkippedKeys`), in ONE statement on the read
   * connection. The sweep only decides from it whether a session holds a key past its age
   * bound; a session that does is read again fresh and saved against the version of THAT
   * read, so a listing that lags a write that just landed can delay a sweep to the next pass
   * but never put an older state back.
   */
  async listAllForSweep(): Promise<
    Array<
      Pick<RatchetSessionRow, "peer_user_id" | "peer_device_id" | "session_id" | "sealed_state">
    >
  > {
    return this.db.getAll(
      `SELECT peer_user_id, peer_device_id, session_id, sealed_state FROM ratchet_sessions
        ORDER BY peer_user_id, peer_device_id, session_id`,
    );
  }

  /**
   * `userId:deviceId` → the id of the ACTIVE session we hold with that device,
   * for a set of accounts. What decides whether a device still holds our sender
   * key (`SenderKeyRecipientRepository`): a key sealed into a session other
   * than the one we now send on is re-handed, which errs toward a copy too many.
   */
  async sessionIdsFor(userIds: readonly string[], via: ReadVia): Promise<Map<string, string>> {
    if (userIds.length === 0) return new Map();
    const sql = `SELECT peer_user_id, peer_device_id, session_id FROM ratchet_sessions
                  WHERE active = 1 AND peer_user_id IN (${userIds.map(() => "?").join(", ")})`;
    const rows =
      via === "fresh"
        ? await this.db.getAllFresh<RatchetSessionRow>(sql, [...userIds])
        : await via.getAll<RatchetSessionRow>(sql, [...userIds]);
    return new Map(rows.map(r => [`${r.peer_user_id}:${r.peer_device_id}`, r.session_id]));
  }

  /**
   * Has this device already answered the handshake that derives `sessionId`
   * over signed prekey `spkId`? (Migration 0064.) Same `via` rule: a handshake
   * answered earlier in this very transaction must count.
   */
  async handshakeAnswered(spkId: string, sessionId: string, via: ReadVia): Promise<boolean> {
    const sql = `SELECT 1 AS hit FROM answered_handshakes WHERE spk_id = ? AND session_id = ?`;
    const args = [spkId, sessionId];
    const row =
      via === "fresh"
        ? await this.db.getFresh<{ hit: number }>(sql, args)
        : await via.get<{ hit: number }>(sql, args);
    return row !== null && row !== undefined;
  }

  /** Record a handshake as answered, in the transaction that saves its session. */
  async recordHandshake(
    answered: {
      spkId: string;
      sessionId: string;
      handshakeId: string | null;
      peerUserId: string;
      peerDeviceId: string;
      answeredAt: string;
    },
    tx: Tx,
  ): Promise<void> {
    // Nothing is recorded for an account on the vanish tombstone: the purge deleted what was, and an envelope from it is refused
    // before it is opened, so there is nothing left to be replayed.
    await tx.execute(
      `INSERT INTO answered_handshakes
         (spk_id, session_id, handshake_id, peer_user_id, peer_device_id, answered_at)
       SELECT ?, ?, ?, ?, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM purged_users WHERE user_id = ?)`,
      [
        answered.spkId,
        answered.sessionId,
        answered.handshakeId,
        answered.peerUserId,
        answered.peerDeviceId,
        answered.answeredAt,
        answered.peerUserId,
      ],
    );
  }

  /** The session a handshake produced, active or retained. Same `via` rule. */
  async sessionIdForHandshake(
    peerUserId: string,
    peerDeviceId: string,
    handshakeId: string,
    via: ReadVia,
  ): Promise<string | null> {
    const sql = `SELECT session_id FROM ratchet_sessions
        WHERE peer_user_id = ? AND peer_device_id = ? AND handshake_id = ?`;
    const args = [peerUserId, peerDeviceId, handshakeId];
    const row =
      via === "fresh"
        ? await this.db.getFresh<{ session_id: string }>(sql, args)
        : await via.get<{ session_id: string }>(sql, args);
    return row?.session_id ?? null;
  }

  /**
   * A handshake this device answered, by its id, and whether the session it
   * produced was evicted since (migration 0112: the database records the
   * eviction when the session row goes). Null: never answered.
   */
  async answeredHandshakeById(
    handshakeId: string,
    via: ReadVia,
  ): Promise<{ evicted: boolean } | null> {
    const sql = `SELECT evicted_at FROM answered_handshakes WHERE handshake_id = ?`;
    const row =
      via === "fresh"
        ? await this.db.getFresh<{ evicted_at: string | null }>(sql, [handshakeId])
        : await via.get<{ evicted_at: string | null }>(sql, [handshakeId]);
    return row ? { evicted: row.evicted_at !== null } : null;
  }

  /**
   * Forget every session with this account's devices EXCEPT the ones named —
   * the devices its newly verified roster still lists.
   *
   * A device dropped from a roster was removed or revoked by its account, and
   * a session with it — active or retained — is a channel to a device the
   * account disowned: it must neither receive another message nor be able to
   * write one we would accept. Runs in the transaction that accepts the roster,
   * so the two cannot disagree.
   */
  async deleteForPeerExcept(
    peerUserId: string,
    keepDeviceIds: readonly string[],
    tx: Tx,
  ): Promise<number> {
    // An empty list is valid SQLite (`NOT IN ()` is true), and it means what it
    // says: a roster that lists none of this account's devices keeps none.
    const where = `peer_user_id = ?
          AND peer_device_id NOT IN (${keepDeviceIds.map(() => "?").join(", ")})`;
    const args = [peerUserId, ...keepDeviceIds];
    // THE MARK GOES IN FIRST, IN THIS TRANSACTION: each dropped session's
    // header keys, never its state. A ratchet envelope names no device, so a message
    // the removed device sealed before its removal, read after this drop, matched
    // nothing and waited `awaiting-session` until it expired; the mark recognises it
    // and the open refuses it `sender-device-revoked` (`revokedSessionDevice`).
    // A row no save wrote since 0335 has no keys to keep and leaves no mark.
    // MUTATION: no mark — that message waits as "awaiting-session" again.
    await tx.execute(`DELETE FROM revoked_session_marks WHERE ${MARK_EXPIRED_SQL}`, [
      MARK_LIFE_ARG,
    ]);
    await tx.execute(
      `INSERT OR REPLACE INTO revoked_session_marks
         (peer_user_id, peer_device_id, session_id, sealed_header_keys, dropped_at)
       SELECT peer_user_id, peer_device_id, session_id, sealed_header_keys, ${NOW_SQL}
         FROM ratchet_sessions
        WHERE ${where} AND sealed_header_keys IS NOT NULL`,
      args,
    );
    const result = await tx.execute(`DELETE FROM ratchet_sessions WHERE ${where}`, args);
    // The pair's floor and marks go with the device: outside the
    // session blob so no session takes them along, and so erased here, beside
    // every session with it, by every caller that drops a device.
    // MUTATION: not erased — a device id reused after a removal inherits a floor.
    await eraseSuiteFloorsExcept(peerUserId, keepDeviceIds, tx);
    return result.rowsAffected;
  }

  /**
   * The marks of this account's sessions dropped with their devices and
   * still within their life at `nowMs` — what an envelope no held session recognises
   * is tried against. Same `via` rule as every read here: a drop committed earlier in
   * the caller's transaction must count.
   */
  async revokedMarksForPeer(
    peerUserId: string,
    nowMs: number,
    via: ReadVia,
  ): Promise<RevokedSessionMark[]> {
    const sql = `SELECT peer_device_id, session_id, sealed_header_keys FROM revoked_session_marks
        WHERE peer_user_id = ? AND dropped_at >= ?
        ORDER BY dropped_at DESC, peer_device_id, session_id`;
    const args = [peerUserId, new Date(nowMs - REVOKED_SESSION_MARK_LIFE_MS).toISOString()];
    return via === "fresh"
      ? this.db.getAllFresh<RevokedSessionMark>(sql, args)
      : via.getAll<RevokedSessionMark>(sql, args);
  }

  /**
   * Write the ACTIVE session back after a send stepped it.
   *
   * Runs inside the caller's transaction on purpose: the state and whatever
   * the message did to the rest of the database (the row, the receipt, the
   * conversation's timestamp) have to land together. A session saved without
   * its message would re-read a key it already spent; a message saved without
   * its session would be decryptable twice.
   *
   * `expected` is what the send loaded: that version of the active row, or no
   * active row at all. Anything else — a receive stepped it, made another
   * session active, or a concurrent send got there first — and the send starts
   * over (`ConcurrentStateWrite`), because saving over it would reuse a key.
   */
  async saveSend(row: RatchetSessionWrite, expected: SessionExpectation, tx: Tx): Promise<void> {
    let affected: number;
    if (expected === "absent") {
      affected = await this.insertActiveIfNone(row, tx);
    } else if ("replaces" in expected) {
      // A fresh handshake taking over from the active session the send loaded: that one is kept to read with — what the peer already
      // sealed under it may still arrive — and the new one becomes active.
      // Only if the active row is still the one loaded, at that version.
      const demoted = await tx.execute(
        `UPDATE ratchet_sessions SET active = 0, row_version = row_version + 1
          WHERE peer_user_id = ? AND peer_device_id = ? AND active = 1 AND row_version = ?`,
        [row.peer_user_id, row.peer_device_id, expected.replaces],
      );
      affected = demoted.rowsAffected === 0 ? 0 : await this.insertActiveIfNone(row, tx);
      if (affected > 0) await this.pruneRetained(row.peer_user_id, row.peer_device_id, tx);
    } else {
      affected = await this.updateActiveAt(row, expected.version, tx);
    }
    if (affected === 0) {
      throw new ConcurrentStateWrite(`session with ${row.peer_user_id}/${row.peer_device_id}`);
    }
  }

  /**
   * Write a session back after a receive stepped it — or store the session a
   * handshake just created ("new"). Does NOT make it active: that is
   * `activate`, called once the caller knows which session the peer wrote on
   * last (a batch of opens decides it at the end).
   *
   * A new session is stored retained until then, never over anything: two
   * copies of one handshake landing together find the row already there and
   * one of them starts over.
   */
  async saveReceived(
    row: RatchetSessionWrite,
    expected: ReceivedRowExpectation,
    tx: Tx,
  ): Promise<void> {
    const affected =
      expected === "new"
        ? (
            await tx.execute(
              `INSERT OR IGNORE INTO ratchet_sessions
                 (peer_user_id, peer_device_id, session_id, handshake_id, sealed_state,
                  send_highwater, updated_at, active, sealed_header_keys)
               VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
              [
                row.peer_user_id,
                row.peer_device_id,
                row.session_id,
                row.handshake_id,
                row.sealed_state,
                row.send_highwater,
                row.updated_at,
                row.sealed_header_keys,
              ],
            )
          ).rowsAffected
        : (
            await tx.execute(
              `UPDATE ratchet_sessions SET
                 sealed_state   = ?,
                 sealed_header_keys = ?,
                 send_highwater = MAX(send_highwater, ?),
                 updated_at     = ?,
                 row_version    = row_version + 1
               WHERE peer_user_id = ? AND peer_device_id = ? AND session_id = ?
                 AND row_version = ?`,
              [
                row.sealed_state,
                row.sealed_header_keys,
                row.send_highwater,
                row.updated_at,
                row.peer_user_id,
                row.peer_device_id,
                expected.sessionId,
                expected.version,
              ],
            )
          ).rowsAffected;
    if (affected === 0) {
      throw new ConcurrentStateWrite(
        `session ${row.session_id} with ${row.peer_user_id}/${row.peer_device_id}`,
      );
    }
  }

  /**
   * Make one session the one this device sends on with that peer device — the
   * session the peer last wrote on — and keep the one it
   * replaces to read with. No-op when it already is.
   *
   * Both rows' versions move, so a send that loaded the previous active session
   * finds it changed and starts over on this one instead of saving over a
   * session that is no longer the one it sends on.
   */
  async activate(
    peerUserId: string,
    peerDeviceId: string,
    sessionId: string,
    tx: Tx,
  ): Promise<void> {
    const current = await tx.get<{ session_id: string }>(
      `SELECT session_id FROM ratchet_sessions
        WHERE peer_user_id = ? AND peer_device_id = ? AND active = 1`,
      [peerUserId, peerDeviceId],
    );
    if (current?.session_id === sessionId) return;
    await this.demoteActive(peerUserId, peerDeviceId, tx);
    const promoted = await tx.execute(
      `UPDATE ratchet_sessions SET active = 1, row_version = row_version + 1
        WHERE peer_user_id = ? AND peer_device_id = ? AND session_id = ?`,
      [peerUserId, peerDeviceId, sessionId],
    );
    if (promoted.rowsAffected === 0) {
      // Activating a session that is not stored is a caller bug, not a race:
      // it would leave the device with no session to send on.
      throw new Error(`no session ${sessionId} with ${peerUserId}/${peerDeviceId} to make active`);
    }
    await this.pruneRetained(peerUserId, peerDeviceId, tx);
  }

  /**
   * Stop sending on the active session with that peer device, and keep it to
   * read with — so the next send starts a new one with a handshake, while
   * whatever the peer already sealed under the old one still opens (the
   * archive reset).
   */
  async retireActive(peerUserId: string, peerDeviceId: string, tx: Tx): Promise<void> {
    await this.demoteActive(peerUserId, peerDeviceId, tx);
    await this.pruneRetained(peerUserId, peerDeviceId, tx);
  }

  /**
   * Drop ONE session: the one whose reply came back without the proof
   * it owed. That session is dead — its root was never agreed — and when it
   * was the active one the next send re-handshakes. The others stay: they were
   * not what failed. The anti-rollback anchor is deliberately NOT removed — it is keyed
   * on the session id, so it survives to catch a restore of the dead session.
   */
  async deleteSession(
    peerUserId: string,
    peerDeviceId: string,
    sessionId: string,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `DELETE FROM ratchet_sessions
        WHERE peer_user_id = ? AND peer_device_id = ? AND session_id = ?`,
      [peerUserId, peerDeviceId, sessionId],
    );
  }

  /**
   * Drop RETAINED sessions nobody has written on since `cutoffIso`.
   *
   * A retained session exists to open envelopes still in flight under it; one
   * untouched for this long has none coming. Kept past that, it is only a
   * liability: its skipped message keys would outlive their TTL until the sweep
   * (`sweepSkippedKeys`) reaches them, and anyone holding a stale copy of
   * it — an old backup, a past compromise of the peer — could bring it back to
   * life by writing on it. The active session is never
   * touched here: dropping it would force a handshake for nothing.
   */
  async pruneRetainedIdle(cutoffIso: string, tx: Tx): Promise<number> {
    await this.markEvicted(`active = 0 AND updated_at < ?`, [cutoffIso], tx);
    const result = await tx.execute(
      `DELETE FROM ratchet_sessions WHERE active = 0 AND updated_at < ?`,
      [cutoffIso],
    );
    // The marks of dropped sessions past their life go on the same pass:
    // the deposit retention has delivered or discarded everything they could name.
    await tx.execute(`DELETE FROM revoked_session_marks WHERE ${MARK_EXPIRED_SQL}`, [
      MARK_LIFE_ARG,
    ]);
    return result.rowsAffected;
  }

  private async one(
    sql: string,
    args: readonly string[],
    via: ReadVia,
  ): Promise<RatchetSessionRow | null> {
    return via === "fresh"
      ? this.db.getFresh<RatchetSessionRow>(sql, args)
      : via.get<RatchetSessionRow>(sql, args);
  }

  /** A send's first handshake: only if nothing is active with that device meanwhile. */
  private async insertActiveIfNone(row: RatchetSessionWrite, tx: Tx) {
    // The partial unique index of 0071 is what refuses a second active row;
    // OR IGNORE turns that refusal into "nothing written".
    const result = await tx.execute(
      `INSERT OR IGNORE INTO ratchet_sessions
         (peer_user_id, peer_device_id, session_id, handshake_id, sealed_state,
          send_highwater, updated_at, active, sealed_header_keys)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      [
        row.peer_user_id,
        row.peer_device_id,
        row.session_id,
        row.handshake_id,
        row.sealed_state,
        row.send_highwater,
        row.updated_at,
        row.sealed_header_keys,
      ],
    );
    return result.rowsAffected;
  }

  /** A send that stepped the active session: only if it is still that one, at that version. */
  private async updateActiveAt(row: RatchetSessionWrite, version: number, tx: Tx) {
    const result = await tx.execute(
      `UPDATE ratchet_sessions SET
         sealed_state   = ?,
         sealed_header_keys = ?,
         send_highwater = MAX(send_highwater, ?),
         updated_at     = ?,
         row_version    = row_version + 1
       WHERE peer_user_id = ? AND peer_device_id = ? AND session_id = ?
         AND active = 1 AND row_version = ?`,
      [
        row.sealed_state,
        row.sealed_header_keys,
        row.send_highwater,
        row.updated_at,
        row.peer_user_id,
        row.peer_device_id,
        row.session_id,
        version,
      ],
    );
    return result.rowsAffected;
  }

  private async demoteActive(peerUserId: string, peerDeviceId: string, tx: Tx): Promise<void> {
    await tx.execute(
      `UPDATE ratchet_sessions SET active = 0, row_version = row_version + 1
        WHERE peer_user_id = ? AND peer_device_id = ? AND active = 1`,
      [peerUserId, peerDeviceId],
    );
  }

  /** Keep the `KEEP_RETAINED` most recently written retained sessions; drop the rest. */
  private async pruneRetained(peerUserId: string, peerDeviceId: string, tx: Tx): Promise<void> {
    const where = `peer_user_id = ? AND peer_device_id = ? AND active = 0
          AND session_id NOT IN (
            SELECT session_id FROM ratchet_sessions
             WHERE peer_user_id = ? AND peer_device_id = ? AND active = 0
             ORDER BY updated_at DESC, session_id
             LIMIT ?
          )`;
    const args = [peerUserId, peerDeviceId, peerUserId, peerDeviceId, KEEP_RETAINED];
    await this.markEvicted(where, args, tx);
    await tx.execute(`DELETE FROM ratchet_sessions WHERE ${where}`, args);
  }

  /**
   * Record, before the rows go, that the sessions matching `where` were
   * EVICTED (migration 0112): let go by the retained-session bounds —
   * the count (`pruneRetained`) and the idle age (`pruneRetainedIdle`) — and
   * by nothing else. A message that later carries the handshake one of them
   * answered is `session-evicted`, which a retry request answers by asking the sender
   * again. A session deleted for any other reason — its device dropped from
   * the roster, the contact forgotten, a failed key-confirmation proof — is not, and a
   * message carrying its handshake reads as answered and gone: no retry is
   * ever asked of a device or a contact this account let go on purpose.
   */
  private async markEvicted(
    where: string,
    args: ReadonlyArray<string | number>,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `UPDATE answered_handshakes SET evicted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE evicted_at IS NULL
          AND (peer_user_id, peer_device_id, session_id) IN (
            SELECT peer_user_id, peer_device_id, session_id FROM ratchet_sessions
             WHERE ${where})`,
      args,
    );
  }
}
