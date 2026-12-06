/**
 * Canonical serialization for everything `I_acct` and `I_dev` sign.
 *
 * A signature is over BYTES. If the signer and the verifier build those bytes
 * differently — by a space, by a field order, by a length prefix — the
 * signature verifies over something nobody intended, or fails for a message
 * that was never tampered with. This module exists so there is exactly one
 * answer to "what did we sign".
 *
 * LENGTH FRAMING, AND WHY IT IS NOT OPTIONAL
 *
 * The protocol writes the roster and credential inputs with `∥` — plain concatenation.
 * Taken literally that is ambiguous and forgeable: `"ab" ∥ "c"` produces the
 * same bytes as `"a" ∥ "bc"`, so an attacker who controls two adjacent fields
 * can move the boundary between them and obtain a DIFFERENT structure with an
 * IDENTICAL signature. For a device roster the adjacent fields are device ids
 * and credential hashes — exactly the values an attacker would like to shift.
 *
 * The protocol already settles this for the PQXDH KDF, which is specified as
 * "byte-exact length-framed". The same discipline applies here: every field is
 * written as a 4-byte big-endian length followed by its bytes, so no
 * concatenation of one structure can ever equal another.
 *
 * DOMAIN SEPARATION
 *
 * Every structure starts with its own label. A credential and a roster must
 * never be confusable even if their remaining fields coincided, so that a
 * signature harvested from one can never be replayed as the other.
 */

import { requireKnownSuite, requireSessionSuites } from "./cipherSuite";
import { sha256 } from "@/data/crypto/core";

const enc = new TextEncoder();

/** Big-endian u32. Fixed width so the frame header is never itself ambiguous. */
function u32be(n: number): Uint8Array {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) {
    throw new Error(`canonical: length ${n} out of range`);
  }
  return new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
}

/**
 * Build a canonical byte string from ordered fields.
 *
 * Each field contributes `len(4) ‖ bytes`. Strings are UTF-8; numbers are
 * written as their decimal string rather than a binary integer, so a value is
 * framed identically whether it arrived from JSON (where it is a number) or
 * from a database column (where it may be text). One representation, one
 * signature.
 */
