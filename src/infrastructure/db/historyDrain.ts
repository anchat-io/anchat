/**
 * The unlock drain and the lock wiring of an account's history vault (`historyVault.ts`).
 *
 * WHAT THE DRAIN DOES. While the device was locked, every history value written
 * was sealed to the inbox key (`anc3:i:`). At the unlock, those long-lived values
 * are opened with the inbox secret and sealed again under the history key
 * (`anc3:`), in place, and the WAL is truncated after the last batch so the inbox
 * forms' earlier pages go too (`secure_delete` overwrites the rows themselves).
 *
 * WHERE IT LOOKS. The three history columns in `HISTORY_COLUMNS`, each through its
 * partial index (migration 0319): no scan, and no owed table a writer could forget.
 * Queued rows that hold a kept delivery or a planned send (the delivery plane's
 * waiting rows, the outbox's own copies) are opened by their own pass in either form
 * and are NOT re-sealed here. They are not all short-lived: an outbox row is kept
 * SYNCED for 7 days (`SYNCED_RETENTION_MS`, the events-log horizon), so an own copy
 * written locked stays in the inbox form on that row until the boot's prune removes
 * it. What it holds is a body the message row holds too (re-sealed here); the inbox
 * form opens only with the inbox secret, under the history key, so nothing of it is
 * readable locked either way.
 *
 * A VALUE THAT DOES NOT OPEN (`HistoryValueError`: not an inbox seal of this account,
 * damaged) is a fact about that row, not about the drain: it is named once
 * (`atrest.drain_value_refused`, the table, column and row key, never the value), set
 * aside for the life of this process so neither it nor the columns after it are held
 * back, and left as it is (its readers say the same refusal by name). A later process
 * names it once again.
 *
 * NOTHING TO MOVE, NOTHING HELD. Every opening runs the drain, and almost every one finds
 * nothing: the device was unlocked the whole time nothing was written. So it first asks the READ
 * connection, in one statement over the three partial indexes, which columns hold an inbox value
 * it has not set aside (`inboxColumnsWaiting`). Only those columns take turns on the write lane;
 * with none, the drain takes no turn at all. (A drain that asked each column in a transaction of
 * its own queued three turns behind everything the return to the foreground had queued, and an
 * empty drain took seconds.) A value committed after that read was sealed while the vault was
 * open, so under the history key, or is the next opening's.
 *
 * ATOMIC PER BATCH, RESUMABLE. Each batch is one write-lane transaction of at most
 * `DRAIN_BATCH` values, each UPDATE guarded by the value it read (a writer that
 * changed the row meanwhile wins, and the row is read again by the next batch).
 * A drain killed or locked mid-way loses nothing: what is still `anc3:i:` opens
 * with the inbox secret for as long as the history key exists, and the next
 * trigger continues from the index. Single flight per vault. A lock mid-drain stops
 * it at the next batch by name (`HistoryLockedError` from the vault).
 */

import { AppState } from "react-native";

import { logger } from "@/infrastructure/logger";
import {
  HistoryKeyError,
  HistoryLockedError,
  HistoryValueError,
  INBOX_PREFIX,
  registeredHistoryVaults,
  findHistoryVault,
  forgetHistoryVault,
  lockAllHistoryVaults,
  type HistoryLockReason,
  type HistoryVault,
} from "@/data/crypto/v2/historyVault";
import { onDeviceLockEvents } from "@/infrastructure/keychain/historyKeyNative";
import {
  forgetHistoryKeySettleRoot,
  onHistoryKeyReadable,
  restartHistoryKeySettle,
  stopHistoryKeySettle,
} from "@/infrastructure/keychain/historyKeySettle";
import {
  deviceLockDeferred,
  noteDeviceUnlocked,
  historyMayOpenNow,
  historyOpenHeld,
  onLockHoldsReleased,
  noteHistoryOpening,
  onHistoryHeld,
  onHistoryHoldsReleased,
} from "./historyBackgroundHold";
import { endAppExcursion } from "@/infrastructure/lifecycle/appExcursion";
import { afterHistoryReopen } from "./historyReopenWork";
import type { SqlArg } from "./types";

