/**
 * THE PROFILE'S BYTES.
 *
 * Two structures, both big-endian, strings as UTF-8 with a `u16` byte length:
 *
 *   - the PLAINTEXT, padded to exactly 1024 bytes (ISO/IEC 7816-4) so a size
 *     says nothing about the tier or the bio;
 *   - the BLOB the server stores and serves: a header, the secretbox of the
 *     padded plaintext, and the signing device's Ed25519 signature.
 *
 * THE SUITE. Both carry the cipher-suite id from `cipherSuite.ts`
 * right after the format byte. In the blob it is inside the signed bytes; in
 * the plaintext it is inside the sealed ones and must equal the header's. A
 * reader that does not know the suite says `UnsupportedSuiteError` before it
 * looks at anything else — it is a fact about the reader, never a decrypt
 * failure.
 *
 * Nothing here decrypts or verifies: that is `profileBlob.ts`. The parser is
 * strict about framing (a length that runs past the end, a byte after the last
 * field, a padding that is not 0x80 00… to the end) because two encodings of
 * one profile would be two blobs at one version.
 */
import { requireKnownSuite } from "./cipherSuite";

/**
 * The plaintext's first byte. Format 2 adds, after the flags, when each
 * field was last set (`setAt`, seconds since the epoch), so two devices of one account that edit
 * the same field merge it by the later edit instead of by which publish arrived last. A format-1
 * plaintext is read with no times (every field's time 0); the writer writes format 2 only.
 */
export const PROFILE_FORMAT = 2;
const PROFILE_FORMAT_NO_TIMES = 1;

/** The fields a time is kept for, by their wire code (1..6, ascending on the wire). */
export const PROFILE_TIMED_FIELDS = [
  "username",
  "display_name",
  "bio",
  "avatar",
  "ghost_trail_enabled",
  "screenshot_block_enabled",
] as const;
export type ProfileTimedField = (typeof PROFILE_TIMED_FIELDS)[number];
/** When each field was last set, in whole seconds since the epoch. Minutes were too coarse:
 *  two devices' edits within one minute tied, and the tie went to whichever publish landed last. */
export type ProfileFieldTimes = Partial<Record<ProfileTimedField, number>>;

/** A time in ms as the wire keeps it: whole seconds since the epoch (u32, to 2106). */
export function profileSecondOf(ms: number): number {
  return Math.floor(ms / 1000);
}
/**
 * The BLOB's first byte (the plaintext keeps `PROFILE_FORMAT`). Format 2 adds
 * the signer's roster version — the head of the account's roster when the profile was published,
 * signed — so a reader judges the signer against the roster of THAT moment, not only the head: a
 * profile signed by a device removed afterwards stays readable, one signed after its removal
 * does not. A format-1 blob is refused by name (`unknown blob format`); devnet is reset.
 */
export const PROFILE_BLOB_FORMAT = 2;
export const PROFILE_PADDED_BYTES = 1024;
export const PROFILE_NONCE_BYTES = 24;
/** secretbox adds a 16-byte Poly1305 tag. */
export const PROFILE_CT_BYTES = PROFILE_PADDED_BYTES + 16;
export const PROFILE_SIG_BYTES = 64;

export const MAX_USERNAME_BYTES = 32;
export const MAX_DISPLAY_NAME_CHARS = 32;
export const MAX_BIO_CHARS = 100;
export const MAX_AVATAR_REF_BYTES = 256;
export const MAX_DEVICE_ID_BYTES = 128;
export const MAX_USER_ID_BYTES = 64;
export const AVATAR_KEY_BYTES = 32;

export const AVATAR_NONE = 0;
export const AVATAR_OWN_UPLOAD = 1;
export const AVATAR_EXTERNAL_URL = 2;

export const FLAG_GHOST_TRAIL = 0x01;
export const FLAG_SCREENSHOT_BLOCK = 0x02;

/** The username rule (src/domain/user/validators.ts), kept beside the bytes it bounds. */
export const USERNAME_REGEX = /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/;

/** The framing of a blob or a plaintext is wrong. Its own class: a refusal by name, not a decrypt error. */
export class ProfileWireError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfileWireError";
  }
}

