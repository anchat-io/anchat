/**
 * The anti-rollback anchor.
 *
 * The protocol asks for "a Keychain-backed high-water mark for the send counter that
 * restored state can never regress below". This file is that mark. It is
 * deliberately NOT in SQLite, and the reason is the whole point:
 *
 *   The local database is what a restore brings back. A high-water mark
 *   stored beside the state it guards would be restored WITH it, agree with
 *   it, and prove nothing. The guard has to live somewhere the restore does
 *   not reach.
 *
 * The Keychain is that place on both platforms we ship. The database is
 * excluded from cloud backup and the wrap key is
 * `THIS_DEVICE_ONLY`, so a restore onto a DIFFERENT device already fails
 * closed — the sealed state will not even open. What remains, and what this
 * file exists for, is a restore onto the SAME device: an older copy of the
 * database placed next to a Keychain that never moved. That is the case where
 * a counter goes backwards and XSalsa20-Poly1305 reuses a (key, nonce) pair.
 *
 * ── SHARDS, A HEADER, AND A BOUND ─────────────────────────────────
 *
 * Every peer device is a separate ratchet and every SESSION with that
 * device gets its own mark (see `markKey`). They used to share ONE Keychain
 * item, a JSON map rewritten on every send and never pruned; it passed the
 * ~2048 bytes a Keychain item holds on real phones (2255 B, iPhone 13). So the
 * marks are spread over shards:
 *
 *   `anchat-v2-send-highwater.<root>.h`   the header: `{v, shards, gen}`
 *   `anchat-v2-send-highwater.<root>.<n>` shard n of `shards`: `{entry: mark}`
 *
 * An entry is the first 96 bits of SHA-256(`user|device|session`), base64url —
 * no id in clear — and its shard is the hash's first four bytes (big-endian)
 * mod `shards`. Because the entry IS the hash, a shard's entries can be placed
 * again under another count without knowing the ids they came from.
 *
 * `shards` starts at `INITIAL_SHARDS` and is a power of two. No item is ever
 * written past `ITEM_BYTE_BOUND`: a write that would take a shard past it
 * doubles the count first (as often as needed, up to `MAX_SHARDS`; past that
 * the write is refused by name, `shard_over_bound`, never written large).
 *
 * THE ORDER OF A RE-LAYOUT is what makes a crash harmless. Going from `old` to
 * `new` shards: (1) every shard numbered `old`…`new-1` (items no reader at
 * `old` looks at), (2) the header naming `new`, (3) shards 0…`old-1`, which
 * then drop the entries that moved. Before (2) the header names `old`, whose
 * shards were not touched; after it, every entry's shard at `new` holds its
 * value (from (1), or still in place below `old`). A shard read under a count
 * keeps only the entries that belong to it there: a stray left by an
 * interrupted (3) is a copy that was carried to its shard in (1) and never
 * written since, never above it. Marks never go down.
 *
 * Shards are read LAZILY: the one a mark lives in, the first time that mark is
 * needed. Only a re-layout reads them all.
 *
 * ── THE GENERATION (no per-session prune) ────────────────────────────────────
 *
 * Marks are never deleted one by one: a mark dropped is a session that could
 * be rolled back unseen. They go all together, with the account (Forget), and
 * the header that names them goes with them. The next header draws a new
 * GENERATION, a random id, so each life of the anchors is told apart. The
 * database records the generation it was written under (migration 0308,
 * `RatchetSessionStore`), and `verifySendHighwaterGeneration` refuses a
 * database that names another (`database_rolled_back`: it was restored from
 * before the anchors were reset) or names one where no anchors exist at all
 * (`anchors_missing`). Two facts, two names. A database that names none (a
 * fresh one, or one from before 0308) adopts the one in place: the marks
 * themselves still judge each of its sessions.
 *
 * ── THE LEGACY ITEM ──────────────────────────────────────────────────────────
 *
 * `anchat-v2-send-highwater-<root>` is the single item older builds kept. The
 * first load of an account reads it; when it is there, its marks are hashed
 * into entries, merged with whatever the shards already hold by MAXIMUM,
 * written (shards, then the header), and only then is the item deleted. A
 * crash anywhere repeats the same steps with the same outcome.
 *
 * One promise chain per account (`queue`) carries every read and write, so a
 * read-modify-write never loses an update, and a re-layout never interleaves
 * with a raise. Within one process that is sufficient; there is no second
 * process writing this app's Keychain.
 *
 * ── RAISE AFTER THE COMMIT, NEVER BEFORE ─────────────────────────────────────
 *
 * The order is not a preference. Raise the mark before the transaction that
 * persists the state and a rolled-back transaction leaves the mark one ahead
 * of a state that never sent anything — and the next load refuses to send,
 * forever, over a message that was never emitted. Raise it after the commit
 * and the worst a crash can do is leave the mark one BEHIND, which the state's
 * own `sendHighwater` covers on load. `RatchetSessionStore` enforces this
 * ordering; see its header.
 *
 * NO SILENT FALLBACK. A Keychain that will not answer, or an item that does
 * not parse, means we cannot prove the state in front of us was not rolled
 * back — so every read and write here throws rather than returning a zero that
 * would read as "nothing sent yet" and wave a restored session through.
 */

