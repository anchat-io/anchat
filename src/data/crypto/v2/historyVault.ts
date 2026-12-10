/**
 * The history key: what the phone keeps of its history is readable only while the
 * phone is unlocked.
 *
 * TWO TIERS OF KEYS. The wrap key (`secretStore.ts`) is readable after the first
 * unlock since boot: a locked phone must open a deposit, ack its mailbox, refill its
 * prekeys and ring, and the database's key derives from it. Before this, the same
 * key also sealed every body the phone keeps, so a locked phone in the hands of a
 * tool that reads the Keychain / Keystore gave up the whole history. Now the
 * history has a key of its own, H: 32 random bytes per account root, held by the
 * device-key module where the OS releases it only while the device is unlocked
 * (iOS `WhenUnlockedThisDeviceOnly`; Android a Keystore key with
 * `setUnlockedDeviceRequired`, StrongBox or the TEE). H is held in memory between
 * an unlock and the next lock, and dropped at the lock.
 *
 * THE INBOX. What arrives while the phone is locked must still be stored, sealed so
 * a locked phone cannot read it back: it is sealed to the account's INBOX KEY (a
 * hybrid X25519 + ML-KEM-768 pair, the core's `seal_to_key`), whose public half is
 * readable locked (`local_atrest`, in the database) and whose secret half is
 * sealed under H. So a history value has exactly two forms:
 *
 *   `anc3:`   local blob under H                  (written while H is held)
 *   `anc3:i:` seal to the inbox public key        (written while it is not)
 *
 * and one opener, `open`, that needs H for the first and the inbox secret (so H)
 * for the second. Without them it throws `HistoryLockedError`: "locked" is a fact
 * of its own, never "unreadable" and never "absent". The unlock drain
 * (`historyDrain.ts`) re-seals the long-lived inbox values under H.
 *
 * `anc2:` (a body sealed under the wrap key, at-rest layout 1) is refused by name:
 * there is no migration (devnet was reset).
 */

import { fromBase64, toBase64 } from "../utils/encoding";
import { requireHealthyRng } from "../rng/healthCheck";
import {
  hkdfSha256,
  mlkem768PublicKeyFromSeed,
  openWithKey,
  randomBytes,
  sealToKey,
  sealToKeyCapacity,
  x25519Generate,
} from "@/data/crypto/core";
import { openSealed, sealBytes, SEALED_INBOX_PREFIX, SEALED_MESSAGE_PREFIX } from "./secretStore";
import { emitHistoryVaultUnlocked } from "./historyUnlockSignal";

/** A value sealed under the history key (`anc3:` + base64). */
export const HISTORY_PREFIX = SEALED_MESSAGE_PREFIX;
/**
 * A value sealed to the inbox public key while the history key was not held
 * (`anc3:i:` + base64). It begins with `HISTORY_PREFIX` on purpose (one "own copy"
 * question); every reader asks for this form FIRST.
 */
export const INBOX_PREFIX = SEALED_INBOX_PREFIX;
/**
 * The infra emitter's event for an account's vault opening (`CompositionRoot`, emitted on
 * every transition to open, after the vault's own listeners): what waits for the unlock
 * outside the vault's wiring listens to it. Payload `{ rootId }`.
 */
export const HISTORY_UNLOCKED = "history_unlocked";

/**
 * The infra emitter's event for an account's vault closing (the device locked;
 * `CompositionRoot`, on every transition to closed): a render that listed history
 * reads again and says "locked". Payload `{ rootId }`.
 */
export const HISTORY_LOCKED = "history_locked";

/** A value of at-rest layout 1 (under the wrap key): refused in a history place. */
export const LAYOUT1_PREFIX = "anc2:";

/** The seal's own label: an inbox seal can never be opened as a group-log seal, nor one as this. */
const INBOX_LABEL = "anchat-history-inbox-v1";
const HISTORY_KEY_BYTES = 32;
const MLKEM_SEED_BYTES = 64;
const X25519_BYTES = 32;
const INBOX_SECRET_BYTES = X25519_BYTES + MLKEM_SEED_BYTES;
/** Seals are padded to a multiple of this inside the box: the length a seal tells is a bucket. */
const INBOX_PAD_STEP = 256;
const MEDIA_KEY_INFO = "anchat-media-key-v2";

