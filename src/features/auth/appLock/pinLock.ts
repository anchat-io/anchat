/**
 * pinLock — per-account (rootId) PIN secret + verification.
 *
 * SECURITY CONTRACT (per project rules — no plaintext, no fallback-swallow):
 *  - The PIN is NEVER stored in plaintext and NEVER in the phone store. What
 *    SecureStore keeps is a record `{ v: 2, kdf: "argon2id", m, t, p, salt, tag,
 *    kind, key }` (+ `length` for the unlock PIN): `k = Argon2id(PIN, salt)`
 *    (64 MiB, 3 passes, 1 lane, in the native core on a worker thread), and
 *    `tag` is k bound to a key in this phone's secure hardware (pinHardware.ts:
 *    the Keystore's HMAC on Android, the Secure Enclave's ECDH on iOS). A copied
 *    record is useless without that key, however small the PIN space.
 *  - The check recomputes the tag and compares it constant-time.
 *  - A record of the old shape (PBKDF2, no `v`) is refused by name,
 *    `PinRecordOutdatedError` (`pin.record_outdated`); the PIN is set again.
 *    Nothing is migrated: this build starts on a reset devnet.
 *  - The fail counter is in SecureStore (kill-proof): killing the app cannot
 *    reset it, so brute force can't be reset by force-quitting. On the phone,
 *    it is what bounds the guesses at the hardware key.
 *  - An escalating lockout slows online guessing; a wrong PIN never silently
 *    passes.
 *  - This module SIGNALS the outcome (ok | fail | lockedOut | duress(action) |
 *    destruct(action)); it NEVER runs the side-effect (wipe / vanish / nav).
 *    The auth context executes the action. Crypto/state stays separate from
 *    navigation/destruction.
 *
 * Duress + failed-attempts destruct ACTIONS come from appLockSettings (config);
 * the duress PIN's own record lives here (it's a secret), with a hardware key of
 * its own.
 */

import * as SecureStore from "expo-secure-store";
import { secureStoreSetItem } from "@/infrastructure/keychain/secureStoreWrite";
import { Buffer } from "buffer";
import { randomBytes } from "@/data/crypto";
import { argon2id } from "@/data/crypto/core";
import { logger } from "@/infrastructure/logger";
import { teardownLog } from "@/infrastructure/logger/teardownLog";
import { getAppLockSettings } from "./appLockSettings";
import { AppLockStoreCorruptError, PinRecordOutdatedError } from "./appLockErrors";
import { safeRootId } from "./lockKeys";
import { owePinKeyDelete } from "./lockPendingList";
import {
  heldKeyIds,
  isPinKeyId,
  pinHardware,
  pinKeyAlias,
  type PinHardware,
  type PinKind,
} from "./pinHardware";
import type { AppLockSettings, DestructAction, PinLength, PinVerifyResult } from "./types";

// Argon2id, the parameters of a NEW record (a record is checked with its own,
// so retuning these never breaks a PIN). It runs in the core on its own thread:
// the JS thread only awaits, and the pad shows its busy state meanwhile.
// 64 MiB / 3 passes / 1 lane is RFC 9106's second recommendation; the hardware
// binding, not the KDF, is what stops an offline search of 10^4 / 10^6 PINs.
export const PIN_KDF = { m: 65_536, t: 3, p: 1 } as const;
const ARGON2_VERSION = 0x13;
const SALT_BYTES = 16;
const TAG_BYTES = 32;
const KEY_ID_BYTES = 8;

// Store the PIN secrets so they never ride iCloud Keychain sync / device backups
// (THIS_DEVICE_ONLY) and are only readable while the device is unlocked. No UX
// cost (no extra prompt); applies to NEW writes, so a re-set adopts it.
const KC_OPTS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

// Escalating lockout: after every LOCKOUT_EVERY consecutive wrong PINs, lock for
// the next delay in LOCKOUT_DELAYS_MS (capped at the last entry). Independent of
// the opt-in failed-attempts destruct, and armed whether or not it fires: a
// destruct that cannot run yet (a Vanish with no connection) wipes nothing, and
// a threshold that stopped the lockout would leave unlimited guesses on exactly
// the phone that asked to be wiped.
const LOCKOUT_EVERY = 5;
const LOCKOUT_DELAYS_MS = [30_000, 120_000, 600_000, 1_800_000];