/** The long-lived history columns, each with its key column (the partial indexes of 0319). */
export const HISTORY_COLUMNS = [
  { table: "messages", key: "message_id", column: "encrypted_content" },
  { table: "messages", key: "message_id", column: "held_content" },
  { table: "message_attachments", key: "attachment_id", column: "encryption_key" },
] as const;

/** Values re-sealed per transaction: well under a lane turn's bound at about 1 ms each. */
export const DRAIN_BATCH = 200;

/** The inbox range a partial index covers: every value that begins with `anc3:i:`. */
const INBOX_LOW = INBOX_PREFIX;
const INBOX_HIGH =
  INBOX_PREFIX.slice(0, -1) +
  String.fromCharCode(INBOX_PREFIX.charCodeAt(INBOX_PREFIX.length - 1) + 1);

/** What the drain needs of the database. */
export interface DrainDb {
  /** One read on the read connection: no turn on the write lane. */
  get<T>(sql: string, args?: readonly SqlArg[]): Promise<T | null>;
  runInTransaction<T>(fn: (tx: DrainTx) => Promise<T>): Promise<T>;
  checkpointTruncate(): Promise<unknown>;
}

export interface DrainTx {
  getAll<T>(sql: string, args?: readonly SqlArg[]): Promise<T[]>;
  execute(sql: string, args?: readonly SqlArg[]): Promise<{ changes?: number } | unknown>;
}

export type DrainOutcome =
  | { outcome: "drained"; values: number; batches: number; refused: number }
  | { outcome: "locked"; values: number; batches: number; refused: number };

const running = new WeakMap<HistoryVault, Promise<DrainOutcome>>();

/**
 * The values of a vault that did not open, by place and row key: stepped over by every
 * later batch of this process (the SELECT leaves them out), named once.
 */
const refusedValues = new WeakMap<HistoryVault, Map<string, Set<string>>>();

function refusedOf(vault: HistoryVault, place: string): Set<string> {
  let byPlace = refusedValues.get(vault);
  if (!byPlace) {
    byPlace = new Map();
    refusedValues.set(vault, byPlace);
  }
  let keys = byPlace.get(place);
  if (!keys) {
    keys = new Set();
    byPlace.set(place, keys);
  }
  return keys;
}

/** Re-seal every inbox value under the history key. Single flight per vault. */
export function drainHistory(db: DrainDb, vault: HistoryVault): Promise<DrainOutcome> {
  const inFlight = running.get(vault);
  if (inFlight) return inFlight;
  const run = drainAll(db, vault).finally(() => running.delete(vault));
  running.set(vault, run);
  return run;
}

type HistoryPlace = (typeof HISTORY_COLUMNS)[number];

/** The row keys of a place the drain set aside this process, and the clause that skips them. */
function skipClause(vault: HistoryVault, place: HistoryPlace): { sql: string; args: string[] } {
  const skipped = [...refusedOf(vault, `${place.table}.${place.column}`)];
  return {
    sql:
      skipped.length > 0 ? ` AND ${place.key} NOT IN (${skipped.map(() => "?").join(", ")})` : "",
    args: skipped,
  };
}

/**
 * The places that hold an inbox value the drain has not set aside: one statement on the read
 * connection, each column through its partial index (an EXISTS stops at the first entry).
 */
async function inboxColumnsWaiting(db: DrainDb, vault: HistoryVault): Promise<HistoryPlace[]> {
  const parts: string[] = [];
  const args: SqlArg[] = [];
  HISTORY_COLUMNS.forEach((place, i) => {
    const skip = skipClause(vault, place);
    parts.push(
      `EXISTS (SELECT 1 FROM ${place.table} WHERE ${place.column} >= ? AND ${place.column} < ?${skip.sql}) AS c${i}`,
    );
    args.push(INBOX_LOW, INBOX_HIGH, ...skip.args);
  });
  const row = await db.get<Record<string, number>>(`SELECT ${parts.join(", ")}`, args);
  return HISTORY_COLUMNS.filter((_, i) => Number(row?.[`c${i}`] ?? 0) !== 0);
}

