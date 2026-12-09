/**
 * The history keys an own device hands a device added to the account, in one package
 * (`archive.keys`, a delivery-plane control sealed pairwise to that device alone).
 *
 * A PACKAGE IS ONE OR MORE PARTS, each self-contained. A part is one deposit of at most
 * `DEPOSIT_MAX_CLASSES` classes, so its sealed layer is bounded by a number DERIVED from the
 * wire facts (`ARCHIVE_KEY_PART_MAX_LAYER_BYTES`, `scripts/wire-sizes-codegen.mjs`): about 490
 * keys a part, so most accounts' history is one part. Nothing is reassembled: a part names its
 * package, its place and how many there are, and a part lost costs only its own keys (the new
 * device asks for those as it asks for any key it does not hold).
 *
 *   [ format = "1", package_id (16 bytes), part_index (1..n), part_count (n),
 *     [ [ conversation_id, [ [ key_id (32), key (32), group_state_hash (32) or empty ], … ] ], … ] ]
 *
 * each list canonically framed (`canonicalBytes`), as every other format of v2.
 *
 * The reader refuses by name: a format this build does not know (a fact about this build, the
 * event dropped, never half-read), a part that is not this shape, an empty list, a key twice.
 * A key whose id is not the hash of its key is refused alone (`verifyArchiveKeyPart`): the rest
 * of the part stands.
 *
 * Not an account record: records are sealed under a root the 12 words derive, so keys there
 * would be readable without an existing device's approval.
 */
import { canonicalBytes, parseCanonical } from "./canonical";
import { openHandedArchiveKey, ARCHIVE_KEY_BYTES, ARCHIVE_KEY_ID_BYTES } from "./archiveKey";
import { KNOWN_SUITES, SUITE_2_EXTENSIONS_RESERVE_BYTES } from "./cipherSuite";
import { dmControlLabel } from "./dmEvent";
import { ARCHIVE_KEY_PART_MAX_LAYER_BYTES } from "./wireSizes.gen";
import { fromBase64, toBase64, toHex } from "../utils/encoding";

/** The one format this build writes and reads. */
export const ARCHIVE_KEY_PACKAGE_FORMAT = 1;

/** A package's id: 16 random bytes, the same on each of its parts. */
export const ARCHIVE_KEY_PACKAGE_ID_BYTES = 16;

/** The group state hash a key may carry (its era as the holder knew it). */
const GROUP_STATE_HASH_BYTES = 32;

/** One key, as the store holds its id and era (base64) and as it opens (bytes). */
export interface PackagedKey {
  keyId: string;
  key: Uint8Array;
  groupStateHash: string | null;
}

/** The keys of one conversation inside a part. */
export interface PackagedConversation {
  conversationId: string;
  keys: PackagedKey[];
}

export interface ArchiveKeyPart {
  /** Hex of the package's 16 bytes. */
  packageId: string;
  /** 1..partCount. */
  partIndex: number;
  partCount: number;
  conversations: PackagedConversation[];
}

export type ArchiveKeyPackageRefusal = "format-unknown" | "malformed" | "duplicate" | "empty";

/** A part refused whole, by name. */
export class ArchiveKeyPackageError extends Error {
  constructor(
    readonly reason: ArchiveKeyPackageRefusal,
    detail: string,
  ) {
    super(`archive key package: ${detail} [${reason}]`);
    this.name = "ArchiveKeyPackageError";
  }
}

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

/** The label the part travels under (`anchat-dm-archive.keys-v1`, content-padded). */
const LABEL = dmControlLabel("archive.keys");
/** The suite field the seal writes, at its widest over the suites this build knows. */
const SUITE_DIGITS = Math.max(...KNOWN_SUITES.map(s => String(s.id).length));
/** A DM event's id: 32 hex digits. */
const EVENT_ID_CHARS = 32;

/**
 * The framed length of the sealed layer that carries `innerBytes` of a part, the certificate
 * in it at its real worst case (`SUITE_2_EXTENSIONS_RESERVE_BYTES`, the list a seal writes):
 * the pad's length field, the extension list's frame, and the labelled content
 * `[label, suite, [event_id, "", inner]]` (`encodeDmControlBytes`, `withSenderExtensions`).
 * Content-padded, so the layer is `padmeLength` of it.
 */
export function archiveKeyPartLayerFramed(innerBytes: number): number {
  const payload = 4 + EVENT_ID_CHARS + 4 + 0 + 4 + innerBytes;
  const content = 4 + enc.encode(LABEL).length + 4 + SUITE_DIGITS + 4 + payload;
  return 4 + (4 + SUITE_2_EXTENSIONS_RESERVE_BYTES) + (4 + content);
}

