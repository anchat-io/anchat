/**
 * The key of an account's local database.
 *
 * The database is SQLCipher (expo-sqlite built with `useSQLCipher`, app.config.js)
 * and is keyed on every connection with a key DERIVED from the account's wrap
 * key — the 32 random bytes in the device's secure storage that already seal the
 * device identity, the prekeys and the ratchet sessions (`secretStore.ts`).
 * Nothing new is stored: the database key lives and dies with the wrap key, so
 * every erase that destroys the wrap key (Forget, Vanish, duress, removal) also
 * makes the database file unreadable, and the directory delete that follows is
 * belt over braces.
 *
 * WHY HKDF AND NOT THE WRAP KEY ITSELF. The wrap key is a secretbox key; using
 * the same bytes as a second cipher's key would tie two primitives to one secret.
 * HKDF with its own `info` gives the database an independent key, and a media key
 * (`plainMedia.ts`) another, from the one root.
 *
 * WHY A RAW KEY. `PRAGMA key = "x'<64 hex>'"` hands SQLCipher the 256-bit key
 * directly and skips its 256 000-round PBKDF2 — the cost a passphrase needs and a
 * random key does not. Opening costs the same as opening a plain database.
 *
 * THREE FACTS THAT MUST NOT SHARE ONE FAILURE (the rule: "Two different
 * facts must never share one representation"):
 *
 *   - `db.key_lost`        the database file is on the device and its key is not.
 *                          No key is minted: a new key opens nothing and would
 *                          read as "a new account". The account is removed and
 *                          added again.
 *   - `db.key_wrong`       a key exists and does not open the file (altered file,
 *                          a different account's key).
 *   - `db.plaintext_refused` the file is a plain SQLite database. Nothing reads
 *                          it and nothing migrates it: the app stores no
 *                          plaintext database any more.
 *
 * and a fourth about the BUILD, not the data:
 *
 *   - `db.cipher_missing`  the SQLite in this build is not SQLCipher. `PRAGMA
 *                          key` is then a silent no-op and the database would be
 *                          written in the clear while every line here said it was
 *                          keyed. Asked of every connection.
 */

import { toHex } from "@/data/crypto/utils/encoding";

import { getWrapKey, peekWrapKey } from "@/data/crypto/v2/secretStore";
import { hkdfSha256 } from "@/data/crypto/core";

const DB_KEY_INFO = "anchat-db-key-v1";
const DB_KEY_BYTES = 32;

export type DbKeyFailure =
  | "db.key_lost"
  | "db.key_wrong"
  | "db.plaintext_refused"
  | "db.cipher_missing"
  | "db.key_refused"
  // The at-rest layout (`atRestLayout.ts`): a database written under
  // layout 1, and the history key gone or not the one that sealed the inbox secret.
  | "atrest.layout_unsupported"
  | "atrest.history_key_lost"
  | "atrest.history_key_wrong"
  // The schema (the squash, `retiredChain.ts`): a database that stopped part-way along
  // the retired migrations 0123-0336, which the baseline cannot bring forward.
  | "db.layout_behind_baseline";

/** A named refusal to open an account's database. Never carries key material. */
export class DbKeyError extends Error {
  readonly code: DbKeyFailure;
  constructor(code: DbKeyFailure, message: string) {
    super(`${code}: ${message}`);
    this.name = "DbKeyError";
    this.code = code;
  }
}

/** The database key as 64 hex characters (the form `PRAGMA key` takes). */
export function deriveDbKeyHex(wrapKey: Uint8Array): string {
  return toHex(hkdfSha256(wrapKey, undefined, new TextEncoder().encode(DB_KEY_INFO), DB_KEY_BYTES));
}

/** The statement that keys a connection. SQLCipher's raw-key form. */
export function keyStatement(keyHex: string): string {
  if (!/^[0-9a-f]{64}$/.test(keyHex)) throw new DbKeyError("db.key_refused", "malformed key");
  return `PRAGMA key = "x'${keyHex}'"`;
}

/**
 * The key for the database of `rootId`'s account.
 *
 * `dbFileExists` is the fact that decides how the wrap key is asked for: a file
 * that is there is opened with the key that exists (`peekWrapKey`, which never
 * mints) and a missing key is `db.key_lost`; a file that is not there yet is
 * created under the account's key, minted now if this is the account's first
 * use of it (`getWrapKey`).
 */
export async function resolveDbKey(rootId: string, dbFileExists: boolean): Promise<string> {
  if (!dbFileExists) return deriveDbKeyHex(await getWrapKey(rootId));
  const wrapKey = await peekWrapKey(rootId);
  if (wrapKey === null) {
    throw new DbKeyError(
      "db.key_lost",
      "this account's database is on the device and its key is not; remove the account and add it again",
    );
  }
  return deriveDbKeyHex(wrapKey);
}

/** What a connection must offer for the key to be applied and proven. */
export interface KeyableConnection {
  runAsync: (sql: string) => Promise<unknown>;
  getFirstAsync: <T>(sql: string) => Promise<T | null>;
}

/** The first 16 bytes of every plain SQLite file, base64 ("SQLite format 3\0"). */
export const PLAIN_SQLITE_HEADER_BASE64 = "U1FMaXRlIGZvcm1hdCAzAA==";

const NOT_A_DATABASE = /not a database|code 26\b|SQLITE_NOTADB/i;

/**
 * Key a connection: `PRAGMA key` as the FIRST statement on it, then prove it —
 * the SQLite in this build is SQLCipher, and the key opens the file.
 *
 * SQLCipher does not fail at `PRAGMA key`: a wrong key, or a plain file, fails
 * at the first READ, as "file is not a database", which says nothing about which
 * of the two it was. `fileIsPlain` answers that from the file's own first bytes,
 * and is asked only after a read failed (the hot path pays one `SELECT`).
 *
 * Nothing thrown here carries the statement or the key: the SQL of `PRAGMA key`
 * is the secret.
 */
export async function applyDbKey(
  conn: KeyableConnection,
  keyHex: string,
  fileIsPlain: () => Promise<boolean>,
): Promise<void> {
  const statement = keyStatement(keyHex);
  try {
    await conn.runAsync(statement);
  } catch {
    throw new DbKeyError("db.key_refused", "the database refused PRAGMA key");
  }
  const version = await conn.getFirstAsync<{ cipher_version?: string }>("PRAGMA cipher_version");
  if (!version || !version.cipher_version) {
    throw new DbKeyError(
      "db.cipher_missing",
      "this build's SQLite is not SQLCipher (expo-sqlite useSQLCipher), so PRAGMA key keys nothing",
    );
  }
  try {
    await conn.getFirstAsync("SELECT count(*) AS n FROM sqlite_master");
  } catch (err) {
    if (!NOT_A_DATABASE.test(err instanceof Error ? err.message : String(err))) throw err;
    if (await fileIsPlain()) {
      throw new DbKeyError(
        "db.plaintext_refused",
        "this database is a plain SQLite file; the app opens only encrypted ones",
      );
    }
    throw new DbKeyError("db.key_wrong", "the account's key does not open its database");
  }
}