/**
 * The history key is not in memory (the phone is locked, or has not been unlocked since the open).
 * `pending`: the OS already says unlocked and its key store does not hand the key over yet (an
 * Android Keystore lags the keyguard's unlock by a moment). The same wait; the vault registry
 * asks again shortly instead of waiting for the next unlock (`historyDrain.ts`).
 * `reopening`: the vault was closed because the app left the foreground, not because the device
 * locked, and has not been read again yet: a render keeps what it showed until it opens.
 */
export class HistoryLockedError extends Error {
  readonly code = "HISTORY_LOCKED" as const;
  readonly pending: boolean;
  readonly reopening: boolean;
  constructor(what: string, opts: { pending?: boolean; reopening?: boolean } = {}) {
    super(`HISTORY_LOCKED: ${what} waits for the device to be unlocked`);
    this.name = "HistoryLockedError";
    this.pending = opts.pending === true;
    this.reopening = opts.reopening === true;
  }
}

/**
 * Why a vault closed. `device`: the device locked (or its screen went off). `background`: the app
 * left the foreground; the device may still be unlocked, and the vault is read again when the app
 * is back (`isReopening` until that read answers).
 */
export type HistoryLockReason = "device" | "background";

/** A history value this vault cannot read for a reason that is NOT the lock. */
export class HistoryValueError extends Error {
  readonly code = "HISTORY_VALUE_REFUSED" as const;
  constructor(message: string) {
    super(`HISTORY_VALUE_REFUSED: ${message}`);
    this.name = "HistoryValueError";
  }
}

export type HistoryKeyFailure =
  "atrest.history_key_lost" | "atrest.history_key_wrong" | "atrest.history_key_unavailable";

/** The history key itself is missing or wrong: the account is removed and added again. */
export class HistoryKeyError extends Error {
  readonly code: HistoryKeyFailure;
  constructor(code: HistoryKeyFailure, message: string) {
    super(`${code}: ${message}`);
    this.name = "HistoryKeyError";
    this.code = code;
  }
}

/** Where the history key lives (the device-key module; a stub in the specs). */
export interface HistoryKeySource {
  /** The key, or null when none is stored. Throws `HistoryLockedError` while the device is locked. */
  read(rootId: string): Promise<Uint8Array | null>;
  /** Stores a new key; refused when one exists (`HistoryKeyExistsError`). */
  store(rootId: string, key: Uint8Array): Promise<void>;
  delete(rootId: string): Promise<void>;
}

/** `store` found a key already there. */
export class HistoryKeyExistsError extends Error {
  constructor() {
    super("HISTORY_KEY_EXISTS: a history key is already stored for this root");
    this.name = "HistoryKeyExistsError";
  }
}

/**
 * The account's history key, minted and stored now when there is none. Only a
 * caller that is CREATING the account's at-rest layout (a new seed, a new
 * database) asks this; an existing account's key is only read (`read`), never
 * minted over what it sealed. Throws `HistoryLockedError` while locked.
 */
export async function ensureHistoryKey(
  source: HistoryKeySource,
  rootId: string,
): Promise<Uint8Array> {
  const held = await source.read(rootId);
  if (held) return requireKeyLength(held);
  requireHealthyRng();
  const key = randomBytes(HISTORY_KEY_BYTES);
  try {
    await source.store(rootId, key);
    return key;
  } catch (err) {
    // Two creations raced: the one that stored first wins, and this one reads it.
    if (err instanceof HistoryKeyExistsError) {
      const won = await source.read(rootId);
      if (won) return requireKeyLength(won);
    }
    throw err;
  }
}

function requireKeyLength(key: Uint8Array): Uint8Array {
  if (key.length !== HISTORY_KEY_BYTES) {
    throw new HistoryKeyError(
      "atrest.history_key_wrong",
      `the history key is ${key.length} bytes, expected ${HISTORY_KEY_BYTES}`,
    );
  }
  return key;
}