import * as SecureStore from "expo-secure-store";
import { randomBytes, sha256 } from "@/data/crypto/core";
import { fromBase64UrlExact, toBase64Url } from "@/data/crypto/utils/encoding";
import {
  secureStoreByteLength,
  secureStoreSetItem,
} from "@/infrastructure/keychain/secureStoreWrite";
import { logger } from "@/infrastructure/logger";

const LEGACY_PREFIX = "anchat-v2-send-highwater-";
const PREFIX = "anchat-v2-send-highwater.";

/** The shard count of a new header. A power of two, so a doubling splits each shard in two. */
export const SEND_HIGHWATER_INITIAL_SHARDS = 16;
/**
 * The largest value written to any item. expo-secure-store warns past 2048 B and a
 * future SDK may refuse; 1500 leaves room for the item's own overhead. ~26 B an
 * entry: ~55 marks a shard, ~880 sessions before the first doubling.
 */
export const SEND_HIGHWATER_ITEM_BOUND = 1500;
/** Past this the layout is pathological (tens of thousands of sessions): refused by name. */
export const SEND_HIGHWATER_MAX_SHARDS = 1024;

const ENTRY_BYTES = 12; // 96 bits of SHA-256
const GENERATION_BYTES = 16;
const HEADER_VERSION = 1;

/** The Keychain item names of one account — exported for specs and nothing else. */
export const sendHighwaterItems = {
  legacy: (rootId: string) => LEGACY_PREFIX + rootId,
  header: (rootId: string) => `${PREFIX}${rootId}.h`,
  shard: (rootId: string, n: number) => `${PREFIX}${rootId}.${n}`,
};

/**
 * Same accessibility as the wrap key and the seed. Anything stricter repeats
 * an old bug (a VoIP-woken locked device could not read its own keys); anything
 * looser would put the mark in a backup, where a restore would bring back the
 * very value it exists to outlive.
 */
const KEYCHAIN_OPTS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

/**
 * Why the anchors refused. `database_rolled_back` and `anchors_missing` are the
 * generation's two refusals; `shard_over_bound` a layout that cannot fit.
 */
export type SendHighwaterRefusal =
  | "invalid_argument"
  | "keychain_unreadable"
  | "keychain_unwritable"
  | "corrupt"
  | "shard_over_bound"
  | "database_rolled_back"
  | "anchors_missing";

export class SendHighwaterError extends Error {
  constructor(
    readonly reason: SendHighwaterRefusal,
    message: string,
  ) {
    super(message);
    this.name = "SendHighwaterError";
  }
}

interface Header {
  shards: number;
  generation: string;
}

/** Entry (16 base64url chars) → mark. */
type Shard = Map<string, number>;

/** What this process holds of one account's anchors. */
interface Anchors {
  header: Header;
  /** Shards read so far, by number, under `header.shards`. */
  shards: Map<number, Shard>;
}

/** `null`: no header and no legacy item — this account's anchors were never written. */
const accounts = new Map<string, Anchors | null>();

/**
 * One promise chain per account. Read-modify-write on shared items is a lost
 * update waiting to happen — and a lost update here lowers a security bound,
 * which is the one direction it must never move. Sends to different peers run
 * concurrently in the outbox, so this is an ordinary case, not a rare one.
 */
const queues = new Map<string, Promise<unknown>>();

