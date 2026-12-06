/**
 * THE OWN-DEVICE KEYRING.
 *
 * A device of an account holds one profile key per (owner, tier) other accounts
 * granted it. A NEW device of the account must reach all of them without opening a
 * chat — and the first design mailed them, which cannot scale: a control envelope
 * holds only a handful of them (`controlPayloadCapacity`) and the mailbox keeps a few
 * pending envelopes per device pair (`maxPendingPerPair`), so a bundle that grows
 * with the contacts cannot travel as mail (tests/specs/padding.test.ts pins both). The mail carries only
 * what is bounded (the root and the pair code, `profileGrant.ts`); the contacts'
 * keys live in ONE object per account on the server, which cannot read it:
 *
 *   key       = HKDF-SHA-256(ikm = the CURRENT profile root K_p, salt = "",
 *                            info = canonicalBytes("anchat-profile-keyring-v1", user_id, epoch))
 *   plaintext = canonicalBytes("anchat-profile-keyring-v2", suite, user_id, epoch, version,
 *                              n, n × (owner, tier, epoch, key),
 *                              m, m × (owner, version, read_min, display_name, username,
 *                                      avatar_kind, avatar_ref, avatar_key))
 *               → Padmé CONTENT padding (padding.ts) → secretbox, 24-byte nonce first
 *
 * THE LAST-READ PROFILES (format 2). A key is not a name: a new device
 * that holds a contact's key reads the contact's profile through the contact's door, and
 * a contact with no live device (it did Forget on its only phone) has no door open
 * anywhere — the new device drew "User" where the account's other phone, which read the
 * profile before, drew the name. So beside the keys the keyring carries, per owner, the
 * last profile any device of the account READ (`ProfileSnapshot`: the version it came
 * from, when it was read, the display name, the username only if it was a verified
 * handle, the avatar). The merge is per owner, the higher version winning (a snapshot
 * never stands for a profile older than one a device read). A snapshot is a sibling's
 * word, not a blob: no signature of the owner comes with it, so the reader draws it as
 * a name and never as a profile whose flags it acts on (`profile-from-sibling`).
 *
 * THE BOUNDS. Keys first, every one (at most `MAX_KEYRING_ENTRIES`, each ≤ 95 framed
 * bytes: 760,000 at the worst). Snapshots fill what is left of
 * `MAX_KEYRING_PLAINTEXT_BYTES` — the largest framed plaintext whose Padmé class still
 * fits `MAX_KEYRING_BASE64` — in a fixed order every device computes alike (the most
 * recently read first, then the owner id), so two devices never take turns writing two
 * different selections. A snapshot that does not fit is left out and counted
 * (`snapshotsLeftOut`), never a refusal of the keys. A snapshot is ≤ 541 framed bytes at
 * the worst of every field and about 190 for a typical one (a 14-character name, a
 * 7-character handle, an uploaded avatar's CID and key). With one key per contact, every
 * snapshot fits up to ~3,600 contacts (typical) or ~1,600 (every field at its worst);
 * beside 8000 keys at their worst, ~1,500 typical or ~530 worst snapshots fit.
 *
 * THE FORMAT IS THE LABEL. This build seals format 2 and reads formats 1 and 2. Format 1
 * (older builds) is a strict prefix of format 2: the same six header frames and
 * n × (owner, tier, epoch, key), and nothing after them. It is read as what it is, keys with
 * no snapshots (`OpenedKeyring.format` 1), and MERGED like any keyring — never written over
 * as unreadable, which dropped the keys only the server's keyring held. One
 * reading of the frames, not a second stack: the snapshot section is simply absent. A keyring
 * of any other format (`anchat-profile-keyring-vN`) is `KeyringFormatError` by name — a newer
 * one is a fact about this build (update the app), never a decrypt failure and never read as
 * keys. Rollout: a build before this one reads format 2 as malformed and writes format 1 over
 * it with the keys IT holds; this build then merges that back (nothing is lost on this side),
 * but two devices of one account on the two builds keep rewriting each other until the older
 * one is updated.
 *
 * WHAT IS BOUND, AND WHERE. The cipher-suite id, the account, the epoch and the
 * version are inside the SEALED bytes; the server keeps the same four in the clear
 * (`suite`, `epoch`, `version` columns) and the reader compares them — a gateway
 * that serves one account's keyring as another's, or an old version as the current
 * one, fails that comparison, not a decryption. An unknown suite is
 * `UnsupportedSuiteError` by name, never a decrypt failure.
 *
 * ROTATION. The key derives from the root of the epoch, so every rotation re-seals
 * the keyring under the new root in the SAME commit as the new epoch
 * (`profile.publish`'s `keyring`): a profile at epoch e+1 beside a keyring still
 * sealed under e's root would leave a new device unable to open it.
 *
 * NOTHING HERE IS A LIST OF PEOPLE THE SERVER CAN SEE: the owners' ids are inside
 * the box, the padding hides the count to a Padmé class, and only the account's own
 * active devices may fetch the row.
 */