export function canonicalBytes(fields: ReadonlyArray<string | number | Uint8Array>): Uint8Array {
  const parts: Uint8Array[] = [];
  let total = 0;
  for (const f of fields) {
    let body: Uint8Array;
    if (f instanceof Uint8Array) body = f;
    else if (typeof f === "number") {
      if (!Number.isFinite(f)) throw new Error("canonical: non-finite number");
      body = enc.encode(String(f));
    } else body = enc.encode(f);
    const head = u32be(body.length);
    parts.push(head, body);
    total += head.length + body.length;
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/**
 * Read back what `canonicalBytes` wrote: exactly the frames, nothing more.
 *
 * Strict on purpose. A frame running past the end, or a single byte after the
 * last frame, means these are not the bytes a sealer produced — and an encoding
 * that tolerated trailing bytes would let two different byte strings read as one
 * structure, which is what framing exists to rule out.
 */
export function parseCanonical(bytes: Uint8Array): Uint8Array[] {
  const fields: Uint8Array[] = [];
  let o = 0;
  while (o < bytes.length) {
    if (o + 4 > bytes.length) throw new Error("canonical: truncated frame header");
    const length =
      ((bytes[o] << 24) >>> 0) + (bytes[o + 1] << 16) + (bytes[o + 2] << 8) + bytes[o + 3];
    o += 4;
    if (o + length > bytes.length) throw new Error("canonical: frame runs past the end");
    fields.push(bytes.slice(o, o + length));
    o += length;
  }
  return fields;
}

/**
 * CIPHER SUITE ON EVERY SIGNED OBJECT.
 *
 * Each object below carries its suite as the field right after its label, so
 * the suite is part of the bytes the signature covers: stripping it leaves
 * bytes nobody signed, and swapping it leaves another message under the same
 * signature. Every label moved up one version with it, so a signature made over
 * the old shape can never verify as the new one (domain separation), and an
 * object of the old shape is refused by its label.
 *
 * `bindSuite` is the one place a suite is checked on its way into signed bytes:
 * an unknown or absent suite is never written.
 *
 * v4: `spk_seq` is signed, then the suite.
 * v5: the session suites the device accepts
 * (`session_suites`, a `u16` bitmap) right after the suite — the advertisement a
 * suite-2 handshake binds. The v4 label is gone with the devnet reset: a v4
 * prekey is refused by name like every earlier shape (it serves no
 * `session_suites`, `NO_SESSION_SUITES`), and its signature verifies over no v5
 * bytes.
 */
const LABEL_PREKEY = "anchat-prekey-v5";
/**
 * v4: the credential commits to the device's DELIVERY
 * key (`delivery_keys_hash`, below). A v3 credential is refused by its label:
 * the namespace that reads v4 holds no older one.
 */
const LABEL_DEVICE_CREDENTIAL = "anchat-device-cred-v4";
/**
 * The roster's base form. v5 — the only roster form any
 * build reads: v4 added the signed `issued_at`, the primary device, the
 * renewed credential and each entry's window and keys hash; v5 adds the suite.
 * Devnet is reset for each; there is no older roster anywhere to be read, and
 * no code that reads one.
 */
const LABEL_DEVICE_ROSTER = "anchat-device-roster-v6";
/** What an approving device's `I_dev` signs over a roster. */
export const LABEL_ROSTER_AUTH_DEVICE = "anchat-roster-auth-v5";
/** What the recovery key `R` signs over a roster. */
export const LABEL_ROSTER_AUTH_RECOVERY = "anchat-roster-recovery-v5";
/** What `I_acct` signs over a roster and its co-signature. */
export const LABEL_ROSTER_ACCOUNT = "anchat-roster-account-v5";
/** A device's three public keys, hashed on their own. */
const LABEL_DEVICE_KEYS = "anchat-device-keys-v2";
/**
 * A device's delivery key, the two public halves, hashed into the commitment
 * the credential carries (`deliveryKey.ts`). Its own label: the identity
 * keys' hash and this one can never be read as each other.
 */
const LABEL_DELIVERY_KEYS = "anchat-delivery-keys-v1";
/**
 * What `I_acct` signs to say that the gateway's device `did` — the one
 * AnChat device `deviceId` ran under — was removed from the account. Its own label: no roster, credential or other
 * `I_acct`-signed object can be read as it, or it as them.
 */
export const LABEL_DEVICE_REMOVAL = "anchat-device-removal-v2";

/** A suite on its way into signed bytes: known to this build, or not written at all. */
function bindSuite(suite: number, what: string): number {
  return requireKnownSuite(suite, what);
}

export interface DeviceCredentialFields {
  /** The primitives the three keys below are for. Signed: it cannot be swapped or stripped. */
  suite: number;
  userId: string;
  deviceId: string;
  ed25519Pub: Uint8Array;
  x25519Pub: Uint8Array;
  mlkemPub: Uint8Array;
  /**
   * SHA-256 commitment to the device's delivery key:
   * 32 bytes. The keys themselves travel BESIDE the credential and are checked
   * against it; `I_acct` stays cold and signs only at issuance and renewal, so
   * the commitment is what lets a renewal rotate the key under its signature.
   * Not in `keys_hash`: the delivery key moves with every renewal, the device
   * (and its safety number) does not.
   */
  deliveryKeysHash: Uint8Array;
  createdAt: string;
  expiresAt: string;
}

/** The exact bytes `I_acct` signs for a device credential. */
export function canonicalDeviceCredential(f: DeviceCredentialFields): Uint8Array {
  return canonicalBytes([
    LABEL_DEVICE_CREDENTIAL,
    bindSuite(f.suite, "device credential"),
    f.userId,
    f.deviceId,
    f.ed25519Pub,
    f.x25519Pub,
    f.mlkemPub,
    requireDeliveryKeysHash(f.deliveryKeysHash),
    f.createdAt,
    f.expiresAt,
  ]);
}

/** Bytes in a delivery-key commitment (SHA-256). */
export const DELIVERY_KEYS_HASH_BYTES = 32;

/**
 * A commitment on its way into signed bytes is exactly a SHA-256 output: a
 * credential over any other length is one no reader would parse back.
 */
function requireDeliveryKeysHash(hash: Uint8Array): Uint8Array {
  if (!(hash instanceof Uint8Array) || hash.length !== DELIVERY_KEYS_HASH_BYTES) {
    throw new Error(
      `canonical: delivery_keys_hash must be ${DELIVERY_KEYS_HASH_BYTES} bytes, got ${hash?.length}`,
    );
  }
  return hash;
}

/** The bytes the delivery-key commitment hashes: label, suite, both public halves. */
export function canonicalDeliveryKeys(
  suite: number,
  x25519Pub: Uint8Array,
  mlkemPub: Uint8Array,
): Uint8Array {
  return canonicalBytes([
    LABEL_DELIVERY_KEYS,
    bindSuite(suite, "delivery keys"),
    x25519Pub,
    mlkemPub,
  ]);
}

/**
 * `keys_hash` — the device's three public keys and nothing else.
 *
 * A renewal moves the credential's window, so its `cred_hash` changes while
 * the device stays exactly the device it was. The safety number's roster
 * commitment and anything else that asks "is this the same device" must
 * not move with it: they read this.
 */
export function deviceKeysHash(
  f: Pick<DeviceCredentialFields, "suite" | "ed25519Pub" | "x25519Pub" | "mlkemPub">,
): Uint8Array {
  return sha256(
    canonicalBytes([
      LABEL_DEVICE_KEYS,
      bindSuite(f.suite, "device keys"),
      f.ed25519Pub,
      f.x25519Pub,
      f.mlkemPub,
    ]),
  );
}

export interface DeviceRemovalFields {
  suite: number;
  /** The Orama namespace: the same seed signs in to more than one, and a removal in one is nothing in another. */
  namespace: string;
  userId: string;
  /** The gateway's id of the removed install's device (`did`: the thumbprint of its hardware key). */
  gatewayDeviceId: string;
  /** The AnChat device id the install ran under, which the roster lists as revoked. */
  deviceId: string;
  /**
   * The version of the signer's verified roster, one the chain reached after
   * removing `deviceId` (its revoked set lists it, or it was cleared from
   * "Removed" since): where in the chain's own order the removal stood when it
   * was signed.
   */
  rosterVersion: number;
  /** When the removal was signed, in server time (`formatStrictTime`). */
  signedAt: string;
}

/** The exact bytes `I_acct` signs for a device's removal. */
export function canonicalDeviceRemoval(f: DeviceRemovalFields): Uint8Array {
  if (!Number.isSafeInteger(f.rosterVersion) || f.rosterVersion < 1) {
    throw new Error(`canonical: roster_version ${f.rosterVersion} is not a positive integer`);
  }
  return canonicalBytes([
    LABEL_DEVICE_REMOVAL,
    bindSuite(f.suite, "device removal"),
    f.namespace,
    f.userId,
    f.gatewayDeviceId,
    f.deviceId,
    f.rosterVersion,
    f.signedAt,
  ]);
}

export interface RosterEntry {
  deviceId: string;
  /** Hash of the device's canonical credential — binds the roster to key material. */
  credHash: Uint8Array;
  /**
   * When the listed credential lapses. Carried so that a verifier
   * holding only the chain — not every device's credential — can tell which
   * devices are valid at a link's `issued_at`. Must equal the credential's own
   * `expires_at` wherever the credential is seen.
   */
  credExpiresAt: string;
  /** `deviceKeysHash` of the listed credential: what stays the same across a renewal. */
  keysHash: Uint8Array;
}

/**
 * What a removal commits to about the account's profile, signed in the link and carried
 * unchanged by every later one:
 *   - `verified`: the REMOVING device opened the stored `full` blob through the reader rule — its
 *     epoch, version and SHA-256 digest. The server's commit holds the version to its head; a
 *     reader accepts the removed device's blobs only at or below this point (at the same version,
 *     only this blob), and a reader with no memory of the profile takes it as its floor;
 *   - `none`: the account had published no profile — every blob of the removed device is after;
 *   - `unverified`: a RECOVERY's removal. The recovering device reads nothing while it is pending
 *so it commits to nothing. The residual, stated: during a
 *     recovery a removed device colluding with a hostile gateway can steer which published
 *     content the restore reads — bounded to the profile's name, bio and avatar, never messages.
 */
export type ProfileAtRemoval =
  | { state: "verified"; epoch: number; version: number; digest: Uint8Array }
  | { state: "none" }
  | { state: "unverified" };

export interface RevokedEntry {
  deviceId: string;
  revokedAt: string;
  /** The profile as the removing device verified it (`ProfileAtRemoval`). */
  profileAtRemoval: ProfileAtRemoval;
}

/** Two commitments are one (a carried entry may not change it). */
export function sameProfileAtRemoval(a: ProfileAtRemoval, b: ProfileAtRemoval): boolean {
  if (a.state !== b.state) return false;
  if (a.state !== "verified" || b.state !== "verified") return true;
  return a.epoch === b.epoch && a.version === b.version && bytesEqual(a.digest, b.digest);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * The MEMBERSHIP a roster states: who is current, who was revoked, until when.
 * This is what downstream code reads (who to seal to) and what the roster
 * commitment a human compares covers.
 */
export interface DeviceRosterFields {
  userId: string;
  rosterVersion: number;
  devices: ReadonlyArray<RosterEntry>;
  revoked: ReadonlyArray<RevokedEntry>;
  expiresAt: string;
}

/**
 * Who authorized a roster change — the thing the seed does not give.
 *
 *   genesis   version 1: the account's sole first device, co-signing itself.
 *   device    a device active in the PREVIOUS roster approved this one.
 *   recovery  the recovery key R, unlocked by the recovery words.
 *
 * The co-signer's FULL credential travels with the link (`credential`), so a
 * verifier walking the chain never looks a device up on the server — whose
 * credential table forgets revoked devices, and which is not trusted anyway.
 */
export type RosterAuthorization =
  | { kind: "genesis"; deviceId: string; credential: DeviceCredentialFields }
  | { kind: "device"; deviceId: string; credential: DeviceCredentialFields }
  | { kind: "recovery" };

/** Everything a roster link states: membership, its place in the chain, and its authorization. */
export interface RosterLinkFields extends DeviceRosterFields {
  /**
   * The suite of the link and of every object it authorizes. The second signed
   * field of the base form, so both signatures and `H(link)` cover it.
   */
  suite: number;
  /** H of the previous link; 32 zero bytes for genesis only. */
  prevRosterHash: Uint8Array;
  /** The account's recovery key `R_pub`. Identical in every link of the chain. */
  recoveryPub: Uint8Array;
  /**
   * When the link was signed, in server time. Every authority
   * question about the link — was the co-signer valid, which devices had
   * lapsed — is answered at this instant, so the chain rule itself reads no
   * clock and two devices never disagree about a chain.
   */
  issuedAt: string;
  /** The account's primary device: exactly one, listed in this link. */
  primaryDeviceId: string;
  authorization: RosterAuthorization;
  /**
   * The co-signer's own credential, renewed by this link: the same
   * three keys, `created_at = issued_at`, a new `expires_at`. Null when the link
   * renews nothing.
   */
  renewedCredential: DeviceCredentialFields | null;
}

/**
 * The base form `B`: the exact bytes every roster signature covers.
 *
 * Both sets are SORTED by device id and COUNT-FRAMED, for the reasons that have
 * always applied here: a set has no inherent order, and an unframed count lets
 * a device slide from one set into the other without changing the bytes.
 *
 * The co-signer's credential — and a renewed one — is embedded as its own
 * canonical bytes, so the link is verifiable with nothing but itself and the
 * link before it.
 */
export function canonicalRosterBase(f: RosterLinkFields): Uint8Array {
  const devices = [...f.devices].sort((a, b) =>
    a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0,
  );
  const revoked = [...f.revoked].sort((a, b) =>
    a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0,
  );
  const auth = f.authorization;
  const authDeviceId = auth.kind === "recovery" ? "" : auth.deviceId;
  const authCredential =
    auth.kind === "recovery" ? new Uint8Array(0) : canonicalDeviceCredential(auth.credential);

  const renewed = f.renewedCredential
    ? canonicalDeviceCredential(f.renewedCredential)
    : new Uint8Array(0);

  const fields: Array<string | number | Uint8Array> = [
    LABEL_DEVICE_ROSTER,
    bindSuite(f.suite, "roster link"),
    f.userId,
    f.rosterVersion,
    f.prevRosterHash,
    f.recoveryPub,
    f.issuedAt,
    f.primaryDeviceId,
    auth.kind,
    authDeviceId,
    authCredential,
    renewed,
    devices.length,
  ];
  for (const d of devices) fields.push(d.deviceId, d.credHash, d.credExpiresAt, d.keysHash);
  fields.push(revoked.length);
  for (const r of revoked) {
    const p = r.profileAtRemoval;
    fields.push(
      r.deviceId,
      r.revokedAt,
      p.state,
      p.state === "verified" ? p.epoch : 0,
      p.state === "verified" ? p.version : 0,
      p.state === "verified" ? p.digest : new Uint8Array(0),
    );
  }
  fields.push(f.expiresAt);

  return canonicalBytes(fields);
}

interface SignedPrekeyFields {
  /**
   * The primitives the two public halves are for: an object of every scope, so
   * suite 1. The handshake runs under the SELECTED session suite, not this.
   */
  suite: number;
  /**
   * The session suites the device accepts: a `u16` bitmap, bit `n − 1`
   * for suite `n`. Zero and a bit this build does not know are refused by name.
   */
  sessionSuites: number;
  deviceId: string;
  spkId: string;
  /**
   * The device's monotonic rotation number: the server
   * accepts a pair only above its high-water mark for the device, and a peer
   * reads the number from the same bytes the device signed.
   */
  spkSeq: number;
  x25519SpkPub: Uint8Array;
  mlkemSpkPub: Uint8Array;
  createdAt: string;
}

/**
 * The exact bytes `I_dev` signs over a signed prekey.
 *
 * ONE signature covering BOTH the classical and the post-quantum half, plus
 * the ids. Separate signatures would let the gateway splice the `SPK` from one
 * bundle onto the `PQSPK` of another, or replay a RETIRED prekey whose private
 * key later leaked — the signature would still verify over each half
 * individually. Covering `spk_id` is what lets the handshake header's
 * reference be checked against the key it actually names.
 */
export function canonicalSignedPrekey(f: SignedPrekeyFields): Uint8Array {
  if (!Number.isSafeInteger(f.spkSeq) || f.spkSeq < 1) {
    throw new Error(`canonical: spk_seq ${f.spkSeq} is not a positive integer`);
  }
  return canonicalBytes([
    LABEL_PREKEY,
    bindSuite(f.suite, "signed prekey"),
    requireSessionSuites(f.sessionSuites, "signed prekey"),
    f.deviceId,
    f.spkId,
    f.spkSeq,
    f.x25519SpkPub,
    f.mlkemSpkPub,
    f.createdAt,
  ]);
}

/**
 * v5: every member carries a role, and the link carries a succession proof or
 * says it has none. v4 is a private group's log (`groupStateV4.ts`), so a public
 * link skips it: the labels keep the two formats apart.
 */
const LABEL_GROUP_STATE = "anchat-group-state-v5";

/** A member's standing in a public group, as the chain records it. */
export type PublicGroupRole = "OWNER" | "ADMIN" | "MEMBER";

export const PUBLIC_GROUP_ROLES: ReadonlySet<string> = new Set(["OWNER", "ADMIN", "MEMBER"]);

/**
 * A member as any group chain verdict lists them: the account and its key. A public
 * group's verdict also names the role; a private group's log keeps its own members
 * (`groupStateV4.ts`) and reaches a verdict only through this shape.
 */
export interface ChainMember {
  userId: string;
  accountPublicKey: Uint8Array;
  role?: string;
}

/** A member of a public group, as the state chain records them. */
export interface GroupMember {
  userId: string;
  /** The member's account identity key — the same `I_acct` a safety number binds. */
  accountPublicKey: Uint8Array;
  /**
   * Signed with the membership, so who may change what is judged by every member
   * against the state before, never taken from the server's rows.
   */
  role: PublicGroupRole;
}

/**
 * One link of a group's state chain.
 *
 * Deliberately NOT a snapshot. Each link names the state it extends, so the
 * chain — not any single value — is what carries the history.
 */
export interface GroupStateLinkFields {
  suite: number;
  conversationId: string;
  /** Position in the chain. 0 is the genesis link, written when the group is created. */
  seq: number;
  /** The hash of the link this one extends. All-zero for genesis. */
  prevStateHash: Uint8Array;
  /** The membership AFTER this change, so a link is verifiable without replaying the chain. */
  members: ReadonlyArray<GroupMember>;
  /**
   * The vanish proof of an owner whose account is gone, carried only by the link
   * that hands the group to an admin without the owner's signature. Null on every
   * other link.
   */
  proof: Uint8Array | null;
  /** The member who authorised this change and whose `I_acct` signs the link. */
  authorUserId: string;
  createdAt: string;
}

/**
 * The exact bytes a member signs for one link of the group state chain.
 *
 * WHAT THIS IS FOR
 *
 * A pairwise safety number confirms two people are talking to each other. It
 * says nothing about who else is in a group, and the protocol is blunt about the
 * consequence: with membership sourced from the gateway's event log, a gateway
 * can inject a member it controls, and every honest member will dutifully
 * distribute the next key rotation TO THE ATTACKER — with no safety number
 * anywhere changing. That is the group analogue of the key substitution this
 * app already saw on testnet, and the pairwise safety number does not reach it.
 *
 * WHY A CHAIN AND NOT A COUNTER
 *
 * Membership needs an ORDER — otherwise a member who has not yet applied the
 * newest change cannot be told apart from a member being lied to, and the
 * warning fires on the ordinary case until people learn to dismiss it.
 *
 * A server-supplied counter would supply that order and would be a gift to the
 * adversary: the gateway is untrusted by construction, so a number it
 * controls lets it present a real disagreement as a version skew — show one
 * member five at epoch 5 and another six at epoch 6, and both conclude one of
 * them is simply behind. The order has to come from something the gateway
 * cannot write.
 *
 * Chaining `prevStateHash` under a member's signature is that something. Being
 * behind is provable — your head is an ancestor of mine — and being lied to is
 * a fork, which no ancestor check can excuse.
 *
 * WHAT IS NOT IN HERE, AND WHY
 *
 * Members contribute their account key, NOT their device roster. A member
 * adding one of their own devices must not require another member to sign a
 * group link, and their device set is already attested where it belongs:
 * signed by their own `I_acct` in their roster and bound into `RC`. This
 * chain answers WHO IS IN THE GROUP; the roster answers what devices each of them
 * has. Folding the second into the first would make every device addition a
 * group-membership event and put one member's routine act behind another
 * member's signature.
 *
 * ROLES ARE IN HERE. Who may add, remove or crown whom is judged by every member
 * against the roles of the state before (`judgePublicGroupChange`). Roles held
 * only in the server's rows would leave that judgement to the server, and a plain
 * member with a hostile server could then add anyone or drop anyone.
 *
 * SORTED BY USER ID, COUNT FRAMED — the same rules and the same reasons as the
 * device roster: a set has no inherent order, and an unframed count leaves the
 * boundary between the last member and the trailing fields movable.
 */
export function canonicalGroupStateLink(f: GroupStateLinkFields): Uint8Array {
  const members = [...f.members].sort((a, b) =>
    a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0,
  );

  const fields: Array<string | number | Uint8Array> = [
    LABEL_GROUP_STATE,
    bindSuite(f.suite, "group-state link"),
    f.conversationId,
    f.seq,
    f.prevStateHash,
    members.length,
  ];
  for (const m of members) fields.push(m.userId, m.accountPublicKey, m.role);
  // The flag frames a proof's absence apart from an empty proof, so the two can
  // never share one signature.
  fields.push(f.proof ? "1" : "0", f.proof ?? new Uint8Array(0));
  fields.push(f.authorUserId, f.createdAt);

  return canonicalBytes(fields);
}