/** The most bytes of a part's encoding one deposit carries. */
export const ARCHIVE_KEY_PART_MAX_INNER_BYTES =
  ARCHIVE_KEY_PART_MAX_LAYER_BYTES - archiveKeyPartLayerFramed(0);

const framed = (n: number) => 4 + n;
const keyEntryBytes = (k: PackagedKey) =>
  framed(
    framed(ARCHIVE_KEY_ID_BYTES) +
      framed(ARCHIVE_KEY_BYTES) +
      framed(k.groupStateHash === null ? 0 : GROUP_STATE_HASH_BYTES),
  );
/** A conversation's entry before its keys: its frame, its id, its key list's frame. */
const conversationBaseBytes = (conversationId: string) =>
  4 + framed(enc.encode(conversationId).length) + 4;

/**
 * Cut every held key into parts at the derived bound, each part self-contained: a
 * conversation whose keys do not fit what is left of a part goes on in the next, under its
 * id again, so no key is in two parts and none is left out. `conversations` in the order the
 * keys are to arrive (by conversation, then age). Empty in, nothing out.
 */
export function cutArchiveKeyPackage(
  conversations: readonly PackagedConversation[],
  packageId: Uint8Array,
): Uint8Array[] {
  if (packageId.length !== ARCHIVE_KEY_PACKAGE_ID_BYTES) {
    throw new ArchiveKeyPackageError("malformed", "a package id is 16 bytes");
  }
  const total = conversations.reduce((n, c) => n + c.keys.length, 0);
  if (total === 0) return [];
  // The header at its widest: the index and the count each as many digits as the keys
  // (there are never more parts than keys).
  const digits = String(total).length;
  const header =
    framed(String(ARCHIVE_KEY_PACKAGE_FORMAT).length) +
    framed(ARCHIVE_KEY_PACKAGE_ID_BYTES) +
    framed(digits) +
    framed(digits) +
    4;
  const room = ARCHIVE_KEY_PART_MAX_INNER_BYTES - header;
  const parts: PackagedConversation[][] = [];
  let current: PackagedConversation[] = [];
  let used = 0;
  for (const conv of conversations) {
    const base = conversationBaseBytes(conv.conversationId);
    let open: PackagedConversation | null = null;
    for (const key of conv.keys) {
      const add = keyEntryBytes(key) + (open ? 0 : base);
      if (base + keyEntryBytes(key) > room) {
        throw new ArchiveKeyPackageError("malformed", "one key does not fit a part");
      }
      // MUTATION: `used + add > room + keyEntryBytes(key)` — a part one key over the bound
      //   spans one deposit class more than the most a deposit may.
      if (used + add > room) {
        parts.push(current);
        current = [];
        used = 0;
        open = null;
      }
      if (!open) {
        open = { conversationId: conv.conversationId, keys: [] };
        current.push(open);
        used += base;
      }
      open.keys.push(key);
      used += keyEntryBytes(key);
    }
  }
  if (current.length > 0) parts.push(current);
  return parts.map((convs, i) => encodeArchiveKeyPart(packageId, i + 1, parts.length, convs));
}

function encodeArchiveKeyPart(
  packageId: Uint8Array,
  partIndex: number,
  partCount: number,
  conversations: readonly PackagedConversation[],
): Uint8Array {
  return canonicalBytes([
    String(ARCHIVE_KEY_PACKAGE_FORMAT),
    packageId,
    String(partIndex),
    String(partCount),
    canonicalBytes(
      conversations.map(c =>
        canonicalBytes([
          c.conversationId,
          canonicalBytes(
            c.keys.map(k =>
              canonicalBytes([
                fromBase64(k.keyId),
                k.key,
                k.groupStateHash === null ? new Uint8Array(0) : fromBase64(k.groupStateHash),
              ]),
            ),
          ),
        ]),
      ),
    ),
  ]);
}

function frames(bytes: Uint8Array, what: string): Uint8Array[] {
  try {
    return parseCanonical(bytes);
  } catch {
    throw new ArchiveKeyPackageError("malformed", `${what} is not framed`);
  }
}

function text(bytes: Uint8Array, what: string): string {
  try {
    return dec.decode(bytes);
  } catch {
    throw new ArchiveKeyPackageError("malformed", `${what} is not text`);
  }
}