import { canonicalBytes, parseCanonical } from "./canonical";
import { CURRENT_SUITE, requireKnownSuite } from "./cipherSuite";
import { randomBytes } from "./deviceIdentity";
import { padPlaintext, unpadPlaintext } from "./padding";
import type { InboundProfileKey } from "./profileGrant";
import { PROFILE_KEY_BYTES, assertEpoch, isProfileTier } from "./profileKeys";
import {
  AVATAR_EXTERNAL_URL,
  AVATAR_KEY_BYTES,
  AVATAR_NONE,
  AVATAR_OWN_UPLOAD,
  MAX_AVATAR_REF_BYTES,
  MAX_DISPLAY_NAME_CHARS,
  MAX_USERNAME_BYTES,
  USERNAME_REGEX,
  type ProfileAvatar,
} from "./profileWire";
import { hkdfSha256, secretboxOpenOrNull, secretboxSeal } from "@/data/crypto/core";

/** The info of the keyring KEY's derivation. Unchanged by format 2: the key schedule did not move. */
export const LABEL_PROFILE_KEYRING_KEY = "anchat-profile-keyring-v1";

/** The format this build seals and reads. The plaintext's label names it. */
export const KEYRING_FORMAT = 2;

/** The first frame of the sealed plaintext: the format. */
export const LABEL_PROFILE_KEYRING = `anchat-profile-keyring-v${KEYRING_FORMAT}`;

const FORMAT_LABEL = /^anchat-profile-keyring-v([1-9][0-9]{0,5})$/;

/** The label of format 1 (keys only), which this build still reads. */
const LABEL_PROFILE_KEYRING_V1 = "anchat-profile-keyring-v1";

/** The server's bound on the ciphertext as a request carries it (`oramahost.MaxKeyringBase64`). */
export const MAX_KEYRING_BASE64 = 1_400_000;

/**
 * The most entries one keyring seals. An entry is ~100 framed bytes; 8000 of them,
 * padded up to at most 12% (Padmé), base64'd, stay under `MAX_KEYRING_BASE64` with
 * room to spare (tests/specs/profile-keyring.test.ts computes it). Past this the
 * writer refuses BY NAME rather than send what the server will refuse: an account
 * with more contacts than this needs the keyring split, which is not built.
 */
export const MAX_KEYRING_ENTRIES = 8000;

/**
 * The largest framed plaintext one keyring seals: its Padmé class (with the 4-byte length the pad
 * frames) is 2^20 bytes, and 2^20 + nonce + tag in base64 is 1,398,156 characters, under
 * `MAX_KEYRING_BASE64`. One byte more and the class is 2^20 + 2^15, past the bound
 * (tests/specs/profile-keyring-crypto.test.ts computes both).
 */
export const MAX_KEYRING_PLAINTEXT_BYTES = 1_048_572;

const NONCE_BYTES = 24;

export type KeyringErrorReason =
  | "keyring-malformed"
  | "keyring-decrypt-failed"
  | "keyring-bound-mismatch"
  | "keyring-too-large"
  | "keyring-format-unknown";

/** A keyring that cannot be sealed or read, each reason its own fact. */
export class KeyringError extends Error {
  readonly reason: KeyringErrorReason;
  constructor(reason: KeyringErrorReason, detail: string) {
    super(`${reason}: ${detail}`);
    this.name = "KeyringError";
    this.reason = reason;
  }
}

