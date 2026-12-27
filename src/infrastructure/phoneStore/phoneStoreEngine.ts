/**
 * The phone store's engine: one SQLCipher database for the phone, `${documentDirectory}phone/state.db`,
 * holding what the app keeps outside any account (who is signed in, the account registry, the
 * session's token, the wallet's caches, the wipe ledgers, the settings) under the key names it has
 * always used. Key names and values are both inside the encryption, so no name needs hashing, and
 * the file's own name holds no id.
 *
 * OPEN: once per JS context, single flight, and a failed open is not remembered (the next call
 * opens again: an iPhone woken before its first unlock must work after the unlock). The key is read
 * (`phoneStoreKey.ts`), the connection is a new one of its own (after a reload the new context
 * never inherits a used one), keyed and proven by `applyDbKey` (`dbKey.ts`), then the carry-over
 * from the retired storage runs (`carryOver` below) before any caller is served.
 *
 * ONE LANE: every operation waits for the one before it. Callers rely on the order the storage
 * this replaces kept (a write not awaited, then a read), and expo-sqlite promises no order between
 * async calls. A turn is held at most `LANE_TURN_BOUND_MS` of running time (`db/stall.ts`); past
 * it the holder fails by name and the lane goes on.
 *
 * Every operation is ONE statement per batch, so one implicit transaction: nothing is ever left
 * between a BEGIN and a COMMIT for a reload to inherit. Keys and values are bound as parameters,
 * as a single `setItem` binds them: what the carry-over compares is what it wrote.
 *
 * RESET (`resetUnopenable`): only for a store that cannot be opened for a reason no retry passes
 * and that the person can restore from (`RESTORE_CODES`), and only when the person asks. One at a
 * time; it joins an open in flight and makes its own open attempt first, so a store that opens, a
 * phone not unlocked yet, or a build that cannot key it deletes nothing. Then the platform deletes,
 * in this order: the key item (read back as gone), the -wal, -shm and -journal files, the database
 * file LAST. A cut anywhere leaves a file without its key, which is `phone_store.key_lost`: one of
 * the restore codes, so the reset runs again from the start; once the file is gone the next open
 * makes a new store.
 *
 * MADE UNDER A KEPT KEY: when the store is made while its key item is there and its directory
 * (`phone/`) is not (an iPhone reinstalled: the secure store outlives the app's files), the open
 * records it in the store's own marks (`madeUnderKeptKey`), for the launch's reinstall rule.
 *   - A store made fresh makes its directory BEFORE its key: a cut between the two leaves a
 *     directory, so the next open never reads a key it made itself as a kept one.
 *   - On the kept path a note goes to the secure store first (`noteKeptKey`), then the directory:
 *     the fact outlives a cut before the mark is written.
 *   - A new store's tables are made in this order: the marks table, the mark (when the note is
 *     there), the note deleted, the key-value table, and `tables_ready` LAST. An open that does
 *     not find `tables_ready` runs the sequence again; each step repeats harmlessly.
 * Never on a first launch or the carry-over (no key yet), never after a reset (the key and the
 * note go first, and the directory stays).
 *
 * Logs carry names, counts and milliseconds, never a key name or a value.
 */
import * as FileSystem from "expo-file-system/legacy";
import * as SQLite from "expo-sqlite";

import { applyDbKey, DbKeyError, PLAIN_SQLITE_HEADER_BASE64 } from "@/infrastructure/db/dbKey";
import { armStallWatch, LANE_TURN_BOUND_MS } from "@/infrastructure/db/stall";
import { logger } from "@/infrastructure/logger";
import { isKeychainLockError } from "@/shared/keychain/keychainLock";

import {
  destroyPhoneStoreKey,
  forgetKeptPhoneStoreKeyNote,
  keptPhoneStoreKeyNoted,
  noteKeptPhoneStoreKey,
  PhoneStoreError,
  phoneStoreKeyExists,
  resolvePhoneStoreKey,
} from "./phoneStoreKey";
import { readRetired } from "./retiredRead";

/** The slice of an expo-sqlite connection the store uses. */
export interface PhoneStoreConnection {
  runAsync(sql: string, params?: string[]): Promise<{ changes: number }>;
  getFirstAsync<T>(sql: string, params?: string[]): Promise<T | null>;
  getAllAsync<T>(sql: string, params?: string[]): Promise<T[]>;
  closeAsync(): Promise<void>;
}

