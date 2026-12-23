/**
 * Sealed storage for device private key material.
 *
 * WHY A WRAP KEY RATHER THAN THE KEYCHAIN DIRECTLY
 *
 * The protocol requires device private keys encrypted at rest. The obvious reading is
 * "put them in the Keychain" — and for one seed that is what `SeedStorage`
 * does. It does not scale to prekeys: the locked pool sizes mean up to
 * 130 one-time prekeys per device, each replaced as it is consumed. That is
 * 130 Keychain items churning constantly, on a store designed for a handful of
 * long-lived secrets.
 *
 * So: ONE Keychain item holds a 32-byte wrap key; the material itself lives
 * sealed in local SQLite (`device_prekey_secrets`, migration 0030). This is
 * exactly the shape the protocol describes — "encrypted at rest under a Keychain-held
 * key" — and it means the local database, which is itself encrypted, never holds a readable private key.
 *
 * The wrap key uses `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`, matching
 * `SeedStorage` and the group-key store. Anything stricter repeats an old bug: a
 * VoIP-woken locked device reads the seed fine and fails every prekey read,
 * so nothing decrypts and nothing sends. `ThisDeviceOnly` also keeps the key
 * out of backups — a device identity that restored onto a second phone would
 * be two devices sharing one identity, which the roster has no way to express.
 *
 * WHAT IS SEALED
 *
 * `x25519_priv(32) ‖ mlkem_seed(64)` — 96 bytes. The ML-KEM half is the
 * 64-byte FIPS-203 seed rather than the 2400-byte expanded secret key; keygen
 * is deterministic in it (measured 37.5x smaller, rebuild costs 0.50ms).
 *
 * NO SILENT FALLBACK. A read that cannot be opened throws. Returning null on a
 * failed unseal would be indistinguishable from "no such key", and the caller
 * would replenish over a key that still exists — publishing a public half
 * whose private half it can no longer reach, so every handshake against it
 * would fail with no explanation.
 */

import * as SecureStore from "expo-secure-store";
import { secureStoreSetItem } from "@/infrastructure/keychain/secureStoreWrite";

import { fromBase64, toBase64 } from "../utils/encoding";
import { requireHealthyRng } from "../rng/healthCheck";
import { CURRENT_SUITE, requireKnownSuite, suiteByte } from "./cipherSuite";
import { WIRE_AEAD_OVERHEAD_BYTES } from "./wireSizes.gen";
import {
  CryptoAuthenticationError,
  localBlobOpen,
  localBlobSeal,
  randomBytes,
} from "@/data/crypto/core";
import {
  DELIVERY_KEY_RETENTION_MS,
  deliveryKeyFromSecrets,
  type DeliveryKeyPair,
  type DeliveryKeyRing,
} from "./deliveryKey";
import { MLKEM_PUBLIC_BYTES } from "./pqxdh";

const WRAP_KEY_PREFIX = "anchat-v2-prekey-wrap-";
/**
 * Marks a value this device sealed for its own history: a body, an
 * attachment key, a kept delivery. Both of its forms (`historyVault.ts`) begin
 * with it — `anc3:` under the history key, `anc3:i:` sealed to the inbox key while
 * the history key was not held — so "is this an own copy" stays one prefix
 * question for the render path and the SQL that asks it. Base64 has no `:`, so the
 * two forms cannot be mistaken for each other. `anc2:` (under the wrap key, at-rest
 * layout 1) is no longer written and is refused by name.
 */
export const SEALED_MESSAGE_PREFIX = "anc3:";
const WRAP_KEY_BYTES = 32;
const NONCE_BYTES = 24;

const ED25519_SEED_BYTES = 32;
const X25519_PRIV_BYTES = 32;
const MLKEM_SEED_BYTES = 64;

/** A prekey has no signing key: `x25519_priv(32) ‖ mlkem_seed(64)`. */
const PREKEY_PLAINTEXT_BYTES = X25519_PRIV_BYTES + MLKEM_SEED_BYTES; // gitleaks:allow

/**
 * A device identity has all three:
 * `ed25519_seed(32) ‖ x25519_priv(32) ‖ mlkem_seed(64)`.
 *
 * Two shapes rather than one padded shape, because the LENGTH is then a check.
 * Opening an identity row with the prekey reader fails on the length rather
 * than returning a silently truncated key — which would produce a device that
 * signs prekeys nobody can verify.
 */
const IDENTITY_PLAINTEXT_BYTES = ED25519_SEED_BYTES + X25519_PRIV_BYTES + MLKEM_SEED_BYTES;

const KEYCHAIN_OPTS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

export class SealedSecretError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SealedSecretError";
  }
}

export interface PrekeySecret {
  x25519Priv: Uint8Array;
  mlkemSeed: Uint8Array;
}

/** The three-key form, for `kind = 'identity'` rows only. */
export interface DeviceIdentitySecret extends PrekeySecret {
  ed25519Seed: Uint8Array;
}