/** A PIN record as this build writes it. `length` is the unlock PIN's only. */
export interface PinRecord {
  v: 2;
  kdf: "argon2id";
  m: number;
  t: number;
  p: number;
  /** 16 bytes, hex. */
  salt: string;
  /** 32 bytes, hex: the hardware-bound tag. */
  tag: string;
  kind: PinKind;
  /** The generation of the hardware key the tag was made under (pinHardware.ts). */
  key: string;
  length?: PinLength;
}
interface FailState {
  attempts: number;
  lockedUntil: number; // epoch ms; 0 = not locked
}

const pinKey = (r: string) => `applock.pin.${safeRootId(r)}`;
const duressKey = (r: string) => `applock.duress.${safeRootId(r)}`;
const failKey = (r: string) => `applock.pinfail.${safeRootId(r)}`;
const recordKey = (kind: PinKind, r: string) => (kind === "unlock" ? pinKey(r) : duressKey(r));

function toHex(b: Uint8Array): string {
  return Buffer.from(b).toString("hex");
}
function fromHex(h: string): Uint8Array {
  return new Uint8Array(Buffer.from(h, "hex"));
}
function pinBytes(pin: string): Uint8Array {
  return new Uint8Array(Buffer.from(pin, "utf8"));
}

/** Constant-time byte-array equality (no early return on first mismatch). */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// The hardware binding of this platform. A spec hands in a fake one
// (`__setPinHardwareForTests`); nothing else ever changes it.
let hardware: PinHardware | null = null;
function hw(): PinHardware {
  hardware ??= pinHardware();
  return hardware;
}
/** Test-only: the binding the PIN check uses (null: this platform's). */
export function __setPinHardwareForTests(binding: PinHardware | null): void {
  hardware = binding;
}

const isHex = (v: unknown, bytes: number): v is string =>
  typeof v === "string" && v.length === bytes * 2 && /^[0-9a-f]+$/.test(v);
const isPositiveInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v > 0;

/**
 * The stored record of `kind`, or null when there is none. Throws
 * `PinRecordOutdatedError` for the shape before the hardware binding, and
 * `AppLockStoreCorruptError` for anything this app did not write.
 * A store that will not read throws its own error.
 */
async function readRecord(rootId: string, kind: PinKind): Promise<PinRecord | null> {
  const raw = await SecureStore.getItemAsync(recordKey(kind, rootId));
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    // The store answered with something we did not write: permanent, not a
    // read that can be repeated (appLockErrors.ts).
    throw new AppLockStoreCorruptError("pin", rootId, `not JSON (${String(err)})`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AppLockStoreCorruptError("pin", rootId, "not an object");
  }
  const r = parsed as Record<string, unknown>;
  // Every record before the hardware binding: `{ saltHex, hashHex, iterations }`
  // (+ `length`), PBKDF2-SHA256, no version.
  if (r.v === undefined && "saltHex" in r && "hashHex" in r) {
    throw new PinRecordOutdatedError(kind, rootId);
  }
  const ok =
    r.v === 2 &&
    r.kdf === "argon2id" &&
    isPositiveInt(r.m) &&
    isPositiveInt(r.t) &&
    isPositiveInt(r.p) &&
    isHex(r.salt, SALT_BYTES) &&
    isHex(r.tag, TAG_BYTES) &&
    r.kind === kind &&
    isPinKeyId(r.key) &&
    (kind === "unlock" ? r.length === 4 || r.length === 6 : r.length === undefined);
  if (!ok) throw new AppLockStoreCorruptError("pin", rootId, `not a v2 ${kind} PIN record`);
  return r as unknown as PinRecord;
}

/** k = Argon2id(PIN, salt), in the core, off the JS thread. */
function deriveKey(pin: string, salt: Uint8Array, kdf: { m: number; t: number; p: number }) {
  return argon2id(pinBytes(pin), salt, {
    memoryKib: kdf.m,
    passes: kdf.t,
    lanes: kdf.p,
    version: ARGON2_VERSION,
    tagLength: 32,
  });
}