function queue<T>(rootId: string, work: () => Promise<T>): Promise<T> {
  const previous = queues.get(rootId) ?? Promise.resolve();
  // `catch` keeps one failure from poisoning every later write; the failure
  // still reaches its own caller through `next`.
  const next = previous.then(work, work);
  queues.set(
    rootId,
    next.catch(() => undefined),
  );
  return next;
}

/**
 * Keyed on the SESSION, not the device.
 *
 * The protocol prunes idle sessions and re-establishes them with a fresh PQXDH, and the
 * new session legitimately starts its send counter at zero. A mark keyed on
 * the device alone would outlive the session it guarded and refuse every
 * re-established one forever — turning a documented lifecycle into a dead
 * conversation. Keyed on the session, a restored copy of THAT session still
 * finds its own mark (the id comes from `RK₀`, which a restore brings back),
 * which is the case the guard exists for.
 */
function markKey(peerUserId: string, peerDeviceId: string, sessionId: string): string {
  return `${peerUserId}|${peerDeviceId}|${sessionId}`;
}

/** The stored name of a mark: 96 bits of its key's SHA-256, base64url. */
function entryOf(key: string): string {
  return toBase64Url(sha256(new TextEncoder().encode(key)).subarray(0, ENTRY_BYTES));
}

/** The shard an entry lives in under `shards`; null for a string that is no entry. */
function shardOf(entry: string, shards: number): number | null {
  const bytes = fromBase64UrlExact(entry, ENTRY_BYTES);
  if (!bytes) return null;
  const head = ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
  return head % shards;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function readItem(key: string): Promise<string | null> {
  try {
    return await SecureStore.getItemAsync(key, KEYCHAIN_OPTS);
  } catch (err) {
    throw new SendHighwaterError(
      "keychain_unreadable",
      `could not read the send high-water item ${key}: ${messageOf(err)}`,
    );
  }
}

async function writeItem(key: string, value: string): Promise<void> {
  // The bound is checked before every write, header included: no item is ever
  // stored past it.
  const bytes = secureStoreByteLength(value);
  if (bytes > SEND_HIGHWATER_ITEM_BOUND) {
    throw new SendHighwaterError(
      "shard_over_bound",
      `refusing to write ${bytes} B to ${key}: past the ${SEND_HIGHWATER_ITEM_BOUND} B bound`,
    );
  }
  try {
    await secureStoreSetItem(key, value, KEYCHAIN_OPTS);
  } catch (err) {
    throw new SendHighwaterError(
      "keychain_unwritable",
      `could not write the send high-water item ${key}: ${messageOf(err)}`,
    );
  }
}

function isNonNegativeInt(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

function parseHeader(rootId: string, raw: string): Header {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SendHighwaterError("corrupt", `the send high-water header of ${rootId} is not JSON`);
  }
  const h = parsed as { v?: unknown; shards?: unknown; gen?: unknown } | null;
  const shards = h?.shards;
  const valid =
    typeof h === "object" &&
    h !== null &&
    h.v === HEADER_VERSION &&
    typeof shards === "number" &&
    Number.isInteger(shards) &&
    shards >= SEND_HIGHWATER_INITIAL_SHARDS &&
    shards <= SEND_HIGHWATER_MAX_SHARDS &&
    (shards & (shards - 1)) === 0 &&
    typeof h.gen === "string" &&
    fromBase64UrlExact(h.gen, GENERATION_BYTES) !== null;
  if (!valid) {
    throw new SendHighwaterError("corrupt", `the send high-water header of ${rootId} is malformed`);
  }
  return { shards: shards as number, generation: h!.gen as string };
}

function serializeHeader(header: Header): string {
  return JSON.stringify({ v: HEADER_VERSION, shards: header.shards, gen: header.generation });
}

/**
 * A shard as read under `shards`. An item that does not parse is corruption or
 * tampering (this code alone writes it) and throws. An entry that belongs to
 * another shard under this count is a stray of an interrupted re-layout (see
 * the header) and is left out: its shard holds it at or above that value.
 */
function parseShard(rootId: string, n: number, shards: number, raw: string): Shard {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SendHighwaterError("corrupt", `send high-water shard ${n} of ${rootId} is not JSON`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new SendHighwaterError(
      "corrupt",
      `send high-water shard ${n} of ${rootId} is not an object`,
    );
  }
  const shard: Shard = new Map();
  for (const [entry, value] of Object.entries(parsed as Record<string, unknown>)) {
    const home = shardOf(entry, shards);
    if (home === null || !isNonNegativeInt(value)) {
      throw new SendHighwaterError(
        "corrupt",
        `send high-water shard ${n} of ${rootId} holds ${entry}=${String(value)}`,
      );
    }
    if (home === n) shard.set(entry, value);
  }
  return shard;
}

function serializeShard(shard: Shard): string {
  return JSON.stringify(Object.fromEntries(shard));
}

/** The legacy single item's marks, hashed into entries. Strict, as it always was. */
function parseLegacy(rootId: string, raw: string): Shard {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SendHighwaterError(
      "corrupt",
      `the legacy send high-water marks for ${rootId} are not valid JSON`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new SendHighwaterError(
      "corrupt",
      `the legacy send high-water marks for ${rootId} are not an object`,
    );
  }
  const entries: Shard = new Map();
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!isNonNegativeInt(value)) {
      throw new SendHighwaterError(
        "corrupt",
        `legacy send high-water mark for ${key} is ${String(value)}, not a non-negative integer`,
      );
    }
    const entry = entryOf(key);
    entries.set(entry, Math.max(entries.get(entry) ?? 0, value));
  }
  return entries;
}