/**
 * Fetch this account's wrap key, creating it on first use.
 *
 * Scoped by `rootId` so two accounts on one device never share a wrap key —
 * the same rule the group-key store keeps. Without it, the
 * second account's material would be openable by the first.
 */
export async function getWrapKey(rootId: string): Promise<Uint8Array> {
  if (!rootId) throw new SealedSecretError("getWrapKey: rootId is required");
  const storageKey = WRAP_KEY_PREFIX + rootId;

  const existing = await SecureStore.getItemAsync(storageKey, KEYCHAIN_OPTS);
  if (existing) {
    const key = fromBase64(existing);
    if (key.length !== WRAP_KEY_BYTES) {
      // A wrong-length wrap key cannot open anything and must not be silently
      // replaced — replacing it would orphan every sealed row while leaving
      // the public halves published.
      throw new SealedSecretError(
        `wrap key for ${rootId} is ${key.length} bytes, expected ${WRAP_KEY_BYTES}`,
      );
    }
    return key;
  }

  requireHealthyRng();
  const key = randomBytes(WRAP_KEY_BYTES);
  await secureStoreSetItem(storageKey, toBase64(key), KEYCHAIN_OPTS);
  return key;
}

/**
 * This account's wrap key if one exists, else null — NEVER minting one.
 *
 * `getWrapKey` creates on first use, which is right for the first seal of a new
 * account and wrong for a question about something that already exists: asked
 * of a database file that is on disk, a fresh key would open nothing and look
 * exactly like "the account is new". The database key is derived from this key, so "there is no key for a database that is there" has to be told
 * apart from "there is no database yet" — `dbKey.ts` asks this for the first
 * and `getWrapKey` only for the second.
 */
export async function peekWrapKey(rootId: string): Promise<Uint8Array | null> {
  if (!rootId) throw new SealedSecretError("peekWrapKey: rootId is required");
  const existing = await SecureStore.getItemAsync(WRAP_KEY_PREFIX + rootId, KEYCHAIN_OPTS);
  if (!existing) return null;
  const key = fromBase64(existing);
  if (key.length !== WRAP_KEY_BYTES) {
    throw new SealedSecretError(
      `wrap key for ${rootId} is ${key.length} bytes, expected ${WRAP_KEY_BYTES}`,
    );
  }
  return key;
}

/**
 * This account's wrap key, read once for a batch of work (a page of arriving deposits, a turn
 * of seals, a page of device mail) and wiped when the batch ends.
 *
 * WHY: the Keychain / Keystore read is a native call, and the session store made it for every
 * session it opened or saved — at least twice per deposit, each time INSIDE the deposit's
 * transaction, so the one write connection was held while the native call ran. Read before the
 * transaction instead, the key is handed down to every open and save of the batch.
 *
 * The bytes are held in memory only, for the batch, and are zeroed in `withWrapKeyHeld`'s
 * `finally`; nothing is written anywhere. A use after the batch ended throws by name rather than
 * sealing under zeroed bytes. `rootId` names the account, so a store of another account
 * refuses it.
 */
export class HeldWrapKey {
  private key: Uint8Array | null;

  constructor(
    readonly rootId: string,
    key: Uint8Array,
  ) {
    this.key = key;
  }

  /** The bytes, while the batch holds them. */
  bytes(): Uint8Array {
    if (!this.key) {
      throw new SealedSecretError(`the wrap key held for ${this.rootId} was used after its batch`);
    }
    return this.key;
  }

  /** Whether the batch still holds the bytes. */
  held(): boolean {
    return this.key !== null;
  }

  /** Zero the bytes and let go of them. Idempotent. */
  wipe(): void {
    this.key?.fill(0);
    this.key = null;
  }
}

/**
 * Run `work` with this account's wrap key read once (`getWrapKey`, before `work` starts) and
 * wiped when it ends, however it ends. The one place a batch's hold begins and ends.
 * MUTATION: no wipe — the key's bytes stay in memory after every batch.
 */
export async function withWrapKeyHeld<T>(
  rootId: string,
  work: (held: HeldWrapKey) => Promise<T>,
): Promise<T> {
  const held = new HeldWrapKey(rootId, await getWrapKey(rootId));
  try {
    return await work(held);
  } finally {
    held.wipe();
  }
}

/**
 * THE ONE FORMAT OF A LOCAL SEALED BLOB:
 *
 *   base64( suite(1) ‖ nonce(24) ‖ secretbox( suite(1) ‖ data ) )
 *
 * The suite is written twice. The first byte is a declaration a reader that does
 * not know the suite can act on without a key (`UnsupportedSuiteError`: update
 * the app — the blob is intact); the byte inside the box is the authenticated
 * one. The opener compares them, and a disagreement is `SuiteMismatchError`: the
 * outer byte, which no key authenticates, was edited.
 * Zero is not a suite, so a blob that begins with a zero byte is
 * `MissingSuiteError` — a blob of an older build, refused by name.
 *
 * The `anc2:` own-copy prefix is the same body behind a marker the render path
 * asks about on every row; the recovery vault is the same two-byte discipline
 * (`recoveryVault.ts`).
 */