/** Does `pin` reproduce the record's tag? A hardware or KDF failure throws (it is not "no"). */
async function matches(rootId: string, rec: PinRecord, pin: string): Promise<boolean> {
  const k = await deriveKey(pin, fromHex(rec.salt), rec);
  const tag = await hw().tag(pinKeyAlias(rec.kind, rootId, rec.key), k, rootId, rec.kind);
  return timingSafeEqual(tag, fromHex(rec.tag));
}

/**
 * Write a new record of `kind` for `pin` under a NEW hardware key, then remove
 * the keys it superseded. The order is the crash safety: until the record is
 * written the old record and its key still check the old PIN; once it is, the
 * new one does. A superseded key whose delete fails is named by no record, so it
 * checks nothing; its delete is owed on the App Lock's pending list
 * (lockPendingList.ts) and finished at the next lock resolve
 * (`finishPendingLockClears`), as a kept clear is.
 */
async function writeRecord(
  rootId: string,
  kind: PinKind,
  pin: string,
  length: PinLength | undefined,
): Promise<void> {
  // The key the record being replaced names, read before it is overwritten: the
  // one superseded key known even if the hardware cannot list its keys.
  const previous = keyIdOf(await SecureStore.getItemAsync(recordKey(kind, rootId)));
  const salt = await randomBytes(SALT_BYTES);
  const keyId = toHex(await randomBytes(KEY_ID_BYTES));
  const k = await deriveKey(pin, salt, PIN_KDF);
  const alias = pinKeyAlias(kind, rootId, keyId);
  await hw().create(alias);
  const tag = await hw().tag(alias, k, rootId, kind);
  const record: PinRecord = {
    v: 2,
    kdf: "argon2id",
    ...PIN_KDF,
    salt: toHex(salt),
    tag: toHex(tag),
    kind,
    key: keyId,
    ...(length === undefined ? {} : { length }),
  };
  await secureStoreSetItem(recordKey(kind, rootId), JSON.stringify(record), KC_OPTS);
  // The PIN that was set IS set (its record is written), so nothing after this
  // line fails the set (and nothing here speaks outside a development build: a
  // line about the duress PIN's key says there is one, teardownLog.ts): a superseded key that will not go is said by name and
  // owed on the pending list. If even that cannot be written (a store refusing,
  // a damaged list), that is said by name too: the key, named by no record,
  // checks nothing, and the next set or clear lists and removes it.
  for (const alias of await removeSuperseded(rootId, kind, keyId, previous)) {
    teardownLog.error("appLock.pin_superseded_key_kept", undefined, { kind });
    let owed: "changed" | "damaged";
    try {
      owed = await owePinKeyDelete(alias);
    } catch (err) {
      teardownLog.error("appLock.pin_superseded_key_not_owed", err, { kind });
      continue;
    }
    if (owed === "damaged") {
      teardownLog.error("appLock.pin_superseded_key_not_owed", undefined, {
        kind,
        why: "pending_list_damaged",
      });
    }
  }
}

/** The key id a stored record names, or null when it names none (absent, old shape, not ours). */
function keyIdOf(raw: string | null): string | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null; // not a record of ours: it names no key
  }
  const key = (parsed as { key?: unknown } | null)?.key;
  return isPinKeyId(key) ? key : null;
}

/**
 * Remove the keys of this account and kind that `keep` superseded: every one
 * the hardware lists, and `previous` (the replaced record's) even when it cannot
 * list them. Answers the aliases that would not go.
 */
async function removeSuperseded(
  rootId: string,
  kind: PinKind,
  keep: string,
  previous: string | null,
): Promise<string[]> {
  let ids: string[];
  try {
    ids = heldKeyIds(await hw().list(), kind, rootId);
  } catch (err) {
    teardownLog.error("appLock.pin_keys_unlisted", err, { kind });
    ids = [];
  }
  if (previous !== null && !ids.includes(previous)) ids.push(previous);
  const kept: string[] = [];
  for (const id of ids) {
    if (id === keep) continue;
    const alias = pinKeyAlias(kind, rootId, id);
    try {
      await hw().remove(alias);
    } catch (err) {
      teardownLog.error("appLock.pin_key_delete_failed", err, { kind });
      kept.push(alias);
    }
  }
  return kept;
}

/**
 * Delete a superseded PIN hardware key (a pending-list entry,
 * clearAppLockState.ts). One that is not there is already deleted. Throws when
 * it will not go, so the entry stays owed.
 */