export function deriveKeyringKey(root: Uint8Array, userId: string, epoch: number): Uint8Array {
  if (root.length !== PROFILE_KEY_BYTES) {
    throw new KeyringError("keyring-malformed", "the root key must be 32 bytes");
  }
  if (userId.length === 0) throw new KeyringError("keyring-malformed", "user_id required");
  assertEpoch(epoch, "deriveKeyringKey");
  return hkdfSha256(
    root,
    new Uint8Array(0),
    canonicalBytes([LABEL_PROFILE_KEYRING_KEY, userId, epoch]),
    PROFILE_KEY_BYTES,
  );
}

/**
 * A keyring of a format this build does not read (`anchat-profile-keyring-vN`, N ≠ `KEYRING_FORMAT`).
 * The box opened: the bytes are the account's own. `format` says which side is behind: a NEWER one
 * is a fact about this build (like an unknown suite — never written over), an OLDER one is a keyring
 * no device of this build reads (written over, like any unreadable keyring).
 */
export class KeyringFormatError extends KeyringError {
  readonly format: number;
  constructor(format: number) {
    super(
      "keyring-format-unknown",
      `keyring format ${format}; this build reads format ${KEYRING_FORMAT}`,
    );
    this.name = "KeyringFormatError";
    this.format = format;
  }
}

/**
 * The last profile a device of the account READ of one owner (format 2): what the UI
 * draws of a person, and the version it came from. `displayName` / `username` are "" when absent;
 * `username` is carried only when the reading device had verified it as the owner's handle.
 */
export interface ProfileSnapshot {
  ownerUserId: string;
  /** The profile version the reading device applied. */
  version: number;
  /** When it was read (whole minutes since the Unix epoch): the order snapshots are kept in. */
  readMinute: number;
  displayName: string;
  username: string;
  avatar: ProfileAvatar;
}

const entryId = (e: { ownerUserId: string; tier: number }): string => `${e.tier}:${e.ownerUserId}`;

const enc = new TextEncoder();
const codePoints = (s: string): number => Array.from(s).length;

/** Framed size of one field. */
const framed = (f: string | number | Uint8Array): number =>
  4 +
  (f instanceof Uint8Array
    ? f.length
    : typeof f === "number"
      ? String(f).length
      : enc.encode(f).length);

function snapshotFields(s: ProfileSnapshot): Array<string | number | Uint8Array> {
  const a = s.avatar;
  return [
    s.ownerUserId,
    s.version,
    s.readMinute,
    s.displayName,
    s.username,
    a.kind,
    a.kind === AVATAR_NONE ? "" : a.ref,
    a.kind === AVATAR_OWN_UPLOAD ? a.key : new Uint8Array(0),
  ];
}

/** Framed size of one snapshot as the keyring seals it. */
export function snapshotFramedBytes(s: ProfileSnapshot): number {
  return snapshotFields(s).reduce<number>((n, f) => n + framed(f), 0);
}

/**
 * Throws `KeyringError` ("keyring-malformed") for a snapshot this keyring would not seal or read.
 * Exported so the writer's list leaves such a row out by the same test (`listOwnSnapshots`).
 */
export function checkSnapshot(s: ProfileSnapshot): void {
  const bad = (what: string) => {
    throw new KeyringError("keyring-malformed", `a snapshot ${what}`);
  };
  if (!s.ownerUserId) bad("names no owner");
  if (!Number.isSafeInteger(s.version) || s.version < 1) bad("has no version");
  if (!Number.isSafeInteger(s.readMinute) || s.readMinute < 0) bad("has no read time");
  if (codePoints(s.displayName) > MAX_DISPLAY_NAME_CHARS) bad("has a display name over 32");
  if (
    s.username !== "" &&
    (enc.encode(s.username).length > MAX_USERNAME_BYTES || !USERNAME_REGEX.test(s.username))
  ) {
    bad("has a username that is not a username");
  }
  const a = s.avatar;
  if (a.kind === AVATAR_NONE) return;
  if (a.kind !== AVATAR_OWN_UPLOAD && a.kind !== AVATAR_EXTERNAL_URL) bad("has an unknown avatar");
  const refBytes = enc.encode(a.ref).length;
  if (refBytes === 0 || refBytes > MAX_AVATAR_REF_BYTES) bad("has an avatar ref out of bounds");
  if (a.kind === AVATAR_OWN_UPLOAD && a.key.length !== AVATAR_KEY_BYTES) {
    bad("has an uploaded avatar without its 32-byte key");
  }
}