export function sealBytes(plaintext: Uint8Array, wrapKey: Uint8Array): string {
  requireHealthyRng();
  // The native core seals it: a fresh nonce from its CSPRNG, the suite written
  // twice (`native/crypto-core/src/localblob.rs`; the layout is
  // pinned against this file's own history by `tests/vectors/crypto-core.json`).
  return toBase64(localBlobSeal(wrapKey, suiteByte(CURRENT_SUITE.id), plaintext));
}

/** The plaintext of a sealed blob, its two suite bytes checked and stripped. */
export function openSealed(sealed: string, wrapKey: Uint8Array, what: string): Uint8Array {
  const raw = fromBase64(sealed);
  if (raw.length <= 1 + NONCE_BYTES) {
    throw new SealedSecretError(
      `sealed ${what} is too short to contain a suite, a nonce and a box`,
    );
  }
  // Before the box is touched: an unknown suite is not a failure to authenticate.
  requireKnownSuite(raw[0], `sealed ${what}`);
  // A box that cannot hold a tag and the inside suite does not authenticate.
  if (raw.length < 1 + NONCE_BYTES + WIRE_AEAD_OVERHEAD_BYTES + 1) {
    throw new SealedSecretError(`sealed ${what} failed to authenticate`);
  }
  try {
    return localBlobOpen(wrapKey, raw, `sealed ${what}`).data;
  } catch (e) {
    // Authentication failure: wrong wrap key, or the row was altered. Both are
    // real problems and neither is "the key is missing". A mismatched suite
    // (`SuiteMismatchError`, the outer byte was edited) is its own fact and
    // passes through by name.
    if (e instanceof CryptoAuthenticationError) {
      throw new SealedSecretError(`sealed ${what} failed to authenticate`);
    }
    throw e;
  }
}

function openBytes(sealed: string, wrapKey: Uint8Array, expectedLength: number): Uint8Array {
  const plaintext = openSealed(sealed, wrapKey, "secret");
  if (plaintext.length !== expectedLength) {
    throw new SealedSecretError(
      `sealed secret opened to ${plaintext.length} bytes, expected ${expectedLength}`,
    );
  }
  return plaintext;
}

/** Seal a device identity — all three private halves. */
export function sealDeviceIdentitySecret(
  secret: DeviceIdentitySecret,
  wrapKey: Uint8Array,
): string {
  if (secret.ed25519Seed.length !== ED25519_SEED_BYTES) {
    throw new SealedSecretError(`ed25519 seed must be ${ED25519_SEED_BYTES} bytes`);
  }
  if (secret.x25519Priv.length !== X25519_PRIV_BYTES) {
    throw new SealedSecretError(`x25519 private key must be ${X25519_PRIV_BYTES} bytes`);
  }
  if (secret.mlkemSeed.length !== MLKEM_SEED_BYTES) {
    throw new SealedSecretError(`ml-kem seed must be ${MLKEM_SEED_BYTES} bytes`);
  }
  const p = new Uint8Array(IDENTITY_PLAINTEXT_BYTES);
  p.set(secret.ed25519Seed, 0);
  p.set(secret.x25519Priv, ED25519_SEED_BYTES);
  p.set(secret.mlkemSeed, ED25519_SEED_BYTES + X25519_PRIV_BYTES);
  return sealBytes(p, wrapKey);
}

/** Open a device identity row. Throws on length mismatch — see the constants. */
export function openDeviceIdentitySecret(
  sealed: string,
  wrapKey: Uint8Array,
): DeviceIdentitySecret {
  const p = openBytes(sealed, wrapKey, IDENTITY_PLAINTEXT_BYTES);
  return {
    ed25519Seed: p.slice(0, ED25519_SEED_BYTES),
    x25519Priv: p.slice(ED25519_SEED_BYTES, ED25519_SEED_BYTES + X25519_PRIV_BYTES),
    mlkemSeed: p.slice(ED25519_SEED_BYTES + X25519_PRIV_BYTES),
  };
}

/**
 * Seal a ratchet session's state for `ratchet_sessions` (migration 0045).
 *
 * The one variable-length thing this module seals. Every other secret here is
 * a fixed-size key, so its length is itself a check; a session is a serialized
 * state whose size legitimately grows and shrinks with the skipped-key buffer.
 * The AEAD tag is what stands in for that check, and the serializer's strict
 * parse is what catches anything that opens but is not a session.
 *
 * Sealing here rather than in the repository keeps the rule the rest of the
 * file follows: exactly one place in the codebase can turn a stored row into
 * key material, and it is the place that holds the wrap key.
 */
export function sealSessionState(state: string, wrapKey: Uint8Array): string {
  if (state === "") {
    throw new SealedSecretError("refusing to seal an empty session state");
  }
  return sealText(state, wrapKey);
}

/** Open a sealed session. THROWS — a session that will not open is not "no session". */
export function openSessionState(sealed: string, wrapKey: Uint8Array): string {
  return openText(sealed, wrapKey, "session");
}