export function removeSupersededPinKey(alias: string): Promise<void> {
  return hw().remove(alias);
}

/** Remove every hardware key of this account and kind, but `keep`. Throws when one will not go. */
async function removeKeys(rootId: string, kind: PinKind, keep: string | null): Promise<void> {
  const ids = heldKeyIds(await hw().list(), kind, rootId);
  for (const id of ids) {
    if (id !== keep) await hw().remove(pinKeyAlias(kind, rootId, id));
  }
}

/**
 * The wrong-attempt counter and its lockout. Zero attempts ONLY when no counter
 * is stored. A counter that cannot be read is not zero: reading it as a fresh one
 * would reset the lockout (and the failed-attempts destruct) for as long as the
 * read can be made to fail, i.e. unlimited guesses. So an IO failure
 * throws, and a record this app did not write throws `AppLockStoreCorruptError`;
 * `verifyPin` then accepts no attempt at all (not even the right PIN), writes
 * nothing, and the lock screen says the check could not run
 * (`verifyPinOrUnreadable`). The PIN pad's "Forgot PIN?" stays the way out of a
 * damaged counter: it erases the account from the device, it never unlocks.
 *
 * Every shape this app ever wrote is `{ attempts, lockedUntil }` with both
 * numbers (the threshold write is `lockedUntil: 0`); `lockedUntil` absent is read
 * as "not locked", which is what the original reader did.
 */
async function readFail(rootId: string): Promise<FailState> {
  const raw = await SecureStore.getItemAsync(failKey(rootId));
  if (!raw) return { attempts: 0, lockedUntil: 0 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new AppLockStoreCorruptError("pin", rootId, `fail counter is not JSON (${String(err)})`);
  }
  const p = parsed as { attempts?: unknown; lockedUntil?: unknown } | null;
  const isCount = (v: unknown): v is number =>
    typeof v === "number" && Number.isFinite(v) && v >= 0;
  if (
    p === null ||
    typeof p !== "object" ||
    !isCount(p.attempts) ||
    (p.lockedUntil !== undefined && !isCount(p.lockedUntil))
  ) {
    throw new AppLockStoreCorruptError(
      "pin",
      rootId,
      "fail counter is not { attempts, lockedUntil }",
    );
  }
  return { attempts: p.attempts, lockedUntil: p.lockedUntil ?? 0 };
}
async function writeFail(rootId: string, state: FailState): Promise<void> {
  await secureStoreSetItem(failKey(rootId), JSON.stringify(state), KC_OPTS);
}
async function resetFail(rootId: string): Promise<void> {
  await SecureStore.deleteItemAsync(failKey(rootId));
}

// ── Public API ──────────────────────────────────────────────────────────────

/**
 * Set (or replace) the PIN for an account, under a new hardware key. Resets the
 * fail counter. Throws `PinHardwareUnavailableError` on a phone whose secure
 * hardware cannot hold the key: no PIN is set then, and none in software.
 */
export async function setPin(rootId: string, pin: string, length: PinLength): Promise<void> {
  await writeRecord(rootId, "unlock", pin, length);
  await resetFail(rootId);
  logger.info("appLock.pin_set", { length });
}

/**
 * The stored PIN's length, or null when NO PIN is stored. A store that cannot be
 * read throws: null used to mean both, and the lock screen drew a
 * four-digit pad for a six-digit PIN that merely could not be read. A record of
 * the old shape throws `PinRecordOutdatedError`.
 */
export async function getPinLength(rootId: string): Promise<PinLength | null> {
  const rec = await readRecord(rootId, "unlock");
  return rec ? (rec.length as PinLength) : null;
}

/**
 * Remove the PIN, the duress PIN, their hardware keys and the fail counter for
 * an account. Throws when any of them will not go (the teardown keeps its clear
 * pending and retries; clearAppLockState.ts).
 */
export async function clearPin(rootId: string): Promise<void> {
  await SecureStore.deleteItemAsync(pinKey(rootId));
  await SecureStore.deleteItemAsync(duressKey(rootId));
  await resetFail(rootId);
  await removeKeys(rootId, "unlock", null);
  await removeKeys(rootId, "duress", null);
}