/** The order snapshots are kept in, the same on every device: the most recently read first, then the owner. */
function snapshotOrder(snapshots: readonly ProfileSnapshot[]): ProfileSnapshot[] {
  return [...snapshots].sort((a, b) =>
    a.readMinute !== b.readMinute
      ? b.readMinute - a.readMinute
      : a.ownerUserId < b.ownerUserId
        ? -1
        : a.ownerUserId > b.ownerUserId
          ? 1
          : 0,
  );
}

const HEADER_FIELDS = (userId: string, epoch: number, version: number, n: number) => [
  LABEL_PROFILE_KEYRING,
  CURRENT_SUITE.id,
  userId,
  epoch,
  version,
  n,
];

/**
 * The snapshots one keyring carries beside `keys`: those of an owner whose key it carries, in
 * `snapshotOrder`, as many as fit `MAX_KEYRING_PLAINTEXT_BYTES` (a prefix: the first that does not
 * fit ends the list, so every device that holds the same set selects the same ones).
 */
export function selectSnapshots(input: {
  userId: string;
  epoch: number;
  version: number;
  keys: readonly InboundProfileKey[];
  snapshots: readonly ProfileSnapshot[];
}): { kept: ProfileSnapshot[]; leftOut: number } {
  const owners = new Set(input.keys.map(k => k.ownerUserId));
  const eligible = snapshotOrder(input.snapshots.filter(s => owners.has(s.ownerUserId)));
  let used =
    HEADER_FIELDS(input.userId, input.epoch, input.version, input.keys.length).reduce<number>(
      (n, f) => n + framed(f),
      0,
    ) +
    input.keys.reduce(
      (n, k) => n + framed(k.ownerUserId) + framed(k.tier) + framed(k.epoch) + framed(k.key),
      0,
    ) +
    framed(eligible.length);
  const kept: ProfileSnapshot[] = [];
  for (const s of eligible) {
    const size = snapshotFramedBytes(s);
    if (used + size > MAX_KEYRING_PLAINTEXT_BYTES) break;
    used += size;
    kept.push(s);
  }
  return { kept, leftOut: eligible.length - kept.length };
}

function orderOf(entries: readonly InboundProfileKey[]): InboundProfileKey[] {
  return [...entries].sort((a, b) =>
    a.ownerUserId < b.ownerUserId ? -1 : a.ownerUserId > b.ownerUserId ? 1 : a.tier - b.tier,
  );
}

export interface SealKeyringInput {
  /** The root of `epoch`: the key derives from it. */
  root: Uint8Array;
  userId: string;
  epoch: number;
  /** The version this keyring will have on the server (the expected one plus one). */
  version: number;
  entries: readonly InboundProfileKey[];
  /** The last-read profiles this device holds: those that fit are sealed (`selectSnapshots`). */
  snapshots: readonly ProfileSnapshot[];
  /** Test seam: the nonce. Production draws 24 random bytes. */
  nonce?: Uint8Array;
}

export interface SealedKeyring {
  suite: number;
  /** nonce ‖ secretbox(padded plaintext). */
  ciphertext: Uint8Array;
  /** Snapshots of owners whose key is sealed that did not fit: counted, for the writer's log. */
  snapshotsLeftOut: number;
}