export type ProfileAvatar =
  | { kind: typeof AVATAR_NONE }
  | { kind: typeof AVATAR_OWN_UPLOAD; ref: string; key: Uint8Array }
  | { kind: typeof AVATAR_EXTERNAL_URL; ref: string };

/** What a person typed and what the flags say. The card is this with the bio and the screenshot flag blanked. */
export interface ProfileContent {
  username: string;
  displayName: string;
  bio: string;
  avatar: ProfileAvatar;
  ghostTrail: boolean;
  screenshotBlock: boolean;
  /** When each field was last set (format 2); absent or missing a field: time 0. */
  setAt?: ProfileFieldTimes;
}

/** The plaintext as it is on the wire: the content plus what binds it to its header. */
export interface ProfilePlaintext extends ProfileContent {
  suite: number;
  userId: string;
  epoch: number;
  version: number;
}

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

class Writer {
  private parts: number[] = [];
  u8(n: number): void {
    this.parts.push(n & 0xff);
  }
  u32(n: number): void {
    this.parts.push((n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
  }
  u64(n: number): void {
    if (!Number.isSafeInteger(n) || n < 0) throw new ProfileWireError("version out of range");
    this.u32(Math.floor(n / 0x100000000));
    this.u32(n % 0x100000000);
  }
  bytes(b: Uint8Array): void {
    for (const x of b) this.parts.push(x);
  }
  str(s: string): void {
    const b = enc.encode(s);
    if (b.length > 0xffff) throw new ProfileWireError("string longer than a u16 length");
    this.parts.push((b.length >>> 8) & 0xff, b.length & 0xff);
    this.bytes(b);
  }
  get length(): number {
    return this.parts.length;
  }
  done(): Uint8Array {
    return Uint8Array.from(this.parts);
  }
}

class Reader {
  private o = 0;
  constructor(private readonly b: Uint8Array) {}
  private need(n: number): void {
    if (this.o + n > this.b.length) throw new ProfileWireError("truncated");
  }
  u8(): number {
    this.need(1);
    return this.b[this.o++];
  }
  u32(): number {
    this.need(4);
    const v =
      this.b[this.o] * 0x1000000 +
      (this.b[this.o + 1] << 16) +
      (this.b[this.o + 2] << 8) +
      this.b[this.o + 3];
    this.o += 4;
    return v;
  }
  u64(): number {
    const hi = this.u32();
    const lo = this.u32();
    const v = hi * 0x100000000 + lo;
    if (!Number.isSafeInteger(v)) throw new ProfileWireError("version out of range");
    return v;
  }
  bytes(n: number): Uint8Array {
    this.need(n);
    const out = this.b.slice(this.o, this.o + n);
    this.o += n;
    return out;
  }
  str(): string {
    this.need(2);
    const n = (this.b[this.o] << 8) | this.b[this.o + 1];
    this.o += 2;
    try {
      return dec.decode(this.bytes(n));
    } catch (e) {
      if (e instanceof ProfileWireError) throw e;
      throw new ProfileWireError("a string is not valid UTF-8");
    }
  }
  get offset(): number {
    return this.o;
  }
  get remaining(): number {
    return this.b.length - this.o;
  }
}

const codePoints = (s: string): number => Array.from(s).length;

/** The profile bounds, enforced by the writer (a plaintext that does not fit is refused, not truncated) and the reader. */
export function checkProfileContent(c: ProfileContent): void {
  if (!USERNAME_REGEX.test(c.username))
    throw new ProfileWireError("username does not match the username rule");
  if (codePoints(c.displayName) > MAX_DISPLAY_NAME_CHARS)
    throw new ProfileWireError("display_name is longer than 32");
  if (codePoints(c.bio) > MAX_BIO_CHARS) throw new ProfileWireError("bio is longer than 100");
  const a = c.avatar;
  if (a.kind === AVATAR_NONE) return;
  if (a.kind !== AVATAR_OWN_UPLOAD && a.kind !== AVATAR_EXTERNAL_URL)
    throw new ProfileWireError("unknown avatar kind");
  if (enc.encode(a.ref).length === 0 || enc.encode(a.ref).length > MAX_AVATAR_REF_BYTES) {
    throw new ProfileWireError("avatar_ref must be 1..256 bytes");
  }
  if (a.kind === AVATAR_OWN_UPLOAD && a.key.length !== AVATAR_KEY_BYTES) {
    throw new ProfileWireError("an own upload carries a 32-byte avatar key");
  }
}

function flagsOf(c: ProfileContent): number {
  return (c.ghostTrail ? FLAG_GHOST_TRAIL : 0) | (c.screenshotBlock ? FLAG_SCREENSHOT_BLOCK : 0);
}

/** The padded plaintext, exactly 1024 bytes. */
export function encodeProfilePlaintext(p: ProfilePlaintext): Uint8Array {
  requireKnownSuite(p.suite, "profile plaintext");
  checkProfileContent(p);
  if (p.userId.length === 0 || enc.encode(p.userId).length > MAX_USER_ID_BYTES) {
    throw new ProfileWireError("user_id must be 1..64 bytes");
  }
  const w = new Writer();
  w.u8(PROFILE_FORMAT);
  w.u8(p.suite);
  w.str(p.userId);
  w.u32(p.epoch);
  w.u64(p.version);
  w.str(p.username);
  w.str(p.displayName);
  w.str(p.bio);
  w.u8(p.avatar.kind);
  w.str(p.avatar.kind === AVATAR_NONE ? "" : p.avatar.ref);
  if (p.avatar.kind === AVATAR_OWN_UPLOAD) {
    w.u8(AVATAR_KEY_BYTES);
    w.bytes(p.avatar.key);
  } else {
    w.u8(0);
  }
  w.u8(flagsOf(p));
  const times = PROFILE_TIMED_FIELDS.map((f, i) => [i + 1, p.setAt?.[f] ?? 0] as const).filter(
    ([, t]) => t > 0,
  );
  w.u8(times.length);
  for (const [code, t] of times) {
    if (!Number.isInteger(t) || t > 0xffffffff)
      throw new ProfileWireError("a field time is not a whole second in u32");
    w.u8(code);
    w.u32(t);
  }
  if (w.length + 1 > PROFILE_PADDED_BYTES)
    throw new ProfileWireError("the profile does not fit 1024 bytes");
  const out = new Uint8Array(PROFILE_PADDED_BYTES);
  out.set(w.done());
  out[w.length] = 0x80;
  return out;
}

/** Strict inverse. The padding must be 0x80 then zeros to the end of the 1024 bytes. */
export function decodeProfilePlaintext(padded: Uint8Array): ProfilePlaintext {
  if (padded.length !== PROFILE_PADDED_BYTES)
    throw new ProfileWireError("the plaintext is not 1024 bytes");
  const r = new Reader(padded);
  const format = r.u8();
  if (format !== PROFILE_FORMAT && format !== PROFILE_FORMAT_NO_TIMES)
    throw new ProfileWireError(`unknown plaintext format ${format}`);
  const suite = r.u8();
  const userId = r.str();
  const epoch = r.u32();
  const version = r.u64();
  const username = r.str();
  const displayName = r.str();
  const bio = r.str();
  const kind = r.u8();
  const ref = r.str();
  const keyLen = r.u8();
  const key = r.bytes(keyLen);
  const flags = r.u8();
  if (flags & ~(FLAG_GHOST_TRAIL | FLAG_SCREENSHOT_BLOCK))
    throw new ProfileWireError("unknown flag bits");
  let avatar: ProfileAvatar;
  if (kind === AVATAR_NONE) {
    if (ref.length !== 0 || keyLen !== 0)
      throw new ProfileWireError("avatar kind 0 carries a ref or a key");
    avatar = { kind: AVATAR_NONE };
  } else if (kind === AVATAR_OWN_UPLOAD) {
    if (keyLen !== AVATAR_KEY_BYTES)
      throw new ProfileWireError("avatar_key_len does not match avatar_kind");
    avatar = { kind: AVATAR_OWN_UPLOAD, ref, key };
  } else if (kind === AVATAR_EXTERNAL_URL) {
    if (keyLen !== 0) throw new ProfileWireError("avatar_key_len does not match avatar_kind");
    avatar = { kind: AVATAR_EXTERNAL_URL, ref };
  } else {
    throw new ProfileWireError(`unknown avatar kind ${kind}`);
  }
  const setAt: ProfileFieldTimes = {};
  if (format === PROFILE_FORMAT) {
    // Strict, so one profile has one encoding: codes known and ascending, every time above 0.
    const n = r.u8();
    let last = 0;
    for (let i = 0; i < n; i++) {
      const code = r.u8();
      const t = r.u32();
      if (code <= last || code > PROFILE_TIMED_FIELDS.length)
        throw new ProfileWireError("field times are not known codes in ascending order");
      if (t === 0) throw new ProfileWireError("a field time of 0 is written as no time");
      setAt[PROFILE_TIMED_FIELDS[code - 1]] = t;
      last = code;
    }
  }
  if (padded[r.offset] !== 0x80) throw new ProfileWireError("padding does not start with 0x80");
  for (let i = r.offset + 1; i < padded.length; i++) {
    if (padded[i] !== 0) throw new ProfileWireError("padding is not zero");
  }
  const out: ProfilePlaintext = {
    suite,
    userId,
    epoch,
    version,
    username,
    displayName,
    bio,
    avatar,
    ghostTrail: (flags & FLAG_GHOST_TRAIL) !== 0,
    screenshotBlock: (flags & FLAG_SCREENSHOT_BLOCK) !== 0,
    setAt,
  };
  checkProfileContent(out);
  return out;
}

/** The blob's header and its two byte strings, before any check. */
export interface ProfileBlobParts {
  format: number;
  suite: number;
  tier: number;
  epoch: number;
  version: number;
  /** The account's roster head version when this was published (format 2, signed). */
  rosterVersion: number;
  signerDeviceId: string;
  nonce: Uint8Array;
  ct: Uint8Array;
  sig: Uint8Array;
}

export function encodeProfileBlob(p: ProfileBlobParts): Uint8Array {
  if (p.nonce.length !== PROFILE_NONCE_BYTES) throw new ProfileWireError("nonce must be 24 bytes");
  if (p.ct.length !== PROFILE_CT_BYTES) throw new ProfileWireError("ciphertext must be 1040 bytes");
  if (p.sig.length !== PROFILE_SIG_BYTES) throw new ProfileWireError("signature must be 64 bytes");
  const id = enc.encode(p.signerDeviceId);
  if (id.length === 0 || id.length > MAX_DEVICE_ID_BYTES)
    throw new ProfileWireError("signer_device_id must be 1..128 bytes");
  const w = new Writer();
  w.u8(p.format);
  w.u8(p.suite);
  w.u8(p.tier);
  w.u32(p.epoch);
  w.u64(p.version);
  if (!Number.isSafeInteger(p.rosterVersion) || p.rosterVersion < 1) {
    throw new ProfileWireError("roster_version must be a positive integer");
  }
  w.u64(p.rosterVersion);
  w.str(p.signerDeviceId);
  w.bytes(p.nonce);
  w.bytes(p.ct);
  w.bytes(p.sig);
  return w.done();
}

/**
 * Framing only. An unknown FORMAT is a malformed blob; an unknown SUITE is
 * `UnsupportedSuiteError` (requireKnownSuite) — the order matters: the suite
 * is read first so a future format under a future suite says "update the app".
 */
export function decodeProfileBlob(bytes: Uint8Array): ProfileBlobParts {
  const r = new Reader(bytes);
  const format = r.u8();
  if (format !== PROFILE_BLOB_FORMAT) throw new ProfileWireError(`unknown blob format ${format}`);
  const suite = requireKnownSuite(r.u8(), "profile blob");
  const tier = r.u8();
  const epoch = r.u32();
  const version = r.u64();
  const rosterVersion = r.u64();
  if (rosterVersion < 1) throw new ProfileWireError("roster_version 0");
  const signerDeviceId = r.str();
  if (signerDeviceId.length === 0 || enc.encode(signerDeviceId).length > MAX_DEVICE_ID_BYTES) {
    throw new ProfileWireError("signer_device_id must be 1..128 bytes");
  }
  const nonce = r.bytes(PROFILE_NONCE_BYTES);
  const ct = r.bytes(PROFILE_CT_BYTES);
  const sig = r.bytes(PROFILE_SIG_BYTES);
  if (r.remaining !== 0) throw new ProfileWireError("bytes after the signature");
  return { format, suite, tier, epoch, version, rosterVersion, signerDeviceId, nonce, ct, sig };
}