/** The storage this store replaces, as the carry-over reads it and then removes it. */
export interface RetiredStorage {
  getAllKeys(): Promise<readonly string[]>;
  multiGet(keys: readonly string[]): Promise<readonly (readonly [string, string | null])[]>;
  /** Removes the retired storage from the phone (its file, not only its rows). */
  remove(): Promise<void>;
}

/** What the engine needs of the phone. `nativePlatform()` is the app's; specs build their own. */
export interface PhoneStorePlatform {
  fileExists(): Promise<boolean>;
  /** Whether the store's directory (`phone/`) is there. */
  directoryExists(): Promise<boolean>;
  /** Creates the store's directory when it is missing (expo-sqlite creates no parent). */
  ensureDirectory(): Promise<void>;
  open(): Promise<PhoneStoreConnection>;
  /** Whether the file is a plain SQLite file: asked only after a keyed read failed. */
  fileIsPlain(): Promise<boolean>;
  /** The key to open (or make) the file with, as 64 hex characters (`resolvePhoneStoreKey`). */
  keyHex(fileExists: boolean): Promise<string>;
  /** Whether the key item is there before the open (asked only when there is no file). */
  keyExists(): Promise<boolean>;
  /** Records in the secure store that this store is being made under a kept key. */
  noteKeptKey(): Promise<void>;
  /** Whether that note is there (asked only while a new store's tables are being made). */
  keptKeyNoted(): Promise<boolean>;
  forgetKeptKeyNote(): Promise<void>;
  /** The reset's deletes, in order: the key item (read back), the note, the side files, the file last. */
  destroy(): Promise<void>;
  /** The retired storage: loaded only while the carry-over still has something to do. */
  retired(): Promise<RetiredStorage>;
}

/** The storage's interface, as the app calls it (the signatures of the storage it replaces). */
export interface PhoneStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  multiGet(keys: readonly string[]): Promise<readonly [string, string | null][]>;
  multiSet(pairs: readonly (readonly [string, string])[]): Promise<void>;
  multiRemove(keys: readonly string[]): Promise<void>;
  /** Every key the app stored. The store's own marks are never listed. */
  getAllKeys(): Promise<readonly string[]>;
  /** Resolves once the store is open (and carried over); throws what the open threw. */
  ready(): Promise<void>;
  /** Truncates the write-ahead log, so no earlier image of a removed row stays in it. */
  compact(): Promise<void>;
  /**
   * Deletes a store that cannot be opened, for a restore code only (see RESET above): `reset`
   * when it deleted, `opened` when the store opened and nothing was deleted. Throws the open's
   * refusal for any other code, and deletes nothing then.
   */
  resetUnopenable(): Promise<PhoneStoreReset>;
  /** Whether this store's file was made while its key item was already there (see above). */
  madeUnderKeptKey(): Promise<boolean>;
  /** Clears that record: the reinstall rule's last step. */
  clearMadeUnderKeptKey(): Promise<void>;
  /** Whether this process's open made the store's tables (null before an open landed). */
  openedNew?(): boolean | null;
}

/** What `resetUnopenable` came to. */
export type PhoneStoreReset = "reset" | "opened";

/**
 * The refusals a reset may answer: the key is lost, wrong or malformed, or the file is plain.
 * The data behind them cannot be read by any build, and the 12 words bring each account back.
 * Never a build's own failure (`db.cipher_missing`, `db.key_refused`: a correct build opens the
 * file), a phone not unlocked yet, or a stall.
 */
export const RESTORE_CODES: ReadonlySet<string> = new Set([
  "phone_store.key_lost",
  "phone_store.key_wrong",
  "phone_store.key_malformed",
  "db.plaintext_refused",
]);

/**
 * The refusals of an open that no retry can pass: the key is lost, wrong or malformed, or the
 * file is plain, or the build cannot key it (no SQLCipher, or a key it refuses). Any other failure
 * (the phone not unlocked since it started, a stall, the retired storage failing once) may pass on
 * a later open. The restore codes are among them; the build's two are not restore codes.
 */
export const NEVER_PASSES: ReadonlySet<string> = new Set([
  ...RESTORE_CODES,
  "db.cipher_missing",
  "db.key_refused",
]);