async function loadShard(rootId: string, anchors: Anchors, n: number): Promise<Shard> {
  const held = anchors.shards.get(n);
  if (held) return held;
  const raw = await readItem(sendHighwaterItems.shard(rootId, n));
  const shard = raw === null ? new Map() : parseShard(rootId, n, anchors.header.shards, raw);
  anchors.shards.set(n, shard);
  return shard;
}

/** Every entry of every shard — what a re-layout or a migration starts from. */
async function loadAll(rootId: string, anchors: Anchors): Promise<Shard> {
  const all: Shard = new Map();
  for (let n = 0; n < anchors.header.shards; n++) {
    for (const [entry, mark] of await loadShard(rootId, anchors, n)) {
      all.set(entry, Math.max(all.get(entry) ?? 0, mark));
    }
  }
  return all;
}

/** `entries` grouped under `shards`. */
function group(entries: Shard, shards: number): Shard[] {
  const groups: Shard[] = Array.from({ length: shards }, () => new Map());
  for (const [entry, mark] of entries) groups[shardOf(entry, shards)!].set(entry, mark);
  return groups;
}

/**
 * Write `entries` as a whole layout, starting from `from` shards (null: no
 * header yet), doubling until every shard fits. The order is the module
 * header's: the shards no reader at `from` looks at, the header, then the rest.
 * Returns the anchors as written. Nothing is written when no count fits.
 */
async function writeLayout(
  rootId: string,
  from: number | null,
  generation: string,
  entries: Shard,
): Promise<Anchors> {
  let shards = from ?? SEND_HIGHWATER_INITIAL_SHARDS;
  let groups = group(entries, shards);
  let serialized = groups.map(serializeShard);
  while (serialized.some(s => secureStoreByteLength(s) > SEND_HIGHWATER_ITEM_BOUND)) {
    if (shards * 2 > SEND_HIGHWATER_MAX_SHARDS) {
      logger.error("send_highwater.shard_over_bound", null, {
        shards,
        entries: entries.size,
      });
      throw new SendHighwaterError(
        "shard_over_bound",
        `the send high-water marks of ${rootId} (${entries.size}) do not fit ` +
          `${SEND_HIGHWATER_MAX_SHARDS} shards of ${SEND_HIGHWATER_ITEM_BOUND} B`,
      );
    }
    shards *= 2;
    groups = group(entries, shards);
    serialized = groups.map(serializeShard);
  }

  // Shards below `below` are the ones the header in place already names.
  const below = from ?? 0;
  for (let n = below; n < shards; n++) {
    await writeItem(sendHighwaterItems.shard(rootId, n), serialized[n]);
  }
  const header: Header = { shards, generation };
  if (from !== shards) await writeItem(sendHighwaterItems.header(rootId), serializeHeader(header));
  for (let n = 0; n < below; n++) {
    await writeItem(sendHighwaterItems.shard(rootId, n), serialized[n]);
  }
  if (from !== null && from !== shards) {
    logger.info("send_highwater.shards_doubled", { from, to: shards });
  }
  return { header, shards: new Map(groups.map((g, n) => [n, g])) };
}

function newGeneration(): string {
  return toBase64Url(randomBytes(GENERATION_BYTES));
}