/** Set the duress PIN (must differ from the main PIN — enforced by the caller). */
export async function setDuressPin(rootId: string, pin: string): Promise<void> {
  await writeRecord(rootId, "duress", pin, undefined);
}

/** Remove the duress PIN and its hardware key. */
export async function clearDuressPin(rootId: string): Promise<void> {
  await SecureStore.deleteItemAsync(duressKey(rootId));
  await removeKeys(rootId, "duress", null);
}

/**
 * True when the entered PIN equals the MAIN PIN (used to gate Change-PIN and
 * duress-set, where we need a plain match with no fail/lockout side-effects).
 * False when no PIN is stored. A check that cannot run THROWS: it is not "no
 * match" (the duress set would otherwise accept the real PIN as a duress PIN).
 */
export async function matchesMainPin(rootId: string, pin: string): Promise<boolean> {
  const rec = await readRecord(rootId, "unlock");
  if (!rec) return false;
  return matches(rootId, rec, pin);
}

/**
 * One more wrong attempt, persisted with its lockout — the same for a wrong
 * PIN, a duress PIN and a wrong PIN past the destruct threshold. Written BEFORE
 * anything else is read: a settings read that then fails must not hand out a
 * free guess.
 */
async function bumpFail(
  rootId: string,
  previous: number,
  now: number,
): Promise<{ attempts: number; retryAt: number | null }> {
  const attempts = previous + 1;
  const lockedUntil = attempts % LOCKOUT_EVERY === 0 ? now + lockoutFor(attempts) : 0;
  await writeFail(rootId, { attempts, lockedUntil });
  // The lockout this attempt started is reported as written, so the screen shows
  // it at once without a second read. null = this attempt started none.
  return { attempts, retryAt: lockedUntil === 0 ? null : lockedUntil };
}

/** Attempts left before the fails-destruct fires (null when that trigger is off). */
function remainingAfter(attempts: number, settings: AppLockSettings): number | null {
  return settings.destruct.onFails.enabled
    ? Math.max(0, settings.destruct.onFails.after - attempts)
    : null;
}

function lockoutFor(attempts: number): number {
  const block = Math.floor(attempts / LOCKOUT_EVERY) - 1; // 5→0, 10→1, …
  const idx = Math.min(block, LOCKOUT_DELAYS_MS.length - 1);
  return LOCKOUT_DELAYS_MS[Math.max(0, idx)];
}

// One entry at a time per account. verifyPin is read-count-write on a
// counter held in the Keychain: two entries running together both read attempts n
// and both write n+1, so one guess is never counted. The chain is per rootId, so
// accounts never wait on each other, and a failed entry never blocks the next.
const verifyChains = new Map<string, Promise<unknown>>();

/**
 * How long a CALLER waits for its PIN check. A Keychain call that never settles
 * would otherwise queue every later entry behind it for good (a spinner nobody can
 * leave). The wait is the caller's only: the chain itself keeps waiting for the
 * real settle, because letting the next entry run alongside a read-count-write
 * that is still in flight is exactly the lost count the chain exists to prevent.
 */
const PIN_CHECK_CALLER_WAIT_MS = 15_000;

/** The caller stopped waiting; the check itself is still running, and counts when it does. */
export class PinCheckTimeoutError extends Error {
  constructor(waitedMs: number) {
    super(`the PIN check did not finish in ${waitedMs} ms`);
    this.name = "PinCheckTimeoutError";
  }
}

function boundCallerWait<T>(run: Promise<T>, waitMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new PinCheckTimeoutError(waitMs)), waitMs);
    run.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      err => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Verify a PIN entry. `now` is injectable for tests. Enforces lockout FIRST,
 * then counts the attempt, then compares the main PIN, then the duress PIN, with
 * a wrong-PIN destruct signal when the opt-in failed-attempts threshold is
 * reached. Entries for one account run one after the other; a caller waits at
 * most `callerWaitMs` (PinCheckTimeoutError) without letting the next one skip
 * ahead.
 */
export function verifyPin(
  rootId: string,
  pin: string,
  now?: number,
  callerWaitMs: number = PIN_CHECK_CALLER_WAIT_MS,
): Promise<PinVerifyResult> {
  return inAccountChain(rootId, () => verifyPinOnce(rootId, pin, now ?? Date.now()), callerWaitMs);
}