/** The public half of an account's inbox key: readable after the first unlock. */
export interface InboxPublicKey {
  x25519Public: Uint8Array;
  mlkemPublic: Uint8Array;
}

/** A new inbox pair: its public half, and its secret sealed under `historyKey` (`anc3:`). */
export function mintInboxKey(historyKey: Uint8Array): {
  publicKey: InboxPublicKey;
  secretSealed: string;
} {
  requireHealthyRng();
  const x = x25519Generate();
  const mlkemSeed = randomBytes(MLKEM_SEED_BYTES);
  const secret = new Uint8Array(INBOX_SECRET_BYTES);
  secret.set(x.secret, 0);
  secret.set(mlkemSeed, X25519_BYTES);
  try {
    return {
      publicKey: { x25519Public: x.public, mlkemPublic: mlkem768PublicKeyFromSeed(mlkemSeed) },
      secretSealed: HISTORY_PREFIX + sealBytes(secret, historyKey),
    };
  } finally {
    secret.fill(0);
    x.secret.fill(0);
    mlkemSeed.fill(0);
  }
}

/** The media key of an account at layout 2: every sealed media file and the media index. */
export function deriveHistoryMediaKey(historyKey: Uint8Array): Uint8Array {
  return hkdfSha256(historyKey, undefined, MEDIA_KEY_INFO, 32);
}

/** The seal's whole length for `n` bytes of plaintext: the hybrid header and tag, the data padded. */
let inboxOverhead: number | null = null;
function inboxClassFor(n: number): number {
  if (inboxOverhead === null) {
    const probe = 4096;
    inboxOverhead = probe - sealToKeyCapacity("hybrid", probe);
  }
  const padded = Math.max(INBOX_PAD_STEP, Math.ceil(n / INBOX_PAD_STEP) * INBOX_PAD_STEP);
  return inboxOverhead + padded;
}

interface OpenKeys {
  historyKey: Uint8Array;
  inboxX25519Secret: Uint8Array;
  inboxMlkemSeed: Uint8Array;
  mediaKey: Uint8Array;
}

/**
 * `pending`: refused for the lock while the OS already says unlocked (`HistoryLockedError.pending`):
 * still closed, and worth asking again in a moment.
 */
export type UnlockOutcome = "open" | "locked" | "pending";

/**
 * One account root's history: seals in the form the moment allows, opens what it
 * can, and says "locked" by name otherwise. Built when the account's database is
 * opened (`atRestLayout.ts`), registered by root (`historyVaultOf`).
 */
export class HistoryVault {
  private keys: OpenKeys | null = null;
  private readonly unlockedListeners = new Set<() => void>();
  private readonly lockedListeners = new Set<(reason: HistoryLockReason) => void>();
  private unlocking: Promise<UnlockOutcome> | null = null;
  /** Counts the locks: a read begun before the latest one keeps nothing. */
  private lockCount = 0;
  /** Closed by the app leaving the foreground, and not read again since (`isReopening`). */
  private reopening = false;
  /**
   * Seals to the inbox key made, and those a completed drain covered (`inboxOwed`). One at the
   * start: an earlier process may have left inbox values behind.
   */
  private inboxSeals = 1;
  private inboxDrained = 0;

  constructor(
    readonly rootId: string,
    private readonly inboxPublic: InboxPublicKey,
    private readonly inboxSecretSealed: string,
    private readonly source: HistoryKeySource,
  ) {}

  isOpen(): boolean {
    return this.keys !== null;
  }

  /**
   * Closed only because the app left the foreground, and not read again yet: the device was
   * unlocked then, and nothing has said it is locked since. False once the vault opens, the device
   * locks, or a read answers "locked".
   */
  isReopening(): boolean {
    return this.keys === null && this.reopening;
  }

