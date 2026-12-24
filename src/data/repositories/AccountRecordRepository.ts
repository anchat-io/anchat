/**
 * The opened account records this device holds: `account_records_local`
 * (local migration 0207).
 *
 *   record_id  the server's id for the record (an HMAC of kind and key)
 *   kind, key  what it is, in the clear on this device only
 *   epoch      the root epoch it was sealed under (RECORDS_EPOCH)
 *   version    the server version this row's body is based on: 0 = never on the server
 *   set_at     the body's writer clock (ms × 1024 + counter)
 *   body       canonical JSON of the kind's body, or of a tombstone
 *   deleted    1 for a tombstone, so a reader need not parse the body to ask
 *
 * The plaintext of a record is on this device and nowhere else: the server holds the box.
 * Every write goes through `AccountRecordSync`, in the transaction that also writes the
 * record's projection (recordProjections.ts), so the cache and the tables the screens read
 * can never disagree.
 */

import type { SqlArg, Tx } from "@/infrastructure/db";
import { isRecordKind, type RecordBody, type RecordKind } from "@/data/crypto/v2/accountRecord";

export interface AccountRecordRow {
  record_id: string;
  kind: RecordKind;
  key: string;
  epoch: number;
  version: number;
  set_at: number;
  body: string;
  deleted: number;
}

/** A cached record with its body parsed. */
export interface CachedRecord {
  recordId: string;
  kind: RecordKind;
  key: string;
  epoch: number;
  version: number;
  setAt: number;
  body: RecordBody;
  deleted: boolean;
}

interface DbHandle {
  get: <T>(sql: string, args?: readonly SqlArg[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly SqlArg[]) => Promise<T[]>;
  getFresh: <T>(sql: string, args?: readonly SqlArg[]) => Promise<T | null>;
  getAllFresh: <T>(sql: string, args?: readonly SqlArg[]) => Promise<T[]>;
}

/** Where a read is answered from: a transaction, the write connection (`fresh`), or the read connection. */
export type RecordReadVia = Tx | "fresh" | undefined;

function toCached(row: AccountRecordRow): CachedRecord {
  if (!isRecordKind(row.kind)) {
    throw new Error(`account_records_local holds an unknown kind ${String(row.kind)}`);
  }
  return {
    recordId: row.record_id,
    kind: row.kind,
    key: row.key,
    epoch: Number(row.epoch),
    version: Number(row.version),
    setAt: Number(row.set_at),
    body: JSON.parse(row.body) as RecordBody,
    deleted: Number(row.deleted) === 1,
  };
}

const COLUMNS = `record_id, kind, key, epoch, version, set_at, body, deleted`;

export class AccountRecordRepository {
  constructor(private readonly db: DbHandle) {}

  private async one(sql: string, args: SqlArg[], via: RecordReadVia) {
    if (via === "fresh") return this.db.getFresh<AccountRecordRow>(sql, args);
    if (via) return via.get<AccountRecordRow>(sql, args);
    return this.db.get<AccountRecordRow>(sql, args);
  }

  private async many(sql: string, args: SqlArg[], via: RecordReadVia) {
    if (via === "fresh") return this.db.getAllFresh<AccountRecordRow>(sql, args);
    if (via) return via.getAll<AccountRecordRow>(sql, args);
    return this.db.getAll<AccountRecordRow>(sql, args);
  }

  async find(recordId: string, via: RecordReadVia): Promise<CachedRecord | null> {
    const row = await this.one(
      `SELECT ${COLUMNS} FROM account_records_local WHERE record_id = ?`,
      [recordId],
      via,
    );
    return row ? toCached(row) : null;
  }

  async findByKindKey(
    kind: RecordKind,
    key: string,
    via: RecordReadVia,
  ): Promise<CachedRecord | null> {
    const row = await this.one(
      `SELECT ${COLUMNS} FROM account_records_local WHERE kind = ? AND key = ?`,
      [kind, key],
      via,
    );
    return row ? toCached(row) : null;
  }

  async listByKind(kind: RecordKind, via?: RecordReadVia): Promise<CachedRecord[]> {
    const rows = await this.many(
      `SELECT ${COLUMNS} FROM account_records_local WHERE kind = ? ORDER BY key`,
      [kind],
      via,
    );
    return rows.map(toCached);
  }

  /**
   * The folder-item records filing a conversation under `folderId` (body's `folder_id`): a
   * folder's projection re-laid when the folder itself lands after them.
   */
  async listFilingsOf(folderId: string, tx: Tx): Promise<CachedRecord[]> {
    const rows = await tx.getAll<AccountRecordRow>(
      `SELECT ${COLUMNS} FROM account_records_local
        WHERE kind = 'folder-item' AND deleted = 0
          AND json_extract(body, '$.folder_id') = ?`,
      [folderId],
    );
    return rows.map(toCached);
  }