/**
 * Run `task` after every earlier entry for this account has settled. Shared by
 * the PIN check and by the lock screen's lockout read, so a read never answers
 * from before an entry that is still being counted.
 */
function inAccountChain<T>(
  rootId: string,
  task: () => Promise<T>,
  callerWaitMs: number,
): Promise<T> {
  const previous = verifyChains.get(rootId) ?? Promise.resolve();
  const run = previous.then(task);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  verifyChains.set(rootId, settled);
  void settled.then(() => {
    if (verifyChains.get(rootId) === settled) verifyChains.delete(rootId);
  });
  return boundCallerWait(run, callerWaitMs);
}

/**
 * The lockout running on this account right now: the instant (epoch ms) it ends,
 * or null when none is running. For the lock screen, which shows it from the
 * moment it mounts instead of waiting for a full PIN to be typed. Reads only; the
 * enforcement stays in `verifyPin`, which refuses an entry inside the window
 * whatever the screen shows. A counter that cannot be read throws (it is NOT
 * "no lockout"), the same as `verifyPin`.
 */
export function readPinLockout(
  rootId: string,
  now?: number,
  callerWaitMs: number = PIN_CHECK_CALLER_WAIT_MS,
): Promise<number | null> {
  return inAccountChain(
    rootId,
    async () => {
      const { lockedUntil } = await readFail(rootId);
      return lockedUntil > (now ?? Date.now()) ? lockedUntil : null;
    },
    callerWaitMs,
  );
}

async function verifyPinOnce(rootId: string, pin: string, now: number): Promise<PinVerifyResult> {
  const fail = await readFail(rootId);

  // 1. Enforce an active lockout window before touching the PIN.
  if (fail.lockedUntil && now < fail.lockedUntil) {
    return { kind: "lockedOut", retryAt: fail.lockedUntil };
  }

  // A record of the old shape or one that is not ours throws here, before any
  // attempt is counted: it is not a wrong PIN, and nothing is compared.
  const rec = await readRecord(rootId, "unlock");
  if (!rec) {
    // No PIN set — verify should not have been called. Surface as a fail rather
    // than a silent pass (never let a missing secret unlock).
    return { kind: "fail", attempts: fail.attempts, remaining: null, retryAt: null };
  }

  // 2. The attempt is counted, with its lockout, BEFORE anything is derived or
  // compared. If the counter cannot be written the PIN is not compared at all
  // (the write's throw is the caller's "the check could not run"): a counter that
  // cannot be written must not leave a PIN oracle that answers without counting. A match gives the attempt back (resetFail).
  const { attempts, retryAt } = await bumpFail(rootId, fail.attempts, now);

  // 3. Main PIN — the hardware-bound tag, compared constant-time.
  if (await matches(rootId, rec, pin)) {
    await resetFail(rootId);
    return { kind: "ok" };
  }

  // The settings are read only now. If that read throws, the caller is told the
  // check could not finish (never "wrong PIN"), and the wrong PIN has still cost
  // its attempt.
  const settings = await getAppLockSettings(rootId);
  const counted = { attempts, remaining: remainingAfter(attempts, settings), retryAt };

  // 4. Duress PIN — an attacker-facing "success" that signals the duress action.
  if (settings.destruct.duress.enabled) {
    const drec = await readRecord(rootId, "duress");
    if (drec) {
      if (await matches(rootId, drec, pin)) {
        // Counted exactly like a wrong PIN. When the action runs, the wipe
        // takes the counter with everything else; when it cannot run yet (a
        // Vanish with no connection), the screen shows a wrong PIN — and the
        // count it shows must be the one a wrong PIN would have left.
        const reachedThreshold =
          settings.destruct.onFails.enabled && counted.attempts >= settings.destruct.onFails.after;
        return {
          kind: "duress",
          action: settings.destruct.duress.action,
          ...counted,
          thresholdAction: reachedThreshold ? settings.destruct.onFails.action : null,
        };
      }
    }
  }

  // 5. Wrong PIN — already incremented and persisted above (kill-proof).
  if (settings.destruct.onFails.enabled && counted.attempts >= settings.destruct.onFails.after) {
    // Threshold reached → signal the wipe. The count (and any lockout) is
    // already persisted, so a kill before the context executes doesn't reset
    // it (the next open re-signals).
    return { kind: "destruct", action: settings.destruct.onFails.action, ...counted };
  }
  return { kind: "fail", ...counted };
}