export function sealKeyring(input: SealKeyringInput): SealedKeyring {
  assertEpoch(input.epoch, "sealKeyring");
  if (!Number.isSafeInteger(input.version) || input.version < 1) {
    throw new KeyringError("keyring-malformed", "version must be at least 1");
  }
  if (input.entries.length > MAX_KEYRING_ENTRIES) {
    throw new KeyringError(
      "keyring-too-large",
      `${input.entries.length} entries is past the ${MAX_KEYRING_ENTRIES} one keyring seals`,
    );
  }
  const seen = new Set<string>();
  const fields: Array<string | number | Uint8Array> = [
    LABEL_PROFILE_KEYRING,
    CURRENT_SUITE.id,
    input.userId,
    input.epoch,
    input.version,
    input.entries.length,
  ];
  for (const e of orderOf(input.entries)) {
    if (!e.ownerUserId || !isProfileTier(e.tier) || e.key.length !== PROFILE_KEY_BYTES) {
      throw new KeyringError(
        "keyring-malformed",
        "an entry is not (owner, tier, epoch, 32-byte key)",
      );
    }
    assertEpoch(e.epoch, "sealKeyring entry");
    if (seen.has(entryId(e))) {
      throw new KeyringError("keyring-malformed", "one (owner, tier) is listed twice");
    }
    seen.add(entryId(e));
    fields.push(e.ownerUserId, e.tier, e.epoch, e.key);
  }
  const owners = new Set<string>();
  for (const s of input.snapshots) {
    checkSnapshot(s);
    if (owners.has(s.ownerUserId)) {
      throw new KeyringError("keyring-malformed", "one owner has two snapshots");
    }
    owners.add(s.ownerUserId);
  }
  const { kept, leftOut } = selectSnapshots({
    userId: input.userId,
    epoch: input.epoch,
    version: input.version,
    keys: input.entries,
    snapshots: input.snapshots,
  });
  fields.push(kept.length);
  for (const s of kept) fields.push(...snapshotFields(s));
  const plain = canonicalBytes(fields);
  if (plain.length > MAX_KEYRING_PLAINTEXT_BYTES) {
    throw new KeyringError(
      "keyring-too-large",
      `${plain.length} framed bytes is past the ${MAX_KEYRING_PLAINTEXT_BYTES} one keyring seals`,
    );
  }
  const padded = padPlaintext(plain, "content");
  const nonce = input.nonce ?? randomBytes(NONCE_BYTES);
  const box = secretboxSeal(deriveKeyringKey(input.root, input.userId, input.epoch), nonce, padded);
  const out = new Uint8Array(NONCE_BYTES + box.length);
  out.set(nonce, 0);
  out.set(box, NONCE_BYTES);
  return { suite: CURRENT_SUITE.id, ciphertext: out, snapshotsLeftOut: leftOut };
}

export interface OpenKeyringInput {
  /** The root of `epoch`. */
  root: Uint8Array;
  /** What the server's row says in the clear — the sealed bytes must agree. */
  userId: string;
  epoch: number;
  version: number;
  suite: number;
  ciphertext: Uint8Array;
}

const dec = new TextDecoder("utf-8", { fatal: true });
const text = (b: Uint8Array): string => {
  try {
    return dec.decode(b);
  } catch {
    throw new KeyringError("keyring-malformed", "a field is not valid UTF-8");
  }
};
const num = (b: Uint8Array, what: string): number => {
  const s = text(b);
  if (!/^(0|[1-9][0-9]*)$/.test(s))
    throw new KeyringError("keyring-malformed", `${what} is not an integer`);
  const n = Number(s);
  if (!Number.isSafeInteger(n))
    throw new KeyringError("keyring-malformed", `${what} is out of range`);
  return n;
};

/** What an opened keyring holds: the keys, and the last-read profiles of their owners. */
export interface OpenedKeyring {
  entries: InboundProfileKey[];
  /** Empty for a format-1 keyring, which carries none. */
  snapshots: ProfileSnapshot[];
  /** The format it was sealed in: 1 (keys only) or `KEYRING_FORMAT`. */
  format: number;
}