/** A ratchet header key (`ratchetRoot.HEADER_KEY_BYTES`): what a session's mark holds. */
const SESSION_HEADER_KEY_BYTES = 32;

/**
 * Seal a session's RECEIVING header keys for `ratchet_sessions.sealed_header_keys` and
 * `revoked_session_marks` (migration 0335): the keys concatenated, each checked.
 * A header key opens an envelope's header and nothing else — the body is sealed under a
 * message key of the chain, which is never here — so this is what recognises a dropped
 * session's envelopes without being able to open them.
 */
export function sealSessionHeaderKeys(keys: readonly Uint8Array[], wrapKey: Uint8Array): string {
  if (keys.length === 0) {
    throw new SealedSecretError("refusing to seal a session mark with no header key");
  }
  const p = new Uint8Array(keys.length * SESSION_HEADER_KEY_BYTES);
  keys.forEach((key, i) => {
    if (key.length !== SESSION_HEADER_KEY_BYTES) {
      throw new SealedSecretError(`header key must be ${SESSION_HEADER_KEY_BYTES} bytes`);
    }
    p.set(key, i * SESSION_HEADER_KEY_BYTES);
  });
  return sealBytes(p, wrapKey);
}

/** Open a session mark. THROWS on a seal that fails or a length that is not whole keys. */
export function openSessionHeaderKeys(sealed: string, wrapKey: Uint8Array): Uint8Array[] {
  const p = openSealed(sealed, wrapKey, "session header keys");
  if (p.length === 0 || p.length % SESSION_HEADER_KEY_BYTES !== 0) {
    throw new SealedSecretError(
      `sealed session header keys opened to ${p.length} bytes, not whole header keys`,
    );
  }
  const keys: Uint8Array[] = [];
  for (let at = 0; at < p.length; at += SESSION_HEADER_KEY_BYTES) {
    keys.push(p.slice(at, at + SESSION_HEADER_KEY_BYTES));
  }
  return keys;
}

/**
 * Seal a message's plaintext for this device's own `messages` row.
 *
 * WHY A MESSAGE IS SEALED AT ALL, WHEN IT IS ALREADY E2EE ON THE WIRE
 *
 * Under v2 there is no single ciphertext everyone can open: a DM is one
 * ratchet envelope PER recipient device, and none of them is addressed to the
 * row that stores the conversation. So the local copy cannot be "the
 * ciphertext we sent" — the sender has to keep something IT can read, and the
 * receiver has to keep what it decrypted.
 *
 * Plaintext is not an option. The protocol puts message content behind the same
 * Keychain-held key as everything else. Sealing here is what keeps the v2
 * cutover from moving message content from "ciphertext at rest" to "plaintext
 * at rest" while the wire got stronger — a trade nobody would take knowingly,
 * and exactly the kind that happens silently.
 *
 * It also makes the read path SYMMETRIC: rendering a chat becomes one
 * secretbox per row instead of an asymmetric unwrap, on the path that runs for
 * every message on every screen.
 */
export function sealMessageContent(plaintext: string, historyKey: Uint8Array): string {
  // Since at-rest layout 2 the key is the account's HISTORY key,
  // never the wrap key: production seals through `HistoryVault.sealText`, which
  // writes this form while the history key is held and the inbox form otherwise.
  return SEALED_MESSAGE_PREFIX + sealText(plaintext, historyKey);
}

/**
 * Whether a stored `encrypted_content` is one of these.
 *
 * The prefix exists for this question alone, and it is asked on every row the
 * chat renders. The alternative is trusting `messages.encryption_version`, and
 * a column that says how to read a value is a column that can disagree with
 * the value — at which point the row goes to the wrong reader and reports a
 * decryption failure for a message that is perfectly readable.
 */
export function isSealedMessageContent(content: string): boolean {
  return content.startsWith(SEALED_MESSAGE_PREFIX);
}

/**
 * Open a message row this device sealed.
 *
 * THROWS. A message that will not open is not an empty message: it is a wrong
 * wrap key or an altered row, and rendering it as blank would hide both.
 */
export function openMessageContent(sealed: string, historyKey: Uint8Array): string {
  if (!isSealedMessageContent(sealed)) {
    throw new SealedSecretError("message content is not a sealed v2 row");
  }
  // The inbox form opens with the inbox secret alone (`HistoryVault.open`).
  if (sealed.startsWith(SEALED_INBOX_PREFIX)) {
    throw new SealedSecretError(
      "message content is in the inbox form; open it through the history vault",
    );
  }
  return openText(sealed.slice(SEALED_MESSAGE_PREFIX.length), historyKey, "message");
}

/** The inbox form of an own copy (`historyVault.ts`): sealed to the account's inbox key. */
export const SEALED_INBOX_PREFIX = SEALED_MESSAGE_PREFIX + "i:";

function sealText(text: string, wrapKey: Uint8Array): string {
  return sealBytes(new TextEncoder().encode(text), wrapKey);
}