async function drainAll(db: DrainDb, vault: HistoryVault): Promise<DrainOutcome> {
  const started = Date.now();
  let values = 0;
  let batches = 0;
  let refused = 0;
  // MUTATION: every column asked in a transaction of its own — an empty drain queues three turns.
  const waiting = await inboxColumnsWaiting(db, vault);
  for (const place of waiting) {
    for (;;) {
      let batch: BatchResult;
      try {
        batch = await db.runInTransaction(tx => drainBatch(tx, vault, place));
      } catch (err) {
        if (err instanceof HistoryLockedError) {
          logger.info("atrest.drain_locked", { values, batches });
          return { outcome: "locked", values, batches, refused };
        }
        throw err;
      }
      refused += batch.refused;
      if (batch.read === 0) break;
      values += batch.moved;
      batches += 1;
      if (batch.read < DRAIN_BATCH) break;
    }
  }
  if (values > 0) await db.checkpointTruncate();
  logger.info("atrest.drained", {
    values,
    batches,
    refused,
    columns: waiting.length,
    ms: Date.now() - started,
  });
  return { outcome: "drained", values, batches, refused };
}

interface BatchResult {
  /** Rows the batch read (a full batch asks for the next one). */
  read: number;
  /** Rows re-sealed. */
  moved: number;
  /** Rows set aside this batch: their value did not open. */
  refused: number;
}

async function drainBatch(
  tx: DrainTx,
  vault: HistoryVault,
  place: HistoryPlace,
): Promise<BatchResult> {
  const { table, key, column } = place;
  const setAside = refusedOf(vault, `${table}.${column}`);
  const skip = skipClause(vault, place);
  const rows = await tx.getAll<{ k: string; v: string }>(
    `SELECT ${key} AS k, ${column} AS v FROM ${table}
      WHERE ${column} >= ? AND ${column} < ?${skip.sql}
      LIMIT ${DRAIN_BATCH}`,
    [INBOX_LOW, INBOX_HIGH, ...skip.args],
  );
  let moved = 0;
  let refused = 0;
  for (const row of rows) {
    // Throws HistoryLockedError when the device locked mid-drain: the whole batch
    // rolls back and stays in the inbox form.
    let opened: Uint8Array;
    try {
      opened = vault.open(row.v, `${table}.${column}`);
    } catch (err) {
      if (!(err instanceof HistoryValueError)) throw err;
      setAside.add(row.k);
      refused += 1;
      logger.error("atrest.drain_value_refused", { table, column, key: row.k });
      continue;
    }
    let resealed: string;
    try {
      resealed = vault.seal(opened);
    } finally {
      opened.fill(0);
    }
    if (resealed.startsWith(INBOX_PREFIX)) throw new HistoryLockedError("the drain");
    await tx.execute(`UPDATE ${table} SET ${column} = ? WHERE ${key} = ? AND ${column} = ?`, [
      resealed,
      row.k,
      row.v,
    ]);
    moved += 1;
  }
  return { read: rows.length, moved, refused };
}

export interface HistoryVaultWiring {
  /** Hold the media key of the vault's account (the vault opened). */
  holdMediaKey: (mediaKey: Uint8Array) => void;
  /**
   * The account's media is locked (the vault closed): `background` while the app is only out of
   * the foreground (what needs the key waits for the reopening), `device` for a lock.
   */
  mediaLocked: (reason: HistoryLockReason) => void;
  /** The drain of this account's database. */
  drain: () => Promise<DrainOutcome>;
  /**
   * The history key itself failed at an unlock after the open: gone
   * (`atrest.history_key_lost`) or not the one that sealed the inbox secret
   * (`atrest.history_key_wrong`). The same refusal the open answers with: the
   * account is removed and added again (`DatabaseRefusedScreen`).
   */
  keyRefused: (err: HistoryKeyError) => void;
}

