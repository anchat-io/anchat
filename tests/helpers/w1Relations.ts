/**
 * Test doubles for the packages C3 runs beside, each
 * exactly as pinned:
 *
 *   - the local tables of C1's migration 0207 that C3 reads or writes:
 *     `account_records_local`, `contacts`, `issued_doors` (C3 projects it), and
 *     `conversations.seq_domain`;
 *   - C4's `AccountRecords.put`: writes the opened copy into
 *     `account_records_local` and projects a `contact` record into `contacts`
 *     and a `block` record into `user_blocks`, in the caller's transaction (the
 *     projections are C4's `recordProjections.ts` on device).
 *
 * The double keeps every put it was given, so a spec can read what the account
 * would have sent to the server.
 */
import type { AccountRecordList } from "@/infrastructure/delivery/doorKeeper";
import type { AccountRecords } from "@/infrastructure/records/AccountRecordSync";
import { isTombstone, validateRecordBody, type RecordKind } from "@/data/crypto/v2/accountRecord";

type Exec = { execute(sql: string, args?: readonly unknown[]): Promise<unknown> };

export const W1_LOCAL_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS account_records_local (
  record_id TEXT PRIMARY KEY, kind TEXT NOT NULL, key TEXT NOT NULL, epoch INTEGER NOT NULL,
  version INTEGER NOT NULL, set_at INTEGER NOT NULL, body TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS contacts (
  peer_user_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, generation INTEGER NOT NULL,
  state TEXT NOT NULL, updated_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS issued_doors (
  door_id TEXT PRIMARY KEY, kind TEXT NOT NULL, token TEXT NOT NULL, expires_min INTEGER NOT NULL,
  issued_by_device TEXT NOT NULL, handed_to_user_id TEXT);
`;

/** Add the 0207 pieces C3 reads to a database built from the current migrations. */
export function addW1Tables(raw: { exec(sql: string): void }): void {
  raw.exec(W1_LOCAL_TABLES_SQL);
  try {
    raw.exec(`ALTER TABLE conversations ADD COLUMN seq_domain TEXT NOT NULL DEFAULT 'server'`);
  } catch (err) {
    if (!String(err).includes("duplicate column")) throw err;
  }
}

export interface RecordedPut {
  kind: RecordKind;
  key: string;
  body: unknown;
}

export class RecordsDouble implements Pick<AccountRecords, "put"> {
  readonly puts: RecordedPut[] = [];
  constructor(
    private readonly selfUserId: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async put(kind: RecordKind, key: string, body: unknown, tx: unknown): Promise<void> {
    // The real put's first step (AccountRecordSync.put): a body its kind's schema
    // refuses never reaches the store. Without it the double took shapes the app
    // refuses (door-pool's qr, own-doors' kind).
    validateRecordBody(kind, body);
    const t = tx as Exec;
    this.puts.push({ kind, key, body: JSON.parse(JSON.stringify(body)) });
    const id = `${kind}:${key}`;
    await t.execute(
      `INSERT INTO account_records_local (record_id, kind, key, epoch, version, set_at, body, deleted)
       VALUES (?, ?, ?, 1, 1, ?, ?, ?)
       ON CONFLICT(record_id) DO UPDATE SET body = excluded.body, version = version + 1,
         set_at = excluded.set_at, deleted = excluded.deleted`,
      // A tombstone is a deleted record, as the real store holds it (an unblock of calls).
      [id, kind, key, this.now(), JSON.stringify(body), isTombstone(body) ? 1 : 0],
    );
    if (kind === "contact") {
      const c = body as { conversation_id: string; generation: number; state: string };
      await t.execute(
        `INSERT INTO contacts (peer_user_id, conversation_id, generation, state, updated_ms)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(peer_user_id) DO UPDATE SET conversation_id = excluded.conversation_id,
           generation = excluded.generation, state = excluded.state, updated_ms = excluded.updated_ms`,
        [key, c.conversation_id, c.generation, c.state, this.now()],
      );
    }
    if (kind === "block") {
      const blocked = (body as { blocked: boolean }).blocked;
      if (blocked) {
        await t.execute(
          `INSERT OR IGNORE INTO user_blocks (blocker_user_id, blocked_user_id, blocked_at)
           VALUES (?, ?, ?)`,
          [this.selfUserId, key, new Date(this.now()).toISOString()],
        );
      } else {
        await t.execute(
          `DELETE FROM user_blocks WHERE blocker_user_id = ? AND blocked_user_id = ?`,
          [this.selfUserId, key],
        );
      }
    }
  }

  of(kind: RecordKind, key?: string): RecordedPut[] {
    return this.puts.filter(p => p.kind === kind && (key === undefined || p.key === key));
  }
}

type Reads = {
  getAll<T>(sql: string, args?: readonly unknown[]): Promise<T[]>;
  getAllFresh?<T>(sql: string, args?: readonly unknown[]): Promise<T[]>;
};

/**
 * C4's `AccountRecordRepository.listByKind`, as pinned (`AccountRecordList`):
 * the cached records of a kind, through the caller's `tx`, the write connection (`fresh`) or
 * the database. It counts its reads, so a spec can say a list was read through it.
 */
export class RecordListDouble implements AccountRecordList {
  reads = 0;
  constructor(private readonly db: Reads) {}

  async listByKind(kind: RecordKind, tx?: unknown) {
    this.reads++;
    const sql = `SELECT key, epoch, body, deleted FROM account_records_local WHERE kind = ? ORDER BY key`;
    type Row = { key: string; epoch: number; body: string; deleted: number };
    const rows =
      tx === "fresh"
        ? await (this.db.getAllFresh ?? this.db.getAll).call(this.db, sql, [kind])
        : await ((tx as Reads | undefined) ?? this.db).getAll<Row>(sql, [kind]);
    return (rows as Row[]).map(r => ({
      key: r.key,
      epoch: r.epoch,
      body: JSON.parse(r.body) as unknown,
      deleted: r.deleted === 1,
    }));
  }
}
