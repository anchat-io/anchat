/**
 * The at-rest layout of an account's database (`historyVault.ts`, migration 0319).
 *
 * Asked once per open, right after the migrations, before anything of the stack
 * reads or writes a history value:
 *
 *  - a row in `local_atrest` (layout 2): the inbox key is read and the account's
 *    vault registered; it is opened at once when the device is unlocked, and stays
 *    closed (everything that needs history waits) when it is locked;
 *  - no row, and the database holds a device identity: the database was written
 *    under layout 1 (bodies sealed under the wrap key). Refused by name,
 *    `atrest.layout_unsupported` — nothing converts it;
 *  - no row and no identity: a new database. The layout is created now, which
 *    needs the history key, so the device must be unlocked: a creation while it is
 *    locked is `HistoryLockedError` (a background run waits for the app).
 *
 * The history key's own failures at the open are DbKeyErrors the refusal screen
 * names: gone (`atrest.history_key_lost`) or not the one that sealed the inbox
 * secret (`atrest.history_key_wrong`). A key the OS could not hand over for another
 * reason leaves the vault closed and is logged; the next unlock asks again.
 */

import { logger } from "@/infrastructure/logger";
import { historyMayOpenNow } from "./historyBackgroundHold";
import {
  HistoryKeyError,
  HistoryVault,
  decodeInboxPublic,
  encodeInboxPublic,
  ensureHistoryKey,
  mintInboxKey,
  registerHistoryVault,
  type HistoryKeySource,
} from "@/data/crypto/v2/historyVault";
import { DbKeyError } from "./dbKey";

/** What the layout needs of the database: a statement and a row, on the write connection. */
export interface AtRestDb {
  getFresh<T>(sql: string, args?: readonly unknown[]): Promise<T | null>;
  execute(sql: string, args?: readonly unknown[]): Promise<unknown>;
}

interface AtRestRow {
  layout: number;
  inbox_x25519_pub: string;
  inbox_mlkem_pub: string;
  inbox_secret_sealed: string;
}

export const LAYOUT_UNSUPPORTED_MESSAGE = "at-rest layout 1 not supported, create a new account";

/**
 * Open (or, for a new database, create) the account's at-rest layout and register
 * its vault. Returns the vault, open when the device is unlocked.
 */
export async function openAtRestLayout(
  db: AtRestDb,
  rootId: string,
  source: HistoryKeySource,
  nowIso: () => string = () => new Date().toISOString(),
): Promise<HistoryVault> {
  let row = await db.getFresh<AtRestRow>(
    "SELECT layout, inbox_x25519_pub, inbox_mlkem_pub, inbox_secret_sealed FROM local_atrest WHERE id = 1",
  );
  if (row === null) {
    const identity = await db.getFresh<{ n: number }>(
      "SELECT COUNT(*) AS n FROM device_prekey_secrets",
    );
    if ((identity?.n ?? 0) > 0) {
      logger.error("atrest.layout_unsupported", { layout: 1 });
      throw new DbKeyError("atrest.layout_unsupported", LAYOUT_UNSUPPORTED_MESSAGE);
    }
    // A new database: its layout is made now, under the root's history key
    // (minted with the seed at signup; minted here for a root that has none yet).
    const historyKey = await ensureHistoryKey(source, rootId);
    const minted = mintInboxKey(historyKey);
    const pub = encodeInboxPublic(minted.publicKey);
    await db.execute(
      `INSERT INTO local_atrest (id, layout, inbox_x25519_pub, inbox_mlkem_pub, inbox_secret_sealed, created_at)
       VALUES (1, 2, ?, ?, ?, ?)`,
      [pub.x25519, pub.mlkem, minted.secretSealed, nowIso()],
    );
    logger.info("atrest.layout_created", { layout: 2 });
    row = {
      layout: 2,
      inbox_x25519_pub: pub.x25519,
      inbox_mlkem_pub: pub.mlkem,
      inbox_secret_sealed: minted.secretSealed,
    };
  }
  if (row.layout !== 2) {
    throw new DbKeyError("atrest.layout_unsupported", LAYOUT_UNSUPPORTED_MESSAGE);
  }
  const vault = new HistoryVault(
    rootId,
    decodeInboxPublic(row.inbox_x25519_pub, row.inbox_mlkem_pub),
    row.inbox_secret_sealed,
    source,
  );
  try {
    // Built behind (a push woke the process, the app not in front) with no background time held
    // for it: the vault stays closed and the app's return opens it, as it would have closed at
    // the app leaving (`historyDrain.ts`).
    const outcome = historyMayOpenNow() ? await vault.unlock() : "background";
    logger.info("atrest.vault_opened", { state: outcome });
  } catch (err) {
    if (err instanceof HistoryKeyError) {
      if (err.code === "atrest.history_key_unavailable") {
        // The OS did not hand the key over and did not say "locked": the vault stays
        // closed, everything that needs history waits, and the next unlock asks again.
        logger.error("atrest.history_key_unavailable", { message: err.message });
      } else {
        throw new DbKeyError(err.code, err.message);
      }
    } else {
      throw err;
    }
  }
  registerHistoryVault(vault);
  return vault;
}