function count(bytes: Uint8Array, what: string): number {
  const s = text(bytes, what);
  if (!/^[1-9][0-9]{0,8}$/.test(s)) {
    throw new ArchiveKeyPackageError("malformed", `${what} is not a count`);
  }
  return Number(s);
}

/**
 * Read a part: its shape alone (`verifyArchiveKeyPart` judges each key). Throws
 * `ArchiveKeyPackageError` by name.
 */
export function decodeArchiveKeyPart(bytes: Uint8Array): ArchiveKeyPart {
  const f = frames(bytes, "the part");
  if (f.length < 1) throw new ArchiveKeyPackageError("malformed", "no format");
  const format = text(f[0], "the format");
  // A newer format is a fact about this build: said by name, never half-read.
  // MUTATION: read as format 1 — a part of a later shape is read with this build's rules.
  if (format !== String(ARCHIVE_KEY_PACKAGE_FORMAT)) {
    throw new ArchiveKeyPackageError(
      "format-unknown",
      `format ${format} is not one this build reads`,
    );
  }
  if (f.length !== 5) throw new ArchiveKeyPackageError("malformed", "not five fields");
  if (f[1].length !== ARCHIVE_KEY_PACKAGE_ID_BYTES) {
    throw new ArchiveKeyPackageError("malformed", "the package id is not 16 bytes");
  }
  const partIndex = count(f[2], "the part index");
  const partCount = count(f[3], "the part count");
  if (partIndex > partCount) {
    throw new ArchiveKeyPackageError("malformed", "the part index is past the count");
  }
  const convFrames = frames(f[4], "the conversations");
  if (convFrames.length === 0) throw new ArchiveKeyPackageError("empty", "no conversation");
  const seenConversations = new Set<string>();
  const conversations: PackagedConversation[] = convFrames.map(cf => {
    const c = frames(cf, "a conversation");
    if (c.length !== 2) throw new ArchiveKeyPackageError("malformed", "a conversation's shape");
    const conversationId = text(c[0], "a conversation id");
    if (conversationId === "") throw new ArchiveKeyPackageError("malformed", "an empty id");
    if (seenConversations.has(conversationId)) {
      throw new ArchiveKeyPackageError("duplicate", "a conversation twice in one part");
    }
    seenConversations.add(conversationId);
    const keyFrames = frames(c[1], "a key list");
    if (keyFrames.length === 0)
      throw new ArchiveKeyPackageError("empty", "a conversation with no key");
    const seenKeys = new Set<string>();
    const keys = keyFrames.map(kf => {
      const k = frames(kf, "a key");
      if (
        k.length !== 3 ||
        k[0].length !== ARCHIVE_KEY_ID_BYTES ||
        k[1].length !== ARCHIVE_KEY_BYTES ||
        (k[2].length !== 0 && k[2].length !== GROUP_STATE_HASH_BYTES)
      ) {
        throw new ArchiveKeyPackageError("malformed", "a key's shape");
      }
      const keyId = toBase64(k[0]);
      if (seenKeys.has(keyId)) throw new ArchiveKeyPackageError("duplicate", "a key twice");
      seenKeys.add(keyId);
      return {
        keyId,
        key: k[1],
        groupStateHash: k[2].length === 0 ? null : toBase64(k[2]),
      };
    });
    return { conversationId, keys };
  });
  return { packageId: toHex(f[1]), partIndex, partCount, conversations };
}

/** A key of a part this device may store, and the keys it refused, each by name. */
export interface VerifiedArchiveKeyPart {
  keys: Array<{ conversationId: string } & PackagedKey>;
  refused: Array<{ conversationId: string; keyId: string; reason: "id-mismatch" }>;
}

/**
 * Each key's id against the hash of its key for its conversation (`openHandedArchiveKey`). A
 * key that is not what its id says is refused alone; the others stand.
 */
export function verifyArchiveKeyPart(part: ArchiveKeyPart): VerifiedArchiveKeyPart {
  const out: VerifiedArchiveKeyPart = { keys: [], refused: [] };
  for (const conv of part.conversations) {
    for (const key of conv.keys) {
      try {
        openHandedArchiveKey({
          groupId: conv.conversationId,
          keyId: fromBase64(key.keyId),
          key: key.key,
        });
      } catch {
        out.refused.push({
          conversationId: conv.conversationId,
          keyId: key.keyId,
          reason: "id-mismatch",
        });
        continue;
      }
      out.keys.push({ conversationId: conv.conversationId, ...key });
    }
  }
  return out;
}