  /**
   * Read the history key and open the inbox secret with it. "locked" while the
   * device is locked, "pending" while its unlock has not reached the key store yet (nothing
   * changes either way); a key that is gone or does not open the
   * inbox secret is `HistoryKeyError`, never "locked". Single flight.
   */
  unlock(): Promise<UnlockOutcome> {
    if (this.keys) return Promise.resolve("open");
    if (this.unlocking === null) {
      const run: Promise<UnlockOutcome> = this.readKeys(this.lockCount + allLocks).finally(() => {
        if (this.unlocking === run) this.unlocking = null;
      });
      this.unlocking = run;
    }
    return this.unlocking;
  }

  private async readKeys(lockCount: number): Promise<UnlockOutcome> {
    let historyKey: Uint8Array | null;
    try {
      historyKey = await this.source.read(this.rootId);
    } catch (err) {
      if (err instanceof HistoryLockedError) {
        if (err.pending) return "pending";
        // The read is the fact: a vault that was only reopening is locked after all, and what
        // waited for its reopening hears the lock now.
        if (this.reopening && lockCount === this.lockCount + allLocks) this.closedFor("device");
        return "locked";
      }
      throw err;
    }
    // The vault was closed while the key was read (the screen went off, the app left the
    // foreground), on this vault or on every vault (`lockAllHistoryVaults`, which reaches one not
    // registered yet): the key read before it is not kept. An unlock after that lock reads again
    // (`lock` lets this read go).
    if (lockCount !== this.lockCount + allLocks) {
      historyKey?.fill(0);
      return "locked";
    }
    if (historyKey === null) {
      throw new HistoryKeyError(
        "atrest.history_key_lost",
        "this account's history is on the device and its history key is not",
      );
    }
    // From here every way out that does not keep the key zeroes it (and the opened
    // inbox secret): a refusal leaves no key material behind in memory.
    let secret: Uint8Array | null = null;
    let kept = false;
    try {
      requireKeyLength(historyKey);
      try {
        if (!this.inboxSecretSealed.startsWith(HISTORY_PREFIX)) {
          throw new HistoryValueError("the inbox secret is not sealed under the history key");
        }
        secret = openSealed(
          this.inboxSecretSealed.slice(HISTORY_PREFIX.length),
          historyKey,
          "inbox secret",
        );
      } catch {
        throw new HistoryKeyError(
          "atrest.history_key_wrong",
          "the history key does not open this account's inbox secret",
        );
      }
      if (secret.length !== INBOX_SECRET_BYTES) {
        throw new HistoryKeyError(
          "atrest.history_key_wrong",
          `the inbox secret opened to ${secret.length} bytes`,
        );
      }
      if (this.keys) return "open";
      this.reopening = false;
      this.keys = {
        historyKey,
        inboxX25519Secret: secret.slice(0, X25519_BYTES),
        inboxMlkemSeed: secret.slice(X25519_BYTES),
        mediaKey: deriveHistoryMediaKey(historyKey),
      };
      kept = true;
    } finally {
      secret?.fill(0);
      if (!kept) historyKey.fill(0);
    }
    for (const cb of this.unlockedListeners) cb();
    // The registry's signal (the phone was unlocked): only for the vault registered for its
    // root now, so a forgotten or replaced vault (a closed stack, an account switch) says nothing.
    if (vaults.get(this.rootId) === this) emitHistoryVaultUnlocked(this.rootId);
    return "open";
  }

  /**
   * The device locked: zero and drop every key this vault holds; a read in flight keeps
   * nothing (`readKeys`).
   */
  lock(reason: HistoryLockReason = "device"): void {
    this.lockCount += 1;
    this.unlocking = null;
    const keys = this.keys;
    if (!keys) {
      // Already closed. A device lock ends a reopening: what waited for it hears the lock.
      if (reason === "device" && this.reopening) this.closedFor("device");
      return;
    }
    this.keys = null;
    keys.historyKey.fill(0);
    keys.inboxX25519Secret.fill(0);
    keys.inboxMlkemSeed.fill(0);
    keys.mediaKey.fill(0);
    this.closedFor(reason);
  }