export interface PhoneStoreOptions {
  /** The longest a turn (and the open) may run. `LANE_TURN_BOUND_MS` in the app. */
  boundMs?: number;
}

const DIRECTORY_SEGMENT = "phone/";
const FILE_NAME = "state.db";

/** Pairs or keys bound in one statement: two parameters a pair, far under SQLite's 32766. */
const BATCH = 500;

/** The store's own marks: in their own table, so `getAllKeys` never lists them and no sweep removes them. */
/** The new store's tables are all made (written LAST of them). */
const MARK_TABLES_READY = "tables_ready";
const MARK_CARRIED = "carried";
const MARK_RETIRED_REMOVED = "retired_removed";
/** The file was made while its key item was already there (see MADE UNDER A KEPT KEY). */
const MARK_MADE_UNDER_KEPT_KEY = "made_under_kept_key";

/** The files beside the database the reset deletes before it, then the database itself. */
const SIDE_FILES = ["-wal", "-shm", "-journal"] as const;

const PRAGMAS = [
  "PRAGMA busy_timeout = 5000",
  // A write that returned is on disk: a wipe's ledger is armed before the wipe runs.
  "PRAGMA synchronous = FULL",
  // A removed row's bytes are overwritten, not left on a free page.
  "PRAGMA secure_delete = ON",
] as const;
const CREATE_MARKS =
  "CREATE TABLE IF NOT EXISTS store_marks (k TEXT PRIMARY KEY NOT NULL, v TEXT NOT NULL) WITHOUT ROWID";
const CREATE_KV =
  "CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY NOT NULL, v TEXT NOT NULL) WITHOUT ROWID";

const UPSERT = "ON CONFLICT(k) DO UPDATE SET v = excluded.v";
const placeholders = (n: number, each: string) => Array.from({ length: n }, () => each).join(", ");
const setSql = (n: number) => `INSERT INTO kv (k, v) VALUES ${placeholders(n, "(?, ?)")} ${UPSERT}`;
const inList = (n: number) => `(${placeholders(n, "?")})`;

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function requireString(what: "key" | "value", value: unknown): string {
  if (typeof value !== "string") {
    throw new PhoneStoreError("phone_store.value_refused", `a ${what} must be a string`);
  }
  return value;
}

/** The name a failure carries: its `code`, else its error's name. */
export function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : err instanceof Error ? err.name : "unknown";
}

/**
 * `work`, or a named failure once it ran past `boundMs` of running time. The work itself is not
 * stopped (a native call cannot be): `onLate` is told what it came to, for what it holds.
 */
function bounded<T>(
  work: Promise<T>,
  boundMs: number,
  stalled: () => PhoneStoreError,
  onLate?: (settled: { value?: T; error?: unknown }) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false;
    const watch = armStallWatch(boundMs, () => {
      if (done) return;
      done = true;
      reject(stalled());
    });
    work.then(
      value => {
        if (done) return onLate?.({ value });
        done = true;
        watch.disarm();
        resolve(value);
      },
      error => {
        if (done) return onLate?.({ error });
        done = true;
        watch.disarm();
        reject(error);
      },
    );
  });
}

/** Keys the connection and proves it; a key that does not open the file is the phone store's own name. */
async function keyConnection(
  conn: PhoneStoreConnection,
  keyHex: string,
  fileIsPlain: () => Promise<boolean>,
): Promise<void> {
  try {
    await applyDbKey(conn, keyHex, fileIsPlain);
  } catch (err) {
    if (err instanceof DbKeyError && err.code === "db.key_wrong") {
      throw new PhoneStoreError("phone_store.key_wrong", "the phone's key does not open its store");
    }
    throw err;
  }
}

/**
 * Prepares the connection and answers its marks, read once (the carry-over and the reinstall
 * rule's question use them; no other read of them at the open), and whether the tables were made
 * now. A store without `tables_ready` makes them in the order of MADE UNDER A KEPT KEY above.
 */