function openText(sealed: string, wrapKey: Uint8Array, what: string): string {
  const plaintext = openSealed(sealed, wrapKey, what);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(plaintext);
  } catch {
    throw new SealedSecretError(`sealed ${what} did not open to text`);
  }
}

/** Seal a prekey's private halves for storage in `device_prekey_secrets`. */
/**
 * Seal one 32-byte archive key.
 *
 * Its own pair rather than a reuse of the prekey shape, because the shapes are
 * the check: `openPrekeySecret` refuses anything that is not 96 bytes, and that
 * length assertion is what catches a blob opened with the wrong key or stored
 * against the wrong column. An archive key is 32, so it gets a 32 of its own.
 */
export function sealArchiveKeyBytes(key: Uint8Array, wrapKey: Uint8Array): string {
  if (key.length !== 32) {
    throw new Error(`sealArchiveKeyBytes: expected 32 bytes, got ${key.length}`);
  }
  return sealBytes(key, wrapKey);
}

export function openArchiveKeyBytes(sealed: string, wrapKey: Uint8Array): Uint8Array {
  // The length is asserted by `openBytes` itself, which is the point of the
  // shape check: a blob opened under the wrong key, or read from the wrong
  // column, fails here rather than becoming a key that decrypts nothing.
  return openBytes(sealed, wrapKey, 32);
}

/**
 * Seal a sender-key distribution copy (a labelled plaintext, the size its label
 * pads to) under this device's own key while it waits in the outbox for its device
 * (`queueSenderKeyDistribution`). Its own pair, apart from the 32-byte key
 * sealers: the copy was sealed with `sealArchiveKeyBytes`, which refuses anything
 * but a key, and every group send that minted a key failed.
 */
export function sealSenderKeyCopy(copy: Uint8Array, wrapKey: Uint8Array): string {
  if (copy.length === 0) throw new Error("sealSenderKeyCopy: an empty copy");
  return sealBytes(copy, wrapKey);
}

export function openSenderKeyCopy(sealed: string, wrapKey: Uint8Array): Uint8Array {
  return openSealed(sealed, wrapKey, "sender-key copy");
}

/**
 * Seal a join request's `nonce_d` — a 32-byte secret like the archive
 * key, with its own name so a join nonce can never be opened as one.
 */
export function sealJoinNonce(nonce: Uint8Array, wrapKey: Uint8Array): string {
  if (nonce.length !== 32) throw new Error(`sealJoinNonce: expected 32 bytes, got ${nonce.length}`);
  return sealBytes(nonce, wrapKey);
}

export function openJoinNonce(sealed: string, wrapKey: Uint8Array): Uint8Array {
  return openBytes(sealed, wrapKey, 32);
}

/**
 * Seal one 32-byte profile key: the account's own root
 * `K_p`, or a derived `K_tier(epoch)` another account granted this device. Its
 * own pair of names, like the join nonce, so a profile key is never opened as
 * an archive key by a caller that read the wrong column.
 */
export function sealProfileKeyBytes(key: Uint8Array, wrapKey: Uint8Array): string {
  if (key.length !== 32) {
    throw new Error(`sealProfileKeyBytes: expected 32 bytes, got ${key.length}`);
  }
  return sealBytes(key, wrapKey);
}

export function openProfileKeyBytes(sealed: string, wrapKey: Uint8Array): Uint8Array {
  return openBytes(sealed, wrapKey, 32);
}

export function sealPrekeySecret(secret: PrekeySecret, wrapKey: Uint8Array): string {
  if (secret.x25519Priv.length !== X25519_PRIV_BYTES) {
    throw new SealedSecretError(`x25519 private key must be ${X25519_PRIV_BYTES} bytes`);
  }
  if (secret.mlkemSeed.length !== MLKEM_SEED_BYTES) {
    throw new SealedSecretError(`ml-kem seed must be ${MLKEM_SEED_BYTES} bytes`);
  }
  const p = new Uint8Array(PREKEY_PLAINTEXT_BYTES);
  p.set(secret.x25519Priv, 0);
  p.set(secret.mlkemSeed, X25519_PRIV_BYTES);
  return sealBytes(p, wrapKey);
}

/**
 * Open a sealed row. THROWS on any failure — see the header for why a null
 * return would be dangerous here.
 */
export function openPrekeySecret(sealed: string, wrapKey: Uint8Array): PrekeySecret {
  const p = openBytes(sealed, wrapKey, PREKEY_PLAINTEXT_BYTES);
  return { x25519Priv: p.slice(0, X25519_PRIV_BYTES), mlkemSeed: p.slice(X25519_PRIV_BYTES) };
}

/**
 * Drop this account's wrap key. Every sealed row becomes permanently
 * unopenable, which is the intent: it is the cheap half of a wipe, and the
 * account teardown path relies on it (the single-destroy
 * requirement).
 *
 * The delivery keys go with it: sealed under this key they are unopenable
 * anyway, and left behind they would be found by the account's next wrap key
 * and refused as tampered (`SealedSecretError`) instead of read as absent.
 */