/**
 * The account's anchors, read once per process: the header, and — every time
 * an account is first loaded — the legacy item, folded in and deleted when it
 * is still there (see the module header). Runs inside `queue` only.
 */
async function loadAnchors(rootId: string): Promise<Anchors | null> {
  if (accounts.has(rootId)) return accounts.get(rootId)!;

  const rawHeader = await readItem(sendHighwaterItems.header(rootId));
  let anchors: Anchors | null =
    rawHeader === null ? null : { header: parseHeader(rootId, rawHeader), shards: new Map() };

  const rawLegacy = await readItem(sendHighwaterItems.legacy(rootId));
  if (rawLegacy !== null) {
    const merged = parseLegacy(rootId, rawLegacy);
    if (anchors) {
      for (const [entry, mark] of await loadAll(rootId, anchors)) {
        merged.set(entry, Math.max(merged.get(entry) ?? 0, mark));
      }
    }
    anchors = await writeLayout(
      rootId,
      anchors?.header.shards ?? null,
      anchors?.header.generation ?? newGeneration(),
      merged,
    );
    try {
      await SecureStore.deleteItemAsync(sendHighwaterItems.legacy(rootId), KEYCHAIN_OPTS);
    } catch (err) {
      // The marks are in the shards already; the next load folds the item in again (by
      // maximum, so to the same values) and retries the delete.
      throw new SendHighwaterError(
        "keychain_unwritable",
        `could not delete the legacy send high-water item of ${rootId}: ${messageOf(err)}`,
      );
    }
    logger.info("send_highwater.legacy_migrated", {
      marks: merged.size,
      shards: anchors.header.shards,
    });
  }

  accounts.set(rootId, anchors);
  return anchors;
}

/** A header for an account that has none: empty shards need no item. */
async function createAnchors(rootId: string): Promise<Anchors> {
  const header: Header = { shards: SEND_HIGHWATER_INITIAL_SHARDS, generation: newGeneration() };
  await writeItem(sendHighwaterItems.header(rootId), serializeHeader(header));
  const anchors: Anchors = { header, shards: new Map() };
  accounts.set(rootId, anchors);
  return anchors;
}

/**
 * Hold the database's recorded generation against the Keychain's — the check
 * a restored database cannot pass (see the module header). Returns the
 * Keychain's generation; a caller whose database recorded none adopts it.
 *
 * An account with no anchors yet and a database that recorded none gets its
 * header now, so the two agree from the first open.
 */
export async function verifySendHighwaterGeneration(
  rootId: string,
  recorded: string | null,
): Promise<string> {
  if (!rootId) {
    throw new SendHighwaterError("invalid_argument", "verifySendHighwaterGeneration: rootId");
  }
  return queue(rootId, async () => {
    const anchors = await loadAnchors(rootId);
    if (anchors === null) {
      if (recorded !== null) {
        // MUTATION: accepted — a database that recorded anchors opens beside none and
        // every one of its sessions reads a zero mark.
        logger.error("send_highwater.anchors_missing", null, { recorded });
        throw new SendHighwaterError(
          "anchors_missing",
          `the database recorded send high-water generation ${recorded} but the Keychain ` +
            `holds no anchors for ${rootId}: the bound of its sessions cannot be proved`,
        );
      }
      return (await createAnchors(rootId)).header.generation;
    }
    const current = anchors.header.generation;
    if (recorded !== null && recorded !== current) {
      // MUTATION: accepted — a database from before a reset opens beside the new anchors.
      logger.error("send_highwater.database_rolled_back", null, { recorded, current });
      throw new SendHighwaterError(
        "database_rolled_back",
        `the database was written under send high-water generation ${recorded}, the Keychain ` +
          `holds ${current}: it was restored from before the anchors were reset`,
      );
    }
    return current;
  });
}

/**
 * The highest send count this install has ever reached on one session.
 *
 * Zero means that session has never sent — which is true both for a peer we
 * have not written to and for an account whose marks were destroyed with its
 * keys. Both are cases where nothing can be decrypted anyway, so zero is a
 * fact here, not a fallback.
 */