async function prepare(
  conn: PhoneStoreConnection,
  platform: PhoneStorePlatform,
): Promise<{ marks: Set<string>; tablesNew: boolean }> {
  for (const pragma of PRAGMAS) await conn.runAsync(pragma);
  // A failed switch to WAL does not throw: it answers the mode it stayed in.
  const journal = await conn.getFirstAsync<{ journal_mode: string }>("PRAGMA journal_mode = WAL");
  const mode = String(journal?.journal_mode ?? "").toLowerCase();
  if (mode !== "wal") throw new Error(`phone_store: journal_mode is '${mode}', expected 'wal'`);
  await conn.runAsync(CREATE_MARKS);
  const marks = new Set(
    (await conn.getAllAsync<{ k: string }>("SELECT k FROM store_marks")).map(r => r.k),
  );
  if (marks.has(MARK_TABLES_READY)) return { marks, tablesNew: false };
  // MUTATION: the key-value table first — a cut before the mark leaves a store that reads as
  // established, and the reinstall rule never runs.
  if (await platform.keptKeyNoted()) {
    await setMark(conn, MARK_MADE_UNDER_KEPT_KEY);
    marks.add(MARK_MADE_UNDER_KEPT_KEY);
    await platform.forgetKeptKeyNote();
  }
  await conn.runAsync(CREATE_KV);
  await setMark(conn, MARK_TABLES_READY);
  marks.add(MARK_TABLES_READY);
  return { marks, tablesNew: true };
}

async function writePairs(
  conn: PhoneStoreConnection,
  pairs: readonly (readonly [string, string])[],
): Promise<void> {
  for (const batch of chunks(pairs, BATCH)) {
    await conn.runAsync(
      setSql(batch.length),
      batch.flatMap(([k, v]) => [k, v]),
    );
  }
}

const setMark = (conn: PhoneStoreConnection, mark: string) =>
  conn.runAsync(`INSERT INTO store_marks (k, v) VALUES (?, '1') ${UPSERT}`, [mark]);

/**
 * The carry-over from the retired storage, inside the open, while a mark is missing.
 *
 * 1. Not yet carried: the table is emptied (a copy cut short before is harmless), every key and
 *    value is read from the retired storage and written here, everything is read back and compared,
 *    and only then is `carried` marked. A value that vanished between the two reads is skipped, and
 *    so is a key the retired storage itself refuses (`readRetired`): it was unreadable to the
 *    build before too. Any other failure throws: the open fails by name, nothing was removed, the
 *    next open starts over.
 * 2. Not yet removed: the retired storage goes, then `retired_removed` is marked. A failure here is
 *    said and tried again at the next open; it does not fail the open, because the copy is the
 *    truth already.
 *
 * Returns how long step 1 took, or null when nothing was carried (absent is not zero).
 */
async function carryOver(
  conn: PhoneStoreConnection,
  platform: PhoneStorePlatform,
  marks: Set<string>,
): Promise<{ carriedMs: number | null; carriedRows: number | null }> {
  if (marks.has(MARK_CARRIED) && marks.has(MARK_RETIRED_REMOVED)) {
    return { carriedMs: null, carriedRows: null };
  }
  const retired = await platform.retired();
  let carriedMs: number | null = null;
  let carriedRows: number | null = null;
  if (!marks.has(MARK_CARRIED)) {
    const t0 = Date.now();
    await conn.runAsync("DELETE FROM kv");
    const { source, refused } = await readRetired(retired);
    if (refused > 0) logger.warn("phone_store.carry_unreadable", { count: refused });
    await writePairs(conn, [...source]);
    const back = await conn.getAllAsync<{ k: string; v: string }>("SELECT k, v FROM kv");
    const differing = back.filter(r => source.get(r.k) !== r.v).length;
    // MUTATION: no comparison — a copy that lost a row is marked carried, then the original goes.
    if (back.length !== source.size || differing > 0) {
      throw new PhoneStoreError(
        "phone_store.carry_mismatch",
        `${back.length} rows read back for ${source.size} carried, ${differing} differing`,
      );
    }
    await setMark(conn, MARK_CARRIED);
    marks.add(MARK_CARRIED);
    carriedMs = Date.now() - t0;
    carriedRows = source.size;
  }
  if (!marks.has(MARK_RETIRED_REMOVED)) {
    try {
      await retired.remove();
      await setMark(conn, MARK_RETIRED_REMOVED);
      marks.add(MARK_RETIRED_REMOVED);
    } catch (err) {
      logger.warn("phone_store.retired_storage_kept", { error: errorCode(err) });
    }
  }
  return { carriedMs, carriedRows };
}

