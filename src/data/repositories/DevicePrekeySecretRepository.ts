/**
 * Local store for the private halves of everything this device publishes
 * (migration 0030).
 *
 * `sealed_secret` is opaque here on purpose. This repository moves rows; it
 * never opens them. Sealing and opening live in
 * `src/data/crypto/v2/secretStore.ts`, where the wrap key is, so there is
 * exactly one place that can turn a row into key material.
 *
 * DELETION IS A SECURITY OPERATION, NOT A CLEANUP
 *
 * `deleteOneTimePrekey` is the forward-secrecy boundary. When a one-time
 * prekey is consumed, its private half must become unrecoverable — that is the
 * only reason DH4 resists a stolen seed, and therefore the only reason a
 * recorded handshake stays closed. It is a DELETE and must never become a
 * flag: the server keeps `used = 1` to detect a reuse attempt, and the two
 * sides are asymmetric deliberately.
 */

import type { Tx } from "@/infrastructure/db";

/** A one-time prekey's private half was destroyed by a handshake that used it. */
export const ONE_TIME_PREKEY_CONSUMED = "one_time_prekey_consumed";

type PrekeyKind = "identity" | "spk" | "opk";
export type PrekeyPool = "msg" | "call";

export interface DevicePrekeySecretRow {
  device_id: string;
  kind: PrekeyKind;
  key_id: string;
  pool: PrekeyPool | null;
  sealed_secret: string;
  created_at: string;
  retired_at: string | null;
  /**
   * The session suites signed into a signed prekey (`anchat-prekey-v5`, migration
   * 0292): what a handshake naming this pair is judged against.
   * NULL for every other kind, and for a pair drawn before the column — a set
   * nobody knows, refused by name when a handshake names it.
   */
  session_suites: number | null;
}

interface DbHandle {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
  getAllFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

/**
 * Why a bootstrap's signed prekey cannot open it:
 *
 *   - `gone`: this device holds no such pair — never had it, or purged it.
 *   - `retired`: it still holds the pair, but its successor was accepted more
 *     than the grace ago. Its OWN name, apart from `gone`: the sender made a
 *     stale choice, not a lost one, and the purge merely has not run.
 */
export type SignedPrekeyOpening =
  | { kind: "open"; row: DevicePrekeySecretRow }
  | { kind: "gone" }
  | { kind: "retired"; retiredAt: string };

export interface SignedPrekeyJudgement {
  /** Server time (`ServerClock.nowMs`): the grace is the server's, not the phone's. */
  serverNowMs: () => number;
  /** How long a retired pair opens bootstraps after its successor was accepted. */
  graceMs: number;
}

export class DevicePrekeySecretRepository {
  private refusalListeners = new Set<(spkId: string, kind: "gone" | "retired") => void>();

  constructor(
    private readonly db: DbHandle,
    private readonly judgement: SignedPrekeyJudgement,
  ) {}

  /**
   * Hear every bootstrap refused for its signed prekey (`gone` or `retired`).
   * What lets a device whose own bundle is not what the server serves rotate at
   * once — from the one place every reader of a handshake shares.
   */
  onSignedPrekeyRefused(listener: (spkId: string, kind: "gone" | "retired") => void): () => void {
    this.refusalListeners.add(listener);
    return () => this.refusalListeners.delete(listener);
  }

  /**
   * The signed prekey a bootstrap names, if it may still open it.
   *
   * A retired pair opens bootstraps until `graceMs` after the moment its
   * successor was accepted (`retired_at`, the server's clock). Past it the
   * private half may still be on this phone — the purge waits for proof — but
   * it is no longer used: holding a key the protocol has retired and answering
   * with it would keep the rotation's whole point out of reach.
   */
  async openableSignedPrekey(deviceId: string, spkId: string): Promise<SignedPrekeyOpening> {
    const row = await this.findOne(deviceId, "spk", spkId);
    if (!row) return this.refused(spkId, { kind: "gone" });
    if (row.retired_at === null) return { kind: "open", row };
    const retiredMs = Date.parse(row.retired_at);
    if (!Number.isFinite(retiredMs)) {
      throw new Error(`DevicePrekeySecretRepository: retired_at "${row.retired_at}" is not a time`);
    }
    if (this.judgement.serverNowMs() >= retiredMs + this.judgement.graceMs) {
      return this.refused(spkId, { kind: "retired", retiredAt: row.retired_at });
    }
    return { kind: "open", row };
  }

  private refused<T extends { kind: "gone" } | { kind: "retired"; retiredAt: string }>(
    spkId: string,
    outcome: T,
  ): T {
    for (const listener of this.refusalListeners) listener(spkId, outcome.kind);
    return outcome;
  }