  /**
   * A closed vault is about to be read again because the device is believed unlocked (the app is
   * back, an unlock was heard): until the read answers it is only reopening, so a render shows
   * what it shows before anything opens, never "locked". The read is the fact: "locked" flips it
   * back (`readKeys`). What waits for the reopening hears it (`onLocked` with "background").
   */
  markReopening(): void {
    if (this.keys === null && !this.reopening) this.closedFor("background");
  }

  /**
   * The vault could not be read again (the OS refused for a reason that is not the lock, past
   * its retries): a vault that was only reopening is said locked, so what waited for it ends and
   * the screens say locked. The next trigger reads again.
   */
  confirmLocked(): void {
    if (this.keys === null && this.reopening) this.closedFor("device");
  }

  private closedFor(reason: HistoryLockReason): void {
    this.reopening = reason === "background";
    for (const cb of this.lockedListeners) cb(reason);
  }

  /** Called after each transition to open (the drain, the deferred work). Returns the unsubscribe. */
  onUnlocked(cb: () => void): () => void {
    this.unlockedListeners.add(cb);
    return () => this.unlockedListeners.delete(cb);
  }

  /**
   * Called after each transition to closed, with why (`HistoryLockReason`), and once more with
   * "device" when a vault closed for the background turns out locked (a device lock, or a read
   * that answered "locked"). Returns the unsubscribe.
   */
  onLocked(cb: (reason: HistoryLockReason) => void): () => void {
    this.lockedListeners.add(cb);
    return () => this.lockedListeners.delete(cb);
  }

  /**
   * A COPY of the media key, the caller's to hold and to zero; `HistoryLockedError`
   * while locked. Never the vault's own bytes: `lock()` zeroes those in place, and a
   * holder of the same array would go on sealing under zeros.
   */
  mediaKey(): Uint8Array {
    if (!this.keys) throw this.lockedError("the media key");
    return this.keys.mediaKey.slice();
  }

  /** Seal bytes: under H when it is held, to the inbox key otherwise. Never fails for the lock. */
  seal(plaintext: Uint8Array): string {
    if (this.keys) return HISTORY_PREFIX + sealBytes(plaintext, this.keys.historyKey);
    return this.sealToInbox(plaintext);
  }

  /** The inbox form, whatever the lock: for the specs and the drain's own checks. */
  sealToInbox(plaintext: Uint8Array): string {
    // Something to drain at the next opening (`inboxOwed`).
    // MUTATION: not counted — a value sealed closed stays in the inbox form after the opening.
    this.inboxSeals += 1;
    const sealed = sealToKey({
      label: INBOX_LABEL,
      context: new TextEncoder().encode(this.rootId),
      recipient: {
        form: "hybrid",
        x25519Public: this.inboxPublic.x25519Public,
        mlkemPublic: this.inboxPublic.mlkemPublic,
      },
      plaintext,
      classBytes: inboxClassFor(plaintext.length),
    });
    return INBOX_PREFIX + toBase64(sealed);
  }

  /**
   * Whether a value may wait in the inbox form: one was sealed to it since the last completed
   * drain, or this process has not drained yet. The drain runs only then.
   */
  inboxOwed(): boolean {
    return this.inboxSeals !== this.inboxDrained;
  }

  /** The inbox seals made so far: a drain started now covers them once it completes. */
  inboxMark(): number {
    return this.inboxSeals;
  }

  /** A drain started at `mark` completed: what was sealed to the inbox before it is drained. */
  inboxDrainedThrough(mark: number): void {
    if (mark > this.inboxDrained) this.inboxDrained = mark;
  }

  /** Open a history value. `HistoryLockedError` while locked; `HistoryValueError` for anything else. */
  open(value: string, what = "history value"): Uint8Array {
    // The inbox form begins with the history prefix: asked first.
    if (value.startsWith(INBOX_PREFIX)) return this.openInbox(value, what);
    if (value.startsWith(HISTORY_PREFIX)) {
      if (!this.keys) throw this.lockedError(what);
      try {
        return openSealed(value.slice(HISTORY_PREFIX.length), this.keys.historyKey, what);
      } catch (err) {
        throw new HistoryValueError(
          `${what} did not open under the history key (${(err as Error).name})`,
        );
      }
    }
    if (value.startsWith(LAYOUT1_PREFIX)) {
      throw new HistoryValueError(
        `${what} is at-rest layout 1 (sealed under the wrap key); layout 1 is not supported`,
      );
    }
    throw new HistoryValueError(`${what} is not a sealed history value`);
  }