export async function readSendHighwater(
  rootId: string,
  peerUserId: string,
  peerDeviceId: string,
  sessionId: string,
): Promise<number> {
  if (!rootId) throw new SendHighwaterError("invalid_argument", "readSendHighwater: rootId");
  return queue(rootId, async () => {
    const anchors = await loadAnchors(rootId);
    if (anchors === null) return 0;
    const entry = entryOf(markKey(peerUserId, peerDeviceId, sessionId));
    const shard = await loadShard(rootId, anchors, shardOf(entry, anchors.header.shards)!);
    return shard.get(entry) ?? 0;
  });
}

/**
 * Move one session's mark up to `value`, never down.
 *
 * Call this AFTER the transaction that persisted the state has committed —
 * see the module header for what raising it early costs. A value at or below
 * the current mark writes nothing: the Keychain is not touched for a send that
 * has already been accounted for, which is what makes a redelivered or
 * retried save free.
 */
export async function raiseSendHighwater(
  rootId: string,
  peerUserId: string,
  peerDeviceId: string,
  sessionId: string,
  value: number,
): Promise<void> {
  if (!rootId) throw new SendHighwaterError("invalid_argument", "raiseSendHighwater: rootId");
  if (!isNonNegativeInt(value)) {
    throw new SendHighwaterError(
      "invalid_argument",
      `raiseSendHighwater: ${String(value)} is not a send count`,
    );
  }

  await queue(rootId, async () => {
    const anchors = (await loadAnchors(rootId)) ?? (await createAnchors(rootId));
    const entry = entryOf(markKey(peerUserId, peerDeviceId, sessionId));
    const n = shardOf(entry, anchors.header.shards)!;
    const shard = await loadShard(rootId, anchors, n);
    if ((shard.get(entry) ?? 0) >= value) return;

    // The held copies are replaced only after the write landed. A mark that
    // only ever lived in memory would be lost on the next launch while the
    // database remembered the send — the exact disagreement this file exists
    // to detect, manufactured by the file itself.
    const updated: Shard = new Map(shard).set(entry, value);
    const serialized = serializeShard(updated);
    if (secureStoreByteLength(serialized) <= SEND_HIGHWATER_ITEM_BOUND) {
      await writeItem(sendHighwaterItems.shard(rootId, n), serialized);
      anchors.shards.set(n, updated);
      return;
    }
    const all = await loadAll(rootId, anchors);
    all.set(entry, value);
    try {
      accounts.set(
        rootId,
        await writeLayout(rootId, anchors.header.shards, anchors.header.generation, all),
      );
    } catch (err) {
      // A layout that failed part-way left the Keychain readable (see the
      // header) but not necessarily as held here: read it afresh next time.
      accounts.delete(rootId);
      throw err;
    }
  });
}

/**
 * Erase this account's marks (Forget / vanish): every shard up to TWICE the
 * recorded count (a doubling interrupted before its header wrote shards
 * there), the legacy item, and the header LAST, so an erase that stops
 * part-way still knows the count when it is run again. There is no
 * enumeration API: the count is the only way to find the shards.
 *
 * Runs in the same purge as the wrap key: the marks guard state that is being
 * deleted, and a mark that outlived its account would refuse the first send of
 * whatever account next took the same rootId.
 */
export async function destroySendHighwaters(rootId: string): Promise<void> {
  await queue(rootId, async () => {
    accounts.delete(rootId);
    const rawHeader = await readItem(sendHighwaterItems.header(rootId));
    let shards: number;
    if (rawHeader === null) {
      // A first layout written before its header (an interrupted migration).
      shards = SEND_HIGHWATER_INITIAL_SHARDS;
    } else {
      try {
        shards = parseHeader(rootId, rawHeader).shards;
      } catch (err) {
        // The count is unreadable: every count there could be.
        logger.error("send_highwater.destroy_header_unreadable", err);
        shards = SEND_HIGHWATER_MAX_SHARDS;
      }
    }
    for (let n = 0; n < shards * 2; n++) {
      await SecureStore.deleteItemAsync(sendHighwaterItems.shard(rootId, n), KEYCHAIN_OPTS);
    }
    await SecureStore.deleteItemAsync(sendHighwaterItems.legacy(rootId), KEYCHAIN_OPTS);
    await SecureStore.deleteItemAsync(sendHighwaterItems.header(rootId), KEYCHAIN_OPTS);
    accounts.delete(rootId);
  });
}

/** Test seam: drop the in-memory copy so the next read goes to the Keychain. */
export function __resetSendHighwaterCache(): void {
  accounts.clear();
  queues.clear();
}