/** The refusal route of each wired vault (`unlockRegisteredVaults` reaches it). */
const keyRefusals = new WeakMap<HistoryVault, (err: HistoryKeyError) => void>();

/**
 * Wire an opened vault into the stack: the media key follows its state, every
 * transition to open runs the drain, and the device's lock events lock and unlock
 * every registered vault. Returns the unwire, which also forgets the vault.
 */
export function wireHistoryVault(vault: HistoryVault, wiring: HistoryVaultWiring): () => void {
  const drainNow = () =>
    wiring.drain().catch(err => {
      logger.error("atrest.drain_failed", { message: (err as Error)?.message ?? String(err) });
    });
  // After the screen's own reads at the opening (`historyReopenWork.ts`): nothing it re-seals is
  // unreadable meanwhile, an inbox value opens with the open vault.
  const runDrain = () => afterHistoryReopen("drain", () => vault.isOpen(), drainNow, "first");
  const offUnlocked = vault.onUnlocked(() => {
    // Open: the device is unlocked (the read is the fact), whether or not its event was heard.
    deviceLockedSinceUnlock = false;
    wiring.holdMediaKey(vault.mediaKey());
    runDrain();
  });
  const offLocked = vault.onLocked(reason => wiring.mediaLocked(reason));
  keyRefusals.set(vault, wiring.keyRefused);
  if (vault.isOpen()) {
    wiring.holdMediaKey(vault.mediaKey());
    runDrain();
  } else {
    wiring.mediaLocked(vault.isReopening() ? "background" : "device");
  }
  const offEvents = startDeviceLockEvents();
  // The app coming to the front is a trigger too (the device is unlocked then, or
  // the read says it is not): it covers an unlock whose event this process missed.
  const appState = AppState.addEventListener("change", state => {
    if (state === "active") unlockRegisteredVaults("app_active");
  });
  return () => {
    offUnlocked();
    offLocked();
    offEvents();
    appState.remove();
    keyRefusals.delete(vault);
    // Its own root is asked no more; another reader's (the picker's, the wallet's) still is.
    forgetHistoryKeySettleRoot(vault.rootId);
    forgetHistoryVault(vault.rootId);
  };
}

let lockEventUsers = 0;
let stopLockEvents: (() => void) | null = null;

/**
 * The device's lock and unlock, for every registered vault: a lock zeroes their
 * keys, an unlock reads them again (the read is the fact; the event is the trigger).
 * The app leaving the foreground closes them too (`closeForBackground`), unless work holds them
 * open in background time the OS granted (`historyBackgroundHold.ts`): the first hold taken behind
 * reads them again, the last let go closes them. The return to the front reads them again
 * (`wireHistoryVault`). One native subscription however many stacks are up.
 */
function startDeviceLockEvents(): () => void {
  lockEventUsers += 1;
  if (stopLockEvents === null) {
    const stopEvents = onDeviceLockEvents(
      () => {
        // A send the user started is still in flight: the vault stays open for it, in the
        // background time the OS grants, and the lock is carried out when it is done or its
        // bound is hit (`holdHistoryThroughLock`). Nothing in flight: at once. Already carried
        // out since the last unlock (the screen off, then the keyguard): nothing is open to hold.
        // MUTATION: asked again — every lock event of one locking starts a round of its own.
        if (!deviceLockedSinceUnlock && deviceLockDeferred()) {
          if (!deviceLockPending) logger.info("atrest.device_lock_held", {});
          deviceLockPending = true;
          return;
        }
        lockDeviceNow();
      },
      () => {
        // Unlocked before the sends were done: the lock that waited for them is moot, and so is
        // the hold it waited for (its round ends, so the next lock starts a window of its own).
        deviceLockPending = false;
        deviceLockedSinceUnlock = false;
        noteDeviceUnlocked();
        unlockRegisteredVaults("device_unlocked");
      },
    );
    const offLockHolds = onLockHoldsReleased(() => {
      if (!deviceLockPending) return;
      deviceLockPending = false;
      lockDeviceNow();
    });
    // A history key the Keystore held back at a read now handed over (`historyKeySettle.ts`).
    const offReadable = onHistoryKeyReadable(() => unlockRegisteredVaults(UNLOCK_SETTLE_TRIGGER));
    // Background, not inactive: an iPhone's Control Centre, notification shade, Face ID or
    // passcode prompt and system sheets leave the app inactive and in front.
    const appState = AppState.addEventListener("change", state => {
      if (state === "background") closeForBackground();
    });
    const offHeld = onHistoryHeld(() => {
      if (AppState.currentState === "background") unlockRegisteredVaults(BACKGROUND_HOLD_TRIGGER);
    });
    const offReleased = onHistoryHoldsReleased(() => {
      if (AppState.currentState === "background") closeNowForBackground();
    });
    stopLockEvents = () => {
      offLockHolds();
      stopEvents();
      offReadable();
      appState.remove();
      offHeld();
      offReleased();
    };
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    lockEventUsers -= 1;
    if (lockEventUsers === 0 && stopLockEvents) {
      stopLockEvents();
      stopLockEvents = null;
    }
  };
}