  private lockedError(what: string): HistoryLockedError {
    return new HistoryLockedError(what, { reopening: this.reopening });
  }

  private openInbox(value: string, what: string): Uint8Array {
    if (!this.keys) throw this.lockedError(what);
    let opened;
    try {
      opened = openWithKey({
        label: INBOX_LABEL,
        context: new TextEncoder().encode(this.rootId),
        key: {
          form: "hybrid",
          x25519Secret: this.keys.inboxX25519Secret,
          mlkemSeed: this.keys.inboxMlkemSeed,
        },
        sealed: fromBase64(value.slice(INBOX_PREFIX.length)),
      });
    } catch (err) {
      throw new HistoryValueError(`${what} is not an inbox seal (${(err as Error).name})`);
    }
    if (!opened.mine) {
      throw new HistoryValueError(`${what} does not open under this account's inbox key`);
    }
    return opened.plaintext;
  }

  sealText(text: string): string {
    return this.seal(new TextEncoder().encode(text));
  }

  openText(value: string, what = "history value"): string {
    const bytes = this.open(value, what);
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new HistoryValueError(`${what} did not open to text`);
    }
  }
}

/** Whether a stored value is one of the two history forms (the render path's question). */
export function isHistoryValue(value: string): boolean {
  return value.startsWith(HISTORY_PREFIX);
}

/** Whether a stored value waits in the inbox form (the drain's question). */
export function isInboxValue(value: string): boolean {
  return value.startsWith(INBOX_PREFIX);
}

const vaults = new Map<string, HistoryVault>();

/**
 * Every close of every vault (`lockAllHistoryVaults`): a read begun before one keeps nothing, in a
 * vault registered or not yet (a stack's open reads before it registers its vault).
 */
let allLocks = 0;

/** The device locked, or the app left the foreground: every vault closes, every read in flight keeps nothing. */
export function lockAllHistoryVaults(reason: HistoryLockReason): void {
  allLocks += 1;
  for (const vault of [...vaults.values()]) vault.lock(reason);
}

/** Register the vault of a root (the at-rest layout's open). Replaces a previous one. */
export function registerHistoryVault(vault: HistoryVault): void {
  vaults.get(vault.rootId)?.lock();
  vaults.set(vault.rootId, vault);
}

/** Forget a root's vault (its stack closed, or the account was erased), its keys zeroed. */
export function forgetHistoryVault(rootId: string): void {
  vaults.get(rootId)?.lock();
  vaults.delete(rootId);
}

/** The vault of a root whose database is open. Throws when none is: nothing is sealed blind. */
export function historyVaultOf(rootId: string): HistoryVault {
  const vault = vaults.get(rootId);
  if (!vault) {
    throw new Error(
      `the history vault of root ${rootId} is not open (its database is not open on this phone)`,
    );
  }
  return vault;
}

/** The vault of a root, or null when its database is not open. */
export function findHistoryVault(rootId: string): HistoryVault | null {
  return vaults.get(rootId) ?? null;
}

/** Every registered vault: the lock events act on all of them. */
export function registeredHistoryVaults(): HistoryVault[] {
  return [...vaults.values()];
}

/** The inbox public key's stored form (base64 halves). */
export function encodeInboxPublic(key: InboxPublicKey): { x25519: string; mlkem: string } {
  return { x25519: toBase64(key.x25519Public), mlkem: toBase64(key.mlkemPublic) };
}

export function decodeInboxPublic(x25519: string, mlkem: string): InboxPublicKey {
  return { x25519Public: fromBase64(x25519), mlkemPublic: fromBase64(mlkem) };
}