export async function destroyWrapKey(rootId: string): Promise<void> {
  for (const slot of DELIVERY_KEY_SLOTS) {
    await SecureStore.deleteItemAsync(deliveryKeyItem(rootId, slot), KEYCHAIN_OPTS);
  }
  await SecureStore.deleteItemAsync(peekKeyItem(rootId), KEYCHAIN_OPTS);
  await SecureStore.deleteItemAsync(glogWayBackItem(rootId), KEYCHAIN_OPTS);
  await SecureStore.deleteItemAsync(profileEscrowOpenItem(rootId), KEYCHAIN_OPTS);
  await SecureStore.deleteItemAsync(WRAP_KEY_PREFIX + rootId, KEYCHAIN_OPTS);
}

// ---------------------------------------------------------------------------
// The group log's way back: `R`-derived private keys between the two moments
// ---------------------------------------------------------------------------

/**
 * `index_kem`, `index_sign` and `rejoin_kem` (their secret halves, `glogWayBackKeys.ts`
 * lays them out) and when they were put, sealed under the wrap key in the Keychain. Kept
 * only from a recovery (while `R` is open) until the way back is settled or 30 days pass
 * ("the way back, in two moments"); deleted with the wrap key.
 */
function glogWayBackItem(rootId: string): string {
  if (!rootId) throw new SealedSecretError("glog way back: rootId is required");
  return `anchat-v2-glog-wayback-${rootId}`;
}

export interface GlogWayBackStore {
  read(expectedLength: number): Promise<Uint8Array | null>;
  write(bytes: Uint8Array): Promise<void>;
  remove(): Promise<void>;
}

export function keychainGlogWayBackStore(rootId: string): GlogWayBackStore {
  return {
    async read(expectedLength) {
      const sealed = await SecureStore.getItemAsync(glogWayBackItem(rootId), KEYCHAIN_OPTS);
      return sealed ? openBytes(sealed, await getWrapKey(rootId), expectedLength) : null;
    },
    async write(bytes) {
      await secureStoreSetItem(
        glogWayBackItem(rootId),
        sealBytes(bytes, await getWrapKey(rootId)),
        KEYCHAIN_OPTS,
      );
    },
    async remove() {
      await SecureStore.deleteItemAsync(glogWayBackItem(rootId), KEYCHAIN_OPTS);
    },
  };
}

// ---------------------------------------------------------------------------
// The profile escrow's opening key: between the two moments of a recovery
// ---------------------------------------------------------------------------

/**
 * `since_ms(u64be) ‖ escrow_x_secret(32) ‖ escrow_m_seed(64)` — the private halves of the
 * profile-root escrow key (`profileEscrow.ts`), sealed under the wrap key in the Keychain. Put
 * only at a recovery, while `R` is open and BEFORE `recovery.start` is sent; read once the device
 * is a member, to open the escrow. Deleted in the step that stores the restored root, when the
 * recovery ends cancelled, stale or device-limit, 30 days after it was put, and with the wrap key
 * at any teardown (the mechanism of the group log's way back, above).
 */
function profileEscrowOpenItem(rootId: string): string {
  if (!rootId) throw new SealedSecretError("profile escrow opening key: rootId is required");
  return `anchat-v2-profile-escrow-open-${rootId}`;
}

export interface ProfileEscrowOpenStore {
  read(expectedLength: number): Promise<Uint8Array | null>;
  write(bytes: Uint8Array): Promise<void>;
  remove(): Promise<void>;
}

export function keychainProfileEscrowOpenStore(rootId: string): ProfileEscrowOpenStore {
  return {
    async read(expectedLength) {
      const sealed = await SecureStore.getItemAsync(profileEscrowOpenItem(rootId), KEYCHAIN_OPTS);
      return sealed ? openBytes(sealed, await getWrapKey(rootId), expectedLength) : null;
    },
    async write(bytes) {
      await secureStoreSetItem(
        profileEscrowOpenItem(rootId),
        sealBytes(bytes, await getWrapKey(rootId)),
        KEYCHAIN_OPTS,
      );
    },
    async remove() {
      await SecureStore.deleteItemAsync(profileEscrowOpenItem(rootId), KEYCHAIN_OPTS);
    },
  };
}

// ---------------------------------------------------------------------------
// The device delivery key (`deliveryKey.ts`)
// ---------------------------------------------------------------------------

/**
 * THREE NAMES, ONE PER STATE OF A KEY:
 *
 *   delivery_key_current   the key this device's credential commits to now
 *   delivery_key_previous  the key a renewal superseded, kept for the deposit
 *                          retention after the renewal was adopted (a sender
 *                          with an older roster seals to it)
 *   delivery_key_pending   the key a renewal on its way commits to, written
 *                          BEFORE the link leaves the outbox
 *
 * Each is a Keychain item holding a local sealed blob under the wrap key, not
 * a row of `device_prekey_secrets`: that table's kinds are the identity and
 * the prekeys, and a delivery key is neither. Written before the credential
 * that commits to it is recorded or queued, so a crash in between leaves a key
 * nothing names (drawn again next time), never a credential naming a key the
 * device does not hold.
 */