  /**
   * A whole listing of the account's records committed, in its own transaction (migration 0328):
   * the one writer of `account_records_listed`. `listedMs` is the latest listing's time.
   */
  async markListed(listedMs: number, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO account_records_listed (id, listed_ms) VALUES (1, ?)
       ON CONFLICT (id) DO UPDATE SET listed_ms = excluded.listed_ms`,
      [listedMs],
    );
  }

  /**
   * Whether a whole listing ever committed on this device (`markListed`). Not inferred from a
   * row at a server version: an account the server holds no record of lays none, and a database
   * from before migration 0328 holds such rows with no listing on record.
   *
   * Without `tx`, on the read connection: no turn on the write lane for a question whose callers
   * all take "not yet" as "list first" (`AccountRecordSync.ensureListed`, the push wake's pull).
   * A stale answer can only be "not yet": the row is only ever upserted (`markListed`) and never
   * deleted while the app runs (a wipe removes the database whole; migration 0366 deleted it once,
   * before any stack started), so "listed" is never seen before its commit nor after it stopped
   * being true. A "not yet" for a listing committed a moment before costs one more whole listing,
   * which lays the same records again.
   */
  async listedOnce(tx?: Tx): Promise<boolean> {
    const sql = `SELECT EXISTS (SELECT 1 FROM account_records_listed) AS listed`;
    const row = tx
      ? await tx.get<{ listed: number }>(sql)
      : await this.db.get<{ listed: number }>(sql);
    return row?.listed === 1;
  }

  /**
   * A `record.changed` this device applied: it owes itself a fetch of `recordId` at `version`
   * (migration 0366). Written in the transaction that applies the event, so the intent commits
   * with the topic's cursor that passed it. Keeps the higher version.
   */
  async want(recordId: string, version: number, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO account_records_wanted (record_id, version) VALUES (?, ?)
       ON CONFLICT (record_id) DO UPDATE SET version = MAX(version, excluded.version)`,
      [recordId, version],
    );
  }

  /**
   * Every record this device still owes itself a fetch of, with the version it waits for.
   * Read on the write connection, in its turn: the drain starts while the apply that wrote an
   * intent is still open, and the read connection, which lags the write stream, would not see it
   * (the change then waited for the next event). A fresh read waits for that commit.
   * MUTATION: the read connection — a sibling's mute or seen position waits for the next event.
   */
  async wanted(): Promise<Array<{ recordId: string; version: number }>> {
    const rows = await this.db.getAllFresh<{ record_id: string; version: number }>(
      `SELECT record_id, version FROM account_records_wanted ORDER BY record_id`,
    );
    return rows.map(r => ({ recordId: r.record_id, version: Number(r.version) }));
  }

  /**
   * `recordId` is laid at `upToVersion`: the fetch owed for it at that version or below is
   * done. Called in the transaction that lays the record, so the intent goes only with it.
   */
  async unwant(recordId: string, upToVersion: number, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM account_records_wanted WHERE record_id = ? AND version <= ?`, [
      recordId,
      upToVersion,
    ]);
  }

  /** Every record this device holds at a server version: what a whole listing compares against. */
  async serverVersions(tx: Tx): Promise<Map<string, number>> {
    const rows = await tx.getAll<{ record_id: string; version: number }>(
      `SELECT record_id, version FROM account_records_local WHERE version > 0`,
    );
    return new Map(rows.map(r => [r.record_id, Number(r.version)]));
  }

  /** Tombstones on the server written before `setAtBound`: the primary's to remove. */
  async tombstonesBefore(setAtBound: number, tx: Tx): Promise<CachedRecord[]> {
    const rows = await tx.getAll<AccountRecordRow>(
      `SELECT ${COLUMNS} FROM account_records_local
        WHERE deleted = 1 AND version > 0 AND set_at < ?`,
      [setAtBound],
    );
    return rows.map(toCached);
  }

  async write(row: AccountRecordRow, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO account_records_local (${COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(record_id) DO UPDATE SET
         kind = excluded.kind,
         key = excluded.key,
         epoch = excluded.epoch,
         version = excluded.version,
         set_at = excluded.set_at,
         body = excluded.body,
         deleted = excluded.deleted`,
      [row.record_id, row.kind, row.key, row.epoch, row.version, row.set_at, row.body, row.deleted],
    );
  }

  /**
   * The server took a put of this row at `version`: only the version moves (the body may be
   * newer, with its own row queued), and never down — a fetch of the same write may have laid
   * it already.
   */
  async raiseVersion(recordId: string, version: number, tx: Tx): Promise<void> {
    await tx.execute(
      `UPDATE account_records_local SET version = ? WHERE record_id = ? AND version < ?`,
      [version, recordId, version],
    );
  }

  /** The version the server holds, whatever this row said (a conflict naming none, a gone row). */
  async setVersion(recordId: string, version: number, tx: Tx): Promise<void> {
    await tx.execute(`UPDATE account_records_local SET version = ? WHERE record_id = ?`, [
      version,
      recordId,
    ]);
  }

  async remove(recordId: string, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM account_records_local WHERE record_id = ?`, [recordId]);
  }
}