const BACKGROUND_HOLD_TRIGGER = "background_hold";

/** A device lock waiting for the sends in flight at it (`deviceLockDeferred`). */
let deviceLockPending = false;
/** The lock carried out, and no unlock heard since. */
let deviceLockedSinceUnlock = false;

/** The device locked: every vault closes, its keys zeroed and its text dropped. */
function lockDeviceNow(): void {
  deviceLockedSinceUnlock = true;
  stopHistoryKeySettle();
  lockAllHistoryVaults("device");
  // An excursion the app started ends with the lock: an unlock heard while the user is still in
  // the picker opens nothing behind (`appExcursion.ts`).
  endAppExcursion("device_locked");
  logger.info("atrest.device_locked", {});
}

/**
 * The app left the foreground: every vault closes, its keys zeroed, so none is in the memory of a
 * process the OS then suspends or freezes (it may lock the phone with no event this process
 * hears). After the other listeners of the same change (the outbox's drain at leaving takes its
 * hold in one), at once unless work holds the vault open; then the last hold let go closes it.
 * Coming back reads the key again (the read is the fact).
 */
function closeForBackground(): void {
  void Promise.resolve().then(() => {
    if (AppState.currentState !== "background") return;
    if (historyOpenHeld()) {
      logger.info("atrest.background_close_held", {});
      return;
    }
    closeNowForBackground();
  });
}

function closeNowForBackground(): void {
  stopHistoryKeySettle();
  lockAllHistoryVaults("background");
  logger.info("atrest.background_locked", {});
}

const UNLOCK_SETTLE_TRIGGER = "unlock_settling";
const UNAVAILABLE_RETRY_TRIGGER = "unavailable_retry";
const UNAVAILABLE_SLOW_TRIGGER = "unavailable_slow";

/**
 * A read the OS refused for a reason that is neither the lock nor a gone or wrong key
 * (`atrest.history_key_unavailable`) is asked again after these waits; past them the vault is
 * said locked (`confirmLocked`: what waited for it ends, and the screens say locked) and the
 * failure is an ERROR with its cause. The next trigger asks again from the first wait; until one
 * comes, the vault is asked again every `UNAVAILABLE_SLOW_MS` while the app is in front, so a
 * person who stays in the app is not left with a closed history.
 */
export const UNAVAILABLE_RETRY_MS: readonly number[] = [500, 2_000, 5_000];
export const UNAVAILABLE_SLOW_MS = 30_000;
const unavailableRetries = new WeakMap<HistoryVault, number>();
const retryTimers = new WeakMap<HistoryVault, ReturnType<typeof setTimeout>>();

/**
 * Ask every registered vault to open (an unlock event, the app coming to the
 * front). A vault that answers "locked" stays closed until the next trigger; one that answers
 * "pending" is asked again shortly (`historyKeySettle.ts`), and its opening is the signal
 * everything that waits for the unlock hears (`HISTORY_UNLOCKED`, `onHistoryVaultUnlocked`). A
 * key that is gone or wrong is the account's refusal, routed where the open routes it
 * (`keyRefused`); a key the OS did not hand over for another reason is asked again a few times
 * (`UNAVAILABLE_RETRY_MS`).
 */