export type DeliveryKeySlot =
  "delivery_key_current" | "delivery_key_previous" | "delivery_key_pending";
const DELIVERY_KEY_SLOTS: readonly DeliveryKeySlot[] = [
  "delivery_key_current",
  "delivery_key_previous",
  "delivery_key_pending",
];
const DELIVERY_KEY_PREFIX = "anchat-v2-";

function deliveryKeyItem(rootId: string, slot: DeliveryKeySlot): string {
  if (!rootId) throw new SealedSecretError("delivery key: rootId is required");
  // Keychain keys take [A-Za-z0-9._-]: the slot names are written with dashes.
  return `${DELIVERY_KEY_PREFIX}${slot.replace(/_/g, "-")}-${rootId}`;
}

/**
 * `suite(1) ‖ x25519_secret(32) ‖ mlkem_seed(64) ‖ x25519_pub(32) ‖
 * mlkem_pub(1184) ‖ adopted_at_ms(8, big-endian)`. The publics are kept so a
 * read costs no keygen, and checked against the secrets on every open: a pair
 * whose halves disagree would seal deposits nobody can open.
 */
const DELIVERY_KEY_PLAINTEXT_BYTES =
  1 + X25519_PRIV_BYTES + MLKEM_SEED_BYTES + 32 + MLKEM_PUBLIC_BYTES + 8;

/** A stored delivery key and when it entered the state its slot names. */
export interface StoredDeliveryKey {
  pair: DeliveryKeyPair;
  /** When it was adopted (current), superseded (previous) or staged (pending). */
  atMs: number;
}

export function sealDeliveryKey(key: StoredDeliveryKey, wrapKey: Uint8Array): string {
  const { pair } = key;
  if (!Number.isSafeInteger(key.atMs) || key.atMs < 0) {
    throw new SealedSecretError(`delivery key time ${key.atMs} is not a time`);
  }
  const p = new Uint8Array(DELIVERY_KEY_PLAINTEXT_BYTES);
  p[0] = suiteByte(pair.suite);
  let o = 1;
  for (const [part, length] of [
    [pair.x25519Secret, X25519_PRIV_BYTES],
    [pair.mlkemSeed, MLKEM_SEED_BYTES],
    [pair.x25519Pub, 32],
    [pair.mlkemPub, MLKEM_PUBLIC_BYTES],
  ] as const) {
    if (part.length !== length) {
      throw new SealedSecretError(`delivery key part is ${part.length} bytes, expected ${length}`);
    }
    p.set(part, o);
    o += length;
  }
  new DataView(p.buffer).setBigUint64(o, BigInt(key.atMs));
  return sealBytes(p, wrapKey);
}