  /**
   * Insert a batch of secrets in ONE transaction.
   *
   * The private halves must be durable BEFORE their public halves are
   * published. Publishing first would open a window in which a peer can fetch
   * a bundle whose private half this device does not have — every handshake
   * against it fails, and the key cannot be regenerated because it was random.
   * The caller enforces that order; this method exists so the write is atomic
   * and a crash cannot leave half a batch.
   *
   * A PLAIN INSERT, DELIBERATELY — a duplicate key here THROWS.
   *
   * The server publishes with `INSERT OR IGNORE` because an outbox row is
   * retried and an overlapping batch is ordinary there. Locally it is not: this
   * runs exactly once per drawn batch, so a colliding key_id means the id
   * source produced a repeat, and the batch that "succeeded" would be holding
   * fewer private halves than the public halves it is about to publish.
   * `OR IGNORE` made that outcome silent and it stayed hidden through a full
   * provisioning cycle — the pool simply settled below its target with nothing
   * logged. The two sides are asymmetric on purpose.
   */
  async insertMany(rows: readonly DevicePrekeySecretRow[], tx: Tx): Promise<void> {
    for (const r of rows) {
      await tx.execute(
        `INSERT INTO device_prekey_secrets
           (device_id, kind, key_id, pool, sealed_secret, created_at, retired_at, session_suites)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          r.device_id,
          r.kind,
          r.key_id,
          r.pool,
          r.sealed_secret,
          r.created_at,
          r.retired_at,
          r.session_suites,
        ],
      );
    }
  }

  async findOne(
    deviceId: string,
    kind: PrekeyKind,
    keyId: string,
  ): Promise<DevicePrekeySecretRow | null> {
    return this.db.get<DevicePrekeySecretRow>(
      `SELECT * FROM device_prekey_secrets
        WHERE device_id = ? AND kind = ? AND key_id = ?`,
      [deviceId, kind, keyId],
    );
  }

  /**
   * This device's identity row, WITHOUT already knowing its device id.
   *
   * The id is a column on the row rather than something the caller supplies,
   * because the row is where the id comes from: the database is per-account,
   * a device holds exactly one v2 identity for that account, and the id names
   * that key set. Every other read here can take a device id because by then
   * something has already answered this question.
   */
  async findIdentity(): Promise<DevicePrekeySecretRow | null> {
    return this.db.get<DevicePrekeySecretRow>(
      `SELECT * FROM device_prekey_secrets WHERE kind = 'identity' LIMIT 1`,
    );
  }

  /** How many unused one-time prekeys this device still holds for a pool. */
  async countOneTimePrekeys(deviceId: string, pool: PrekeyPool): Promise<number> {
    const row = await this.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM device_prekey_secrets
        WHERE device_id = ? AND kind = 'opk' AND pool = ?`,
      [deviceId, pool],
    );
    return row?.n ?? 0;
  }

  /**
   * Destroy a consumed one-time prekey's private half.
   *
   * See the header: this is the forward-secrecy boundary, not housekeeping.
   */
  /**
   * Returns how many rows went: 0 means the key was already spent.
   *
   * A key that went announces it (`ONE_TIME_PREKEY_CONSUMED`, after the commit,
   * as every `tx.emit`): a peer's fetch spent one on the server and its
   * handshake has now arrived, so the pool the server holds for this device is
   * one shallower than it was. Said HERE, in the one place every
   * handshake that opens a key passes through — direct messages, group
   * hand-overs, calls — so a fourth reader of a handshake cannot forget to.
   */
  async deleteOneTimePrekey(deviceId: string, keyId: string, tx: Tx): Promise<number> {
    const { rowsAffected } = await tx.execute(
      `DELETE FROM device_prekey_secrets
        WHERE device_id = ? AND kind = 'opk' AND key_id = ?`,
      [deviceId, keyId],
    );
    if (rowsAffected === 1) tx.emit(ONE_TIME_PREKEY_CONSUMED);
    return rowsAffected;
  }

  /**
   * Every retired signed prekey this device still holds the private half of,
   * oldest first. The purge's candidates (`SignedPrekeyKeeper`): retirement is
   * the SERVER's acceptance of a successor (`SignedPrekeyMarkRepository.accept`),
   * never a local decision, and deletion waits for proof.
   */
  async listRetiredSignedPrekeys(deviceId: string): Promise<DevicePrekeySecretRow[]> {
    return this.db.getAllFresh<DevicePrekeySecretRow>(
      `SELECT * FROM device_prekey_secrets
        WHERE device_id = ? AND kind = 'spk' AND retired_at IS NOT NULL
        ORDER BY retired_at ASC`,
      [deviceId],
    );
  }
}