// ── A PIN of the old shape, set again from the recovery phrase ────────────────

/**
 * What setting a new PIN over a PIN record of the old shape came to. The phrase is the proof, never the old record: it stays refused
 * (`pin.record_outdated`) and is only overwritten.
 */
export type OutdatedPinReset =
  | { kind: "set" }
  /** The stored record is not of the old shape (none, or a v2 one): nothing is reset. */
  | { kind: "not_outdated" }
  | { kind: "lockedOut"; retryAt: number }
  /** The words are a recovery phrase, not this account's: counted as a wrong PIN is. */
  | { kind: "wrong_phrase"; attempts: number; remaining: number | null; retryAt: number | null }
  /** A wrong phrase reached the failed-attempts threshold: as a wrong PIN there, the wipe. */
  | {
      kind: "destruct";
      action: DestructAction;
      attempts: number;
      remaining: number | null;
      retryAt: number | null;
    };

/**
 * Set a new PIN for an account whose PIN record is of the old shape, once
 * `proveOwner` (the recovery phrase checked against the stored seed,
 * `SeedStorage.seedMatchesStored`) says the owner is here.
 *
 * A wrong phrase is counted EXACTLY as a wrong PIN: the same kill-proof counter,
 * the running lockout enforced first, the attempt counted before the proof is
 * asked, the same lockout steps and the same failed-attempts destruct. The phrase
 * is a better guess than a PIN for nobody, and a second door with its own count
 * would double the guesses the lock allows. A right phrase writes the v2 record
 * (`setPin`'s write, a new hardware key) and resets the counter. A duress PIN of
 * the old shape cannot be checked either and is removed (`appLock.duress_pin_
 * outdated_cleared`): left, every wrong PIN after the reset would stop on it.
 * Runs in the account's entry chain, like `verifyPin`.
 */
export function resetOutdatedPin(
  rootId: string,
  proveOwner: () => Promise<boolean>,
  pin: string,
  length: PinLength,
  now?: number,
  callerWaitMs: number = PIN_CHECK_CALLER_WAIT_MS,
): Promise<OutdatedPinReset> {
  return inAccountChain(
    rootId,
    () => resetOutdatedPinOnce(rootId, proveOwner, pin, length, now ?? Date.now()),
    callerWaitMs,
  );
}

/** Whether the stored `kind` record is of the old shape; any other read failure throws. */
async function isOutdated(rootId: string, kind: PinKind): Promise<boolean> {
  try {
    await readRecord(rootId, kind);
    return false;
  } catch (err) {
    if (err instanceof PinRecordOutdatedError) return true;
    throw err;
  }
}

async function resetOutdatedPinOnce(
  rootId: string,
  proveOwner: () => Promise<boolean>,
  pin: string,
  length: PinLength,
  now: number,
): Promise<OutdatedPinReset> {
  const fail = await readFail(rootId);
  if (fail.lockedUntil && now < fail.lockedUntil) {
    return { kind: "lockedOut", retryAt: fail.lockedUntil };
  }
  if (!(await isOutdated(rootId, "unlock"))) return { kind: "not_outdated" };

  // Counted before the proof is asked, as a PIN entry is (verifyPinOnce).
  const { attempts, retryAt } = await bumpFail(rootId, fail.attempts, now);
  if (await proveOwner()) {
    await writeRecord(rootId, "unlock", pin, length);
    if (await isOutdated(rootId, "duress")) {
      await clearDuressPin(rootId);
      logger.info("appLock.duress_pin_outdated_cleared");
    }
    await resetFail(rootId);
    logger.info("appLock.pin_reset_from_phrase", { length });
    return { kind: "set" };
  }
  const settings = await getAppLockSettings(rootId);
  const counted = { attempts, remaining: remainingAfter(attempts, settings), retryAt };
  logger.warn("appLock.pin_reset_wrong_phrase", { attempts });
  if (settings.destruct.onFails.enabled && attempts >= settings.destruct.onFails.after) {
    return { kind: "destruct", action: settings.destruct.onFails.action, ...counted };
  }
  return { kind: "wrong_phrase", ...counted };
}