export function openDeliveryKey(sealed: string, wrapKey: Uint8Array): StoredDeliveryKey {
  const p = openBytes(sealed, wrapKey, DELIVERY_KEY_PLAINTEXT_BYTES);
  const suite = requireKnownSuite(p[0], "sealed delivery key");
  let o = 1;
  const take = (length: number) => p.slice(o, (o += length));
  const x25519Secret = take(X25519_PRIV_BYTES);
  const mlkemSeed = take(MLKEM_SEED_BYTES);
  const x25519Pub = take(32);
  const mlkemPub = take(MLKEM_PUBLIC_BYTES);
  const atMs = Number(new DataView(p.buffer, p.byteOffset).getBigUint64(o));
  const pair = deliveryKeyFromSecrets(suite, x25519Secret, mlkemSeed);
  if (!sameBytes(pair.x25519Pub, x25519Pub) || !sameBytes(pair.mlkemPub, mlkemPub)) {
    throw new SealedSecretError("sealed delivery key: the public halves are not the secrets'");
  }
  return { pair, atMs };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** Where this device's delivery keys live, for one account. */
export interface DeliveryKeyStore {
  read(slot: DeliveryKeySlot): Promise<StoredDeliveryKey | null>;
  write(slot: DeliveryKeySlot, key: StoredDeliveryKey): Promise<void>;
  erase(slot: DeliveryKeySlot): Promise<void>;
}

/** The Keychain-backed store, sealed under the account's wrap key. */
export function keychainDeliveryKeyStore(rootId: string, wrapKey: Uint8Array): DeliveryKeyStore {
  return {
    async read(slot) {
      const sealed = await SecureStore.getItemAsync(deliveryKeyItem(rootId, slot), KEYCHAIN_OPTS);
      return sealed ? openDeliveryKey(sealed, wrapKey) : null;
    },
    async write(slot, key) {
      await secureStoreSetItem(
        deliveryKeyItem(rootId, slot),
        sealDeliveryKey(key, wrapKey),
        KEYCHAIN_OPTS,
      );
    },
    async erase(slot) {
      await SecureStore.deleteItemAsync(deliveryKeyItem(rootId, slot), KEYCHAIN_OPTS);
    },
  };
}

/**
 * Bring the stored keys in line with the credential this device presents
 * (`committed`, its `delivery_keys_hash`), at `nowMs`:
 *
 * - the pending key is the one committed to: the renewal was adopted, so
 *   current → previous (superseded now) and pending → current;
 * - the current key is the one committed to: nothing moves;
 * - neither: a credential naming a key this device does not hold. Thrown, never
 *   repaired: deposits sealed to it can be opened by no one, and drawing a key
 *   now would not change what the credential commits to.
 *
 * Then a previous key past `DELIVERY_KEY_RETENTION_MS` is erased. Keyed on the
 * commitment rather than on the adoption event, so a crash between the
 * adoption's transaction and this call is healed by the next call (boot, or
 * the next review).
 */
export async function reconcileDeliveryKeys(
  store: DeliveryKeyStore,
  committed: Uint8Array,
  nowMs: number,
): Promise<DeliveryKeyRing> {
  return (await reconcileDeliveryKeysHeld(store, committed, nowMs)).ring;
}

/**
 * `reconcileDeliveryKeys`, with when the ring it answers stops being the one this store holds by
 * the clock alone (`ringUntilMs`): the previous key's erase at its retention, or never (null). A
 * holder of the ring (`DeliveryKeyMemo`) keeps it no longer than that.
 */
export async function reconcileDeliveryKeysHeld(
  store: DeliveryKeyStore,
  committed: Uint8Array,
  nowMs: number,
): Promise<{ ring: DeliveryKeyRing; ringUntilMs: number | null }> {
  let current = await store.read("delivery_key_current");
  const pending = await store.read("delivery_key_pending");
  if (pending && sameBytes(pending.pair.hash, committed)) {
    if (current && !sameBytes(current.pair.hash, committed)) {
      await store.write("delivery_key_previous", { pair: current.pair, atMs: nowMs });
    }
    current = { pair: pending.pair, atMs: nowMs };
    await store.write("delivery_key_current", current);
    await store.erase("delivery_key_pending");
  }
  if (!current || !sameBytes(current.pair.hash, committed)) {
    throw new SealedSecretError("delivery key: this device holds no key its credential commits to");
  }
  let previous = await store.read("delivery_key_previous");
  if (previous && nowMs - previous.atMs >= DELIVERY_KEY_RETENTION_MS) {
    await store.erase("delivery_key_previous");
    previous = null;
  }
  return {
    ring: { current: current.pair, previous: previous?.pair ?? null },
    ringUntilMs: previous ? previous.atMs + DELIVERY_KEY_RETENTION_MS : null,
  };
}

// ---------------------------------------------------------------------------
// The mailbox peek key (iPhone notification extension, `mailbox-peek`)
// ---------------------------------------------------------------------------

/**
 * The 32-byte Ed25519 seed of this device's PEEK KEY: what the iPhone's
 * notification extension signs `mailbox.peek` with. Minted on this device for
 * that purpose alone (never derived from the account seed or an identity key),
 * its public half registered with the mailbox (`mailbox.register`). One item
 * per account, sealed under the wrap key like the delivery keys; the extension
 * gets its OWN copy through the shared keychain group (`anchat-notify`).
 */
export interface PeekKeyStore {
  read(): Promise<Uint8Array | null>;
  write(seed: Uint8Array): Promise<void>;
  erase(): Promise<void>;
}

const PEEK_KEY_SEED_BYTES = 32;

function peekKeyItem(rootId: string): string {
  if (!rootId) throw new SealedSecretError("peek key: rootId is required");
  return `${DELIVERY_KEY_PREFIX}peek-key-${rootId}`;
}

export function keychainPeekKeyStore(rootId: string, wrapKey: Uint8Array): PeekKeyStore {
  return {
    async read() {
      const sealed = await SecureStore.getItemAsync(peekKeyItem(rootId), KEYCHAIN_OPTS);
      return sealed ? openBytes(sealed, wrapKey, PEEK_KEY_SEED_BYTES) : null;
    },
    async write(seed) {
      if (seed.length !== PEEK_KEY_SEED_BYTES) {
        throw new SealedSecretError(`peek key seed must be ${PEEK_KEY_SEED_BYTES} bytes`);
      }
      await secureStoreSetItem(peekKeyItem(rootId), sealBytes(seed, wrapKey), KEYCHAIN_OPTS);
    },
    async erase() {
      await SecureStore.deleteItemAsync(peekKeyItem(rootId), KEYCHAIN_OPTS);
    },
  };
}

/**
 * A blind token's redeeming half, `t ‖ y` (32 + 64 bytes), or an issuance's
 * pending items (`t ‖ blind` per item), sealed for the token wallet
 * (`TokenWallet`). Opened only to the exact length it was sealed at.
 */
export function sealTokenSecret(bytes: Uint8Array, wrapKey: Uint8Array): string {
  return sealBytes(bytes, wrapKey);
}

export function openTokenSecret(
  sealed: string,
  wrapKey: Uint8Array,
  expectedLength: number,
): Uint8Array {
  return openBytes(sealed, wrapKey, expectedLength);
}