export function unlockRegisteredVaults(trigger: string): void {
  // Behind, nothing is opened unless work holds the vault open in granted time: the app's return
  // reads the key (`app_active`). A device unlocked while the app is not in front, or a settle
  // answer that lands then, leaves the vaults closed.
  // Every trigger believes the device unlocked: a closed vault is only reopening until its read
  // answers, so the return never shows "locked" for the moment of the read.
  for (const vault of registeredHistoryVaults()) vault.markReopening();
  if (!historyMayOpenNow()) {
    logger.info("atrest.vault_unlock_deferred", { trigger });
    return;
  }
  // A new trigger asks now: the waits start again from the shortest.
  if (trigger !== UNLOCK_SETTLE_TRIGGER) restartHistoryKeySettle();
  noteHistoryOpening(
    Promise.all(registeredHistoryVaults().map(vault => unlockVault(vault, trigger))),
  );
}

function unlockVault(vault: HistoryVault, trigger: string): Promise<unknown> {
  if (vault.isOpen()) return Promise.resolve();
  if (trigger !== UNAVAILABLE_RETRY_TRIGGER && trigger !== UNAVAILABLE_SLOW_TRIGGER) {
    // A new trigger starts the retries again.
    unavailableRetries.delete(vault);
    clearTimeout(retryTimers.get(vault));
    retryTimers.delete(vault);
  }
  return vault.unlock().then(
    outcome => {
      if (outcome === "open") unavailableRetries.delete(vault);
      logger.info("atrest.vault_unlock", { trigger, outcome });
    },
    err => {
      // The slow repeat already said its ERROR once (`atrest.vault_reopen_failed`).
      const level = trigger === UNAVAILABLE_SLOW_TRIGGER ? "warn" : "error";
      logger[level]("atrest.vault_unlock_failed", {
        trigger,
        code: err instanceof HistoryKeyError ? err.code : null,
        message: (err as Error)?.message ?? String(err),
      });
      if (!(err instanceof HistoryKeyError)) return;
      if (err.code === "atrest.history_key_unavailable") {
        if (trigger === UNAVAILABLE_SLOW_TRIGGER) askSlowly(vault);
        else retryUnavailable(vault, err);
        return;
      }
      const refuse = keyRefusals.get(vault);
      // A vault registered and never wired (no stack on it): said by name, never dropped.
      if (refuse) refuse(err);
      else logger.error("atrest.vault_refusal_unrouted", { trigger, code: err.code });
    },
  );
}

function retryUnavailable(vault: HistoryVault, err: HistoryKeyError): void {
  const tries = unavailableRetries.get(vault) ?? 0;
  if (tries >= UNAVAILABLE_RETRY_MS.length) {
    unavailableRetries.delete(vault);
    logger.error("atrest.vault_reopen_failed", { tries, message: err.message });
    vault.confirmLocked();
    askSlowly(vault);
    return;
  }
  unavailableRetries.set(vault, tries + 1);
  retryTimers.set(
    vault,
    setTimeout(() => {
      retryTimers.delete(vault);
      if (findHistoryVault(vault.rootId) !== vault || !historyMayOpenNow()) return;
      unlockVault(vault, UNAVAILABLE_RETRY_TRIGGER);
    }, UNAVAILABLE_RETRY_MS[tries]),
  );
}

/** Past the retries: asked again every `UNAVAILABLE_SLOW_MS`, only while the app is in front. */
function askSlowly(vault: HistoryVault): void {
  retryTimers.set(
    vault,
    setTimeout(() => {
      retryTimers.delete(vault);
      if (findHistoryVault(vault.rootId) !== vault || vault.isOpen()) return;
      // Behind, the return's own trigger asks again.
      if (AppState.currentState !== "active") return;
      unlockVault(vault, UNAVAILABLE_SLOW_TRIGGER);
    }, UNAVAILABLE_SLOW_MS),
  );
}