export function openKeyring(input: OpenKeyringInput): OpenedKeyring {
  // A fact about THIS build, before anything about the bytes.
  requireKnownSuite(input.suite, "profile keyring");
  if (input.ciphertext.length <= NONCE_BYTES + 16) {
    throw new KeyringError("keyring-malformed", "too short to hold a nonce and a box");
  }
  const padded = secretboxOpenOrNull(
    deriveKeyringKey(input.root, input.userId, input.epoch),
    input.ciphertext.slice(0, NONCE_BYTES),
    input.ciphertext.slice(NONCE_BYTES),
  );
  if (!padded) {
    throw new KeyringError("keyring-decrypt-failed", "the box does not open under this root");
  }
  let fields: Uint8Array[];
  try {
    fields = parseCanonical(unpadPlaintext(padded, "content"));
  } catch (e) {
    // A pad that is not the one form (`PaddingError`) or a frame that runs off the end: the box
    // opened, so the sender built it wrong — its own fact, never a decrypt failure.
    throw new KeyringError("keyring-malformed", e instanceof Error ? e.message : String(e));
  }
  if (fields.length === 0) throw new KeyringError("keyring-malformed", "not a profile keyring");
  // The format first, whatever follows it: an older keyring's frames are not this format's.
  const label = text(fields[0]);
  // MUTATION: format 1 refused — a new device meets an older build's keyring, calls it
  //   unreadable and writes its own few keys over every key only that keyring held.
  const v1 = label === LABEL_PROFILE_KEYRING_V1;
  if (label !== LABEL_PROFILE_KEYRING && !v1) {
    const format = FORMAT_LABEL.exec(label);
    // MUTATION: read as format 2 — a newer keyring's frames are taken for this format's.
    if (format) throw new KeyringFormatError(Number(format[1]));
    throw new KeyringError("keyring-malformed", "not a profile keyring");
  }
  if (fields.length < (v1 ? 6 : 7)) {
    throw new KeyringError("keyring-malformed", "not a profile keyring");
  }
  if (num(fields[1], "suite") !== input.suite) {
    throw new KeyringError("keyring-bound-mismatch", "the sealed suite differs from the row's");
  }
  if (text(fields[2]) !== input.userId) {
    throw new KeyringError("keyring-bound-mismatch", "the sealed account differs from the row's");
  }
  if (num(fields[3], "epoch") !== input.epoch || num(fields[4], "version") !== input.version) {
    throw new KeyringError(
      "keyring-bound-mismatch",
      "the sealed epoch or version differs from the row's",
    );
  }
  const n = num(fields[5], "entry count");
  // Format 1 ends with its keys, exactly; format 2 has at least its snapshot count after them.
  // MUTATION: `< 6 + n * 4` for format 1 — trailing frames of a v1 keyring are read past.
  if (n > MAX_KEYRING_ENTRIES || (v1 ? fields.length !== 6 + n * 4 : fields.length < 7 + n * 4)) {
    throw new KeyringError("keyring-malformed", "the entry count does not match the frames");
  }
  const out: InboundProfileKey[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < n; i++) {
    const o = 6 + i * 4;
    const ownerUserId = text(fields[o]);
    const tier = num(fields[o + 1], "tier");
    const epoch = num(fields[o + 2], "epoch");
    const key = fields[o + 3];
    if (!ownerUserId || !isProfileTier(tier) || key.length !== PROFILE_KEY_BYTES || epoch < 1) {
      throw new KeyringError(
        "keyring-malformed",
        "an entry is not (owner, tier, epoch, 32-byte key)",
      );
    }
    const e: InboundProfileKey = { ownerUserId, tier, epoch, key };
    if (seen.has(entryId(e)))
      throw new KeyringError("keyring-malformed", "one (owner, tier) is listed twice");
    seen.add(entryId(e));
    out.push(e);
  }
  if (v1) return { entries: out, snapshots: [], format: 1 };
  const base = 6 + n * 4;
  const m = num(fields[base], "snapshot count");
  if (fields.length !== base + 1 + m * 8) {
    throw new KeyringError("keyring-malformed", "the snapshot count does not match the frames");
  }
  const owners = new Set(out.map(e => e.ownerUserId));
  const snapshots: ProfileSnapshot[] = [];
  const snapped = new Set<string>();
  for (let i = 0; i < m; i++) {
    const o = base + 1 + i * 8;
    const ownerUserId = text(fields[o]);
    const kind = num(fields[o + 5], "avatar kind");
    const ref = text(fields[o + 6]);
    const avatarKey = fields[o + 7];
    let avatar: ProfileAvatar;
    if (kind === AVATAR_NONE) {
      if (ref !== "" || avatarKey.length !== 0) {
        throw new KeyringError("keyring-malformed", "a snapshot without an avatar carries one");
      }
      avatar = { kind: AVATAR_NONE };
    } else if (kind === AVATAR_OWN_UPLOAD) {
      avatar = { kind: AVATAR_OWN_UPLOAD, ref, key: avatarKey };
    } else if (kind === AVATAR_EXTERNAL_URL) {
      if (avatarKey.length !== 0) {
        throw new KeyringError("keyring-malformed", "a snapshot's public avatar carries a key");
      }
      avatar = { kind: AVATAR_EXTERNAL_URL, ref };
    } else {
      throw new KeyringError("keyring-malformed", `a snapshot's avatar kind ${kind} is unknown`);
    }
    const s: ProfileSnapshot = {
      ownerUserId,
      version: num(fields[o + 1], "snapshot version"),
      readMinute: num(fields[o + 2], "snapshot read time"),
      displayName: text(fields[o + 3]),
      username: text(fields[o + 4]),
      avatar,
    };
    checkSnapshot(s);
    // A snapshot rides its owner's key: one of an owner the keyring holds no key for is not one
    // this account's devices wrote.
    if (!owners.has(ownerUserId)) {
      throw new KeyringError("keyring-malformed", "a snapshot of an owner with no key");
    }
    if (snapped.has(ownerUserId)) {
      throw new KeyringError("keyring-malformed", "one owner has two snapshots");
    }
    snapped.add(ownerUserId);
    snapshots.push(s);
  }
  return { entries: out, snapshots, format: KEYRING_FORMAT };
}