function sayOpenFailed(err: unknown): void {
  if (isKeychainLockError(err)) logger.info("phone_store.open_waits_for_unlock");
  else logger.error("phone_store.open_failed", err, { code: errorCode(err) });
}

/** The store over `platform`. The app has one, `phoneStorage.ts`; a spec makes one per "launch". */
export function createPhoneStore(
  platform: PhoneStorePlatform,
  options: PhoneStoreOptions = {},
): PhoneStore {
  const boundMs = options.boundMs ?? LANE_TURN_BOUND_MS;
  let conn: PhoneStoreConnection | null = null;
  /** The open as callers wait for it: bounded, shared by every call made while it runs. */
  let opening: Promise<PhoneStoreConnection> | null = null;
  /** The open itself, until IT settles: its bound passing does not end it. */
  let flight: Promise<PhoneStoreConnection> | null = null;
  let lane: Promise<unknown> = Promise.resolve();
  /** The reset in flight: one at a time, however many ask. */
  let resetting: Promise<PhoneStoreReset> | null = null;
  /** The reset's deletes while they run: an open waits for them, never runs beside them. */
  let destroying: Promise<void> | null = null;
  /** Whether this process's open made the tables. */
  let tablesNew: boolean | null = null;
  /** The store's marks as the open read them, kept up to date by what this process writes. */
  let marksAtOpen: Set<string> | null = null;

  async function open(): Promise<PhoneStoreConnection> {
    const t0 = Date.now();
    const exists = await platform.fileExists();
    let keptKey = false;
    if (!exists) {
      // Asked only when the file is to be made: a key item there while the directory is not.
      // MUTATION: the directory not asked — a key this phone made itself, a cut before its
      // file, reads as kept, and the next launch erases every account.
      keptKey = !(await platform.directoryExists()) && (await platform.keyExists());
      // The kept fact noted before the directory exists, so a cut after it keeps the fact.
      if (keptKey) await platform.noteKeptKey();
      // The directory BEFORE a key is made (`keyHex`, below).
      await platform.ensureDirectory();
    }
    const keyHex = await platform.keyHex(exists);
    const tKey = Date.now();
    const opened = await platform.open();
    let carried: { carriedMs: number | null; carriedRows: number | null };
    let tOpen: number;
    let rows: { n: number } | null;
    let madeNew: boolean;
    let marks: Set<string>;
    try {
      await keyConnection(opened, keyHex, () => platform.fileIsPlain());
      ({ marks, tablesNew: madeNew } = await prepare(opened, platform));
      tOpen = Date.now();
      carried = await carryOver(opened, platform, marks);
      rows = await opened.getFirstAsync<{ n: number }>("SELECT count(*) AS n FROM kv");
    } catch (err) {
      // Left open, it would be a connection nobody keyed or nobody will use.
      await opened.closeAsync().catch(() => undefined);
      throw err;
    }
    logger.info("phone_store.opened", {
      keyMs: tKey - t0,
      openMs: tOpen - tKey,
      carriedMs: carried.carriedMs,
      carriedRows: carried.carriedRows,
      rows: rows?.n ?? null,
      tablesNew: madeNew,
      madeUnderKeptKey: marks.has(MARK_MADE_UNDER_KEPT_KEY),
    });
    tablesNew = madeNew;
    marksAtOpen = marks;
    return opened;
  }

  /**
   * The open connection; joins an open in flight, starts one when there is none.
   *
   * ONE OPEN AT A TIME. An open past its bound fails its callers by name, and the native work under
   * it goes on (it cannot be stopped): until it settles, a call fails at once with the same name
   * rather than start a second open, whose carry-over would run beside the first one's on another
   * connection. An open that comes back late is the store's connection from then on.
   */
  function connection(): Promise<PhoneStoreConnection> {
    if (conn) return Promise.resolve(conn);
    if (opening) return opening;
    // MUTATION: an open beside the reset's deletes — it keys a file whose key is going.
    if (destroying) {
      const after = () => connection();
      return destroying.then(after, after);
    }
    // MUTATION: a second open beside the one still running — two carry-overs interleave.
    if (flight) {
      return Promise.reject(
        new PhoneStoreError(
          "phone_store.open_stalled",
          `an open past ${boundMs}ms has not settled yet; no second one is started`,
        ),
      );
    }
    const work = open();
    flight = work;
    const landed = () => {
      flight = null;
    };
    work.then(landed, landed);
    const attempt = bounded(
      work,
      boundMs,
      () => new PhoneStoreError("phone_store.open_stalled", `the open ran past ${boundMs}ms`),
      late => {
        if (late.value) {
          conn = late.value;
          logger.info("phone_store.opened_late");
        } else sayOpenFailed(late.error);
      },
    );
    opening = attempt;
    attempt.then(
      opened => {
        conn = opened;
        opening = null;
      },
      err => {
        // Not remembered: the next call opens again.
        opening = null;
        sayOpenFailed(err);
      },
    );
    return attempt;
  }

  /** `run` on the connection once every operation asked before it has settled. */
  function turn<T>(kind: string, run: (c: PhoneStoreConnection) => Promise<T>): Promise<T> {
    // Asked now, not when the turn comes: every call made while one open is in flight shares it.
    const ready = connection();
    const result = lane.then(async () => {
      const c = await ready;
      // MUTATION: no bound — a statement that never answers holds every later call for ever.
      return bounded(
        run(c),
        boundMs,
        () =>
          new PhoneStoreError(
            "phone_store.lane_stalled",
            `a ${kind} held the phone store past ${boundMs}ms; the next call goes on`,
          ),
      );
    });
    // MUTATION: no lane — a write not awaited can land after the read that follows it.
    lane = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** See RESET in the header. */
  function resetUnopenable(): Promise<PhoneStoreReset> {
    resetting ??= (async (): Promise<PhoneStoreReset> => {
      try {
        // Joins an open in flight, or makes one: a store that opens is never deleted.
        await connection();
        logger.info("phone_store.reset_not_needed");
        return "opened";
      } catch (err) {
        const code = errorCode(err);
        // MUTATION: any refusal deletes — a locked phone or a build without SQLCipher loses the
        // data a later unlock or a correct build would open.
        if (!RESTORE_CODES.has(code)) {
          logger.warn("phone_store.reset_refused_for", { code });
          throw err;
        }
        destroying = platform.destroy();
        try {
          await destroying;
        } finally {
          destroying = null;
        }
        tablesNew = null;
        marksAtOpen = null;
        logger.info("phone_store.reset", { code });
        return "reset";
      }
    })().finally(() => {
      resetting = null;
    });
    return resetting;
  }

  /** A mark as the open read it: no turn of the lane, once the store is open. */
  const hasMark = async (mark: string): Promise<boolean> => {
    await connection();
    return marksAtOpen?.has(mark) ?? false;
  };

  // Each is async so a refused argument rejects like any other failure; the turn is still taken
  // before the first await, so the lane keeps the order the calls were made in.
  return {
    getItem: async key => {
      const k = requireString("key", key);
      return turn("get", async c => {
        const row = await c.getFirstAsync<{ v: string }>("SELECT v FROM kv WHERE k = ?", [k]);
        return row ? row.v : null;
      });
    },
    setItem: async (key, value) => {
      const pair: [string, string] = [requireString("key", key), requireString("value", value)];
      return turn("set", c => writePairs(c, [pair]));
    },
    removeItem: async key => {
      const k = requireString("key", key);
      return turn("remove", async c => void (await c.runAsync("DELETE FROM kv WHERE k = ?", [k])));
    },
    multiGet: async keys => {
      const ks = keys.map(k => requireString("key", k));
      return turn("multi_get", async c => {
        const found = new Map<string, string>();
        for (const batch of chunks([...new Set(ks)], BATCH)) {
          const rows = await c.getAllAsync<{ k: string; v: string }>(
            `SELECT k, v FROM kv WHERE k IN ${inList(batch.length)}`,
            batch,
          );
          for (const r of rows) found.set(r.k, r.v);
        }
        return ks.map(k => [k, found.get(k) ?? null] as [string, string | null]);
      });
    },
    multiSet: async pairs => {
      const ps = pairs.map(
        ([k, v]) => [requireString("key", k), requireString("value", v)] as const,
      );
      return turn("multi_set", c => writePairs(c, ps));
    },
    multiRemove: async keys => {
      const ks = keys.map(k => requireString("key", k));
      return turn("multi_remove", async c => {
        for (const batch of chunks(ks, BATCH)) {
          await c.runAsync(`DELETE FROM kv WHERE k IN ${inList(batch.length)}`, batch);
        }
      });
    },
    getAllKeys: () =>
      turn("all_keys", async c =>
        (await c.getAllAsync<{ k: string }>("SELECT k FROM kv")).map(r => r.k),
      ),
    ready: async () => void (await connection()),
    compact: () =>
      turn("compact", async c => {
        const answer = await c.getFirstAsync<{ busy: number }>("PRAGMA wal_checkpoint(TRUNCATE)");
        // One connection: nothing can hold a read on the log. A busy answer means one does.
        if (answer && Number(answer.busy) !== 0) {
          throw new Error("phone_store: the log could not be truncated (busy)");
        }
      }),
    resetUnopenable,
    madeUnderKeptKey: () => hasMark(MARK_MADE_UNDER_KEPT_KEY),
    clearMadeUnderKeptKey: () =>
      turn("mark", async c => {
        await c.runAsync("DELETE FROM store_marks WHERE k = ?", [MARK_MADE_UNDER_KEPT_KEY]);
        marksAtOpen?.delete(MARK_MADE_UNDER_KEPT_KEY);
      }),
    openedNew: () => tablesNew,
  };
}

/**
 * The reset's deletes, in their order: the key item (read back as gone, `deleteKey`), a kept-key
 * note (`deleteNote`), the side files, the database file LAST. A cut after the key leaves a file no
 * key opens (`phone_store.key_lost`, a restore code: the reset runs again); while the database file
 * is there, no open makes a key. The directory stays: the store made next is a fresh one.
 */
export async function destroyInOrder(
  deleteKey: () => Promise<void>,
  deleteNote: () => Promise<void>,
  deleteFile: (uri: string) => Promise<void>,
  databaseUri: string,
): Promise<void> {
  // MUTATION: the files first — a cut after them leaves the key with no file, and nothing says so.
  await deleteKey();
  await deleteNote();
  for (const side of SIDE_FILES) await deleteFile(databaseUri + side);
  await deleteFile(databaseUri);
}

/** The phone's store directory, `${documentDirectory}phone/`. */
function storeDirectory(): string {
  const docs = FileSystem.documentDirectory;
  if (!docs) throw new Error("phone_store: the documents directory is unavailable");
  return `${docs}${DIRECTORY_SEGMENT}`;
}

/** The app's platform: expo-sqlite's SQLCipher, the documents directory, the secure store. */
export function nativePlatform(): PhoneStorePlatform {
  const path = () => storeDirectory() + FILE_NAME;
  return {
    fileExists: async () => (await FileSystem.getInfoAsync(path())).exists,
    directoryExists: async () => {
      const info = await FileSystem.getInfoAsync(storeDirectory());
      return info.exists && info.isDirectory === true;
    },
    ensureDirectory: async () => {
      const info = await FileSystem.getInfoAsync(storeDirectory());
      if (info.exists && info.isDirectory) return;
      await FileSystem.makeDirectoryAsync(storeDirectory(), { intermediates: true });
    },
    open: async () =>
      (await SQLite.openDatabaseAsync(
        FILE_NAME,
        { useNewConnection: true },
        storeDirectory(),
      )) as unknown as PhoneStoreConnection,
    fileIsPlain: async () =>
      (await FileSystem.readAsStringAsync(path(), {
        encoding: FileSystem.EncodingType.Base64,
        position: 0,
        length: 16,
      })) === PLAIN_SQLITE_HEADER_BASE64,
    keyHex: resolvePhoneStoreKey,
    keyExists: phoneStoreKeyExists,
    noteKeptKey: noteKeptPhoneStoreKey,
    keptKeyNoted: keptPhoneStoreKeyNoted,
    forgetKeptKeyNote: forgetKeptPhoneStoreKeyNote,
    destroy: () =>
      destroyInOrder(
        destroyPhoneStoreKey,
        forgetKeptPhoneStoreKeyNote,
        uri => FileSystem.deleteAsync(uri, { idempotent: true }),
        path(),
      ),
    retired: async () => (await import("./retiredAsyncStorage")).retiredAsyncStorage(),
  };
}