export interface KeyringMerge {
  /** The union, the higher epoch winning per (owner, tier). */
  merged: InboundProfileKey[];
  /** Entries the REMOTE keyring has and this device lacks or holds at a lower epoch: to store locally. */
  fromRemote: InboundProfileKey[];
  /** This device holds an entry the remote lacks or holds lower: the keyring is behind and is to be published. */
  remoteBehind: boolean;
}

/** Union of two key sets. Pure: a key is only ever replaced by a HIGHER epoch. */
export function mergeKeyrings(
  local: readonly InboundProfileKey[],
  remote: readonly InboundProfileKey[],
): KeyringMerge {
  const byId = new Map<string, InboundProfileKey>();
  for (const e of local) byId.set(entryId(e), e);
  const remoteById = new Map<string, InboundProfileKey>();
  for (const e of remote) remoteById.set(entryId(e), e);
  const fromRemote: InboundProfileKey[] = [];
  for (const [id, r] of remoteById) {
    const l = byId.get(id);
    if (!l || r.epoch > l.epoch) {
      byId.set(id, r);
      fromRemote.push(r);
    }
  }
  let remoteBehind = false;
  for (const [id, l] of byId) {
    const r = remoteById.get(id);
    if (!r || r.epoch < l.epoch) {
      remoteBehind = true;
      break;
    }
  }
  return { merged: orderOf([...byId.values()]), fromRemote: orderOf(fromRemote), remoteBehind };
}

export interface SnapshotMerge {
  /** Per owner, the higher version; at an equal version the later read time. */
  merged: ProfileSnapshot[];
  /**
   * What the REMOTE keyring says that this device does not: a higher version (the row is written
   * from it), or the same version read later (only the read time moves, so every device orders
   * snapshots alike).
   */
  fromRemote: ProfileSnapshot[];
  /**
   * The snapshots this device would seal (`selectSnapshots` over `merged`, beside `keys`) include
   * one the remote lacks or holds at a lower version: the keyring is to be published.
   */
  remoteBehind: boolean;
}

/**
 * Union of two snapshot sets. Pure. A newer version wins; a snapshot never stands in for
 * an older profile than one already held. `keys` are the merged keys: the bound and the owners the
 * keyring may carry a snapshot of are theirs.
 */
export function mergeSnapshots(input: {
  userId: string;
  epoch: number;
  version: number;
  keys: readonly InboundProfileKey[];
  local: readonly ProfileSnapshot[];
  remote: readonly ProfileSnapshot[];
}): SnapshotMerge {
  const byOwner = new Map<string, ProfileSnapshot>();
  for (const s of input.local) byOwner.set(s.ownerUserId, s);
  const remoteByOwner = new Map<string, ProfileSnapshot>();
  for (const s of input.remote) remoteByOwner.set(s.ownerUserId, s);
  const fromRemote: ProfileSnapshot[] = [];
  for (const [owner, r] of remoteByOwner) {
    const l = byOwner.get(owner);
    // MUTATION: `r.version !== l.version` — an older snapshot on the server replaces a newer read.
    if (!l || r.version > l.version) {
      byOwner.set(owner, r);
      fromRemote.push(r);
    } else if (r.version === l.version && r.readMinute > l.readMinute) {
      byOwner.set(owner, { ...l, readMinute: r.readMinute });
      fromRemote.push(r);
    }
  }
  const merged = snapshotOrder([...byOwner.values()]);
  const { kept } = selectSnapshots({
    userId: input.userId,
    epoch: input.epoch,
    version: input.version,
    keys: input.keys,
    snapshots: merged,
  });
  const remoteBehind = kept.some(s => {
    const r = remoteByOwner.get(s.ownerUserId);
    return !r || r.version < s.version;
  });
  return { merged, fromRemote: snapshotOrder(fromRemote), remoteBehind };
}
