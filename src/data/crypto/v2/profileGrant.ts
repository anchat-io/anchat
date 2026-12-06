/**
 * PROFILE GRANT, WANT AND OWN-DEVICE ROOT MAIL.
 *
 * Four plaintexts that travel INSIDE a pairwise ratchet session (device mail,
 * or the `profile_grant` field of a sender-key distribution) — the server never
 * sees one. Each is a length-framed canonical string (canonical.ts) that begins
 * with its own label, so a grant can never be read as a want or as a roster
 * signature — or a change notice — and carries the cipher-suite id inside the sealed
 * bytes: a reader that does not know the suite says `UnsupportedSuiteError`.
 *
 * WHO SAID IT. The grant names its owner (user and device). The receiver
 * requires that pair to equal the AUTHENTICATED identity of the session that
 * delivered it — `acceptProfileGrant` takes it as a parameter and refuses a
 * mismatch — so a contact cannot grant on behalf of anyone else. A grant
 * for an epoch not above the one held for that (owner, tier) is ignored: no
 * downgrade.
 */
import { canonicalBytes, parseCanonical } from "./canonical";
import { CURRENT_SUITE, requireKnownSuite } from "./cipherSuite";
import { PROFILE_KEY_BYTES, assertEpoch, isProfileTier, type ProfileTier } from "./profileKeys";

export const LABEL_PROFILE_GRANT = "anchat-profile-grant-v2";
export const LABEL_PROFILE_WANT = "anchat-profile-want-v2";
export const LABEL_PROFILE_KEYS = "anchat-profile-keys-v3";
export const LABEL_PROFILE_CHANGED = "anchat-profile-changed-v2";

/** The `device-mail` kinds (device-mail-send's allow-list is the server's copy of this). */
export const MAIL_KIND_PROFILE_GRANT = "profile.grant";
export const MAIL_KIND_PROFILE_WANT = "profile.want";
export const MAIL_KIND_PROFILE_KEYS = "profile.keys";
export const MAIL_KIND_PROFILE_CHANGED = "profile.changed";

export class ProfileGrantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfileGrantError";
  }
}

const dec = new TextDecoder("utf-8", { fatal: true });
const str = (b: Uint8Array): string => {
  try {
    return dec.decode(b);
  } catch {
    throw new ProfileGrantError("a field is not valid UTF-8");
  }
};
const int = (b: Uint8Array, what: string): number => {
  const s = str(b);
  if (!/^(0|[1-9][0-9]*)$/.test(s)) throw new ProfileGrantError(`${what} is not a decimal integer`);
  const n = Number(s);
  if (!Number.isSafeInteger(n)) throw new ProfileGrantError(`${what} is out of range`);
  return n;
};

function openFrames(
  bytes: Uint8Array,
  label: string,
  count: (suite: number) => number | null,
): Uint8Array[] {
  let frames: Uint8Array[];
  try {
    frames = parseCanonical(bytes);
  } catch (e) {
    throw new ProfileGrantError(`${label}: ${(e as Error).message}`);
  }
  if (frames.length < 2 || str(frames[0]) !== label) throw new ProfileGrantError(`not a ${label}`);
  const suite = requireKnownSuite(int(frames[1], "suite"), label);
  const want = count(suite);
  if (want !== null && frames.length !== want)
    throw new ProfileGrantError(`${label}: wrong number of fields`);
  return frames;
}

// ---------------------------------------------------------------------------
// grant
// ---------------------------------------------------------------------------

export interface ProfileGrant {
  ownerUserId: string;
  ownerDeviceId: string;
  recipientUserId: string;
  recipientDeviceId: string;
  tier: ProfileTier;
  epoch: number;
  /** `K_tier(epoch)` — the derived key, never `K_p`. */
  key: Uint8Array;
  /** The version the owner had published, so the recipient fetches at once when it is ahead. 0 = none yet. */
  versionHint: number;
}

export function encodeProfileGrant(g: ProfileGrant): Uint8Array {
  assertEpoch(g.epoch, "profile grant");
  if (!isProfileTier(g.tier)) throw new ProfileGrantError("unknown tier");
  if (g.key.length !== PROFILE_KEY_BYTES)
    throw new ProfileGrantError("the granted key must be 32 bytes");
  if (!Number.isSafeInteger(g.versionHint) || g.versionHint < 0)
    throw new ProfileGrantError("version_hint out of range");
  return canonicalBytes([
    LABEL_PROFILE_GRANT,
    CURRENT_SUITE.id,
    g.ownerUserId,
    g.ownerDeviceId,
    g.recipientUserId,
    g.recipientDeviceId,
    g.tier,
    g.epoch,
    g.key,
    g.versionHint,
  ]);
}

export function decodeProfileGrant(bytes: Uint8Array): ProfileGrant {
  const f = openFrames(bytes, LABEL_PROFILE_GRANT, () => 10);
  const tier = int(f[6], "tier");
  if (!isProfileTier(tier)) throw new ProfileGrantError("unknown tier");
  const epoch = int(f[7], "epoch");
  assertEpoch(epoch, "profile grant");
  if (f[8].length !== PROFILE_KEY_BYTES)
    throw new ProfileGrantError("the granted key must be 32 bytes");
  const out: ProfileGrant = {
    ownerUserId: str(f[2]),
    ownerDeviceId: str(f[3]),
    recipientUserId: str(f[4]),
    recipientDeviceId: str(f[5]),
    tier,
    epoch,
    key: f[8],
    versionHint: int(f[9], "version_hint"),
  };
  if (!out.ownerUserId || !out.ownerDeviceId || !out.recipientUserId || !out.recipientDeviceId) {
    throw new ProfileGrantError("a grant names an empty user or device");
  }
  return out;
}

export type GrantVerdict =
  | { verdict: "store"; grant: ProfileGrant }
  | { verdict: "ignored-not-newer"; grant: ProfileGrant };

/**
 * What a receiver does with a decoded grant. `session` is the authenticated
 * identity of the pairwise session that delivered it; `self` is this device.
 * A grant whose owner is not the session's peer, or whose recipient is not this
 * device, is refused — a contact cannot grant on behalf of anyone else.
 */
export function acceptProfileGrant(input: {
  grant: ProfileGrant;
  session: { userId: string; deviceId: string };
  self: { userId: string; deviceId: string };
  heldEpoch: number;
}): GrantVerdict {
  const g = input.grant;
  if (g.ownerUserId !== input.session.userId || g.ownerDeviceId !== input.session.deviceId) {
    throw new ProfileGrantError("the grant's owner is not the session's authenticated peer");
  }
  if (g.recipientUserId !== input.self.userId || g.recipientDeviceId !== input.self.deviceId) {
    throw new ProfileGrantError("the grant is addressed to another device");
  }
  if (g.epoch <= input.heldEpoch) return { verdict: "ignored-not-newer", grant: g };
  return { verdict: "store", grant: g };
}

// ---------------------------------------------------------------------------
// want
// ---------------------------------------------------------------------------

export interface ProfileWant {
  requesterUserId: string;
  requesterDeviceId: string;
  ownerUserId: string;
  tierWanted: ProfileTier;
  /** 0 when the requester holds no key for that tier. */
  epochHeld: number;
}

export function encodeProfileWant(w: ProfileWant): Uint8Array {
  if (!isProfileTier(w.tierWanted)) throw new ProfileGrantError("unknown tier");
  if (!Number.isInteger(w.epochHeld) || w.epochHeld < 0)
    throw new ProfileGrantError("epoch_held out of range");
  return canonicalBytes([
    LABEL_PROFILE_WANT,
    CURRENT_SUITE.id,
    w.requesterUserId,
    w.requesterDeviceId,
    w.ownerUserId,
    w.tierWanted,
    w.epochHeld,
  ]);
}

export function decodeProfileWant(bytes: Uint8Array): ProfileWant {
  const f = openFrames(bytes, LABEL_PROFILE_WANT, () => 7);
  const tier = int(f[5], "tier_wanted");
  if (!isProfileTier(tier)) throw new ProfileGrantError("unknown tier");
  return {
    requesterUserId: str(f[2]),
    requesterDeviceId: str(f[3]),
    ownerUserId: str(f[4]),
    tierWanted: tier,
    epochHeld: int(f[6], "epoch_held"),
  };
}

// ---------------------------------------------------------------------------
// own-device root (mail) — the contacts' keys are the keyring, profileKeyring.ts
// ---------------------------------------------------------------------------

export interface InboundProfileKey {
  ownerUserId: string;
  tier: ProfileTier;
  epoch: number;
  key: Uint8Array;
}

/**
 * What one of the owner's devices hands another BY MAIL: the root of the current
 * epoch and the account's pair code, and nothing that grows. The contacts' keys
 * are NOT here: a control envelope holds only a handful of them
 * (`controlPayloadCapacity`, `wireSizes.json`) and the mailbox keeps a few
 * pending envelopes per device pair (`maxPendingPerPair`), so a list that grows
 * with the contacts cannot travel as mail (tests/specs/padding.test.ts pins both). They live in the own-device keyring object on
 * the server (`profileKeyring.ts`), which a device that holds the root reads.
 */
export interface OwnRootMail {
  /** The root of the current epoch; null in a pair-code mail from a device that holds none. */
  root: { key: Uint8Array; epoch: number; version: number } | null;
  /** The account's pair code, which the server no longer holds in the clear. Empty when none. */
  pairCode: string;
  /**
   * The seq on the account's settings topic the server held `pairCode` at: a
   * receiver takes the code only over an older state it knows. 0: the sender knows none, and
   * the mail says nothing of the code.
   */
  pairCodeSeq: number;
}

/** A pair code is six characters; the bound keeps the mail bounded whatever a sender writes. */
export const MAX_PAIR_CODE_CHARS = 16;

function checkPairCode(code: string, seq: number): void {
  if (code.length > MAX_PAIR_CODE_CHARS) throw new ProfileGrantError("pair code too long");
  if (!Number.isSafeInteger(seq) || seq < 0)
    throw new ProfileGrantError("pair code seq out of range");
  if (seq === 0 && code !== "") throw new ProfileGrantError("a pair code with no server seq");
}

/**
 * `[label, suite, K_p | empty, epoch, version, pair code, pair code seq]`. A mail without a
 * root carries an empty key, epoch and version 0, and must say something of the code (seq > 0).
 */
export function encodeOwnRoot(m: OwnRootMail): Uint8Array {
  checkPairCode(m.pairCode, m.pairCodeSeq);
  if (m.root === null) {
    if (m.pairCodeSeq === 0)
      throw new ProfileGrantError("an own mail with neither a root nor a pair code");
    return canonicalBytes([
      LABEL_PROFILE_KEYS,
      CURRENT_SUITE.id,
      new Uint8Array(0),
      0,
      0,
      m.pairCode,
      m.pairCodeSeq,
    ]);
  }
  assertEpoch(m.root.epoch, "own root mail");
  if (m.root.key.length !== PROFILE_KEY_BYTES) throw new ProfileGrantError("K_p must be 32 bytes");
  if (!Number.isSafeInteger(m.root.version) || m.root.version < 0) {
    throw new ProfileGrantError("version out of range");
  }
  return canonicalBytes([
    LABEL_PROFILE_KEYS,
    CURRENT_SUITE.id,
    m.root.key,
    m.root.epoch,
    m.root.version,
    m.pairCode,
    m.pairCodeSeq,
  ]);
}

export function decodeOwnRoot(bytes: Uint8Array): OwnRootMail {
  const f = openFrames(bytes, LABEL_PROFILE_KEYS, () => 7);
  const pairCode = str(f[5]);
  const pairCodeSeq = int(f[6], "pair_code_seq");
  checkPairCode(pairCode, pairCodeSeq);
  if (f[2].length === 0) {
    if (int(f[3], "epoch") !== 0 || int(f[4], "version") !== 0 || pairCodeSeq === 0) {
      throw new ProfileGrantError("an own mail without a root carries no epoch and a pair code");
    }
    return { root: null, pairCode, pairCodeSeq };
  }
  if (f[2].length !== PROFILE_KEY_BYTES) throw new ProfileGrantError("K_p must be 32 bytes");
  const epoch = int(f[3], "epoch");
  assertEpoch(epoch, "own root mail");
  return { root: { key: f[2], epoch, version: int(f[4], "version") }, pairCode, pairCodeSeq };
}

// ---------------------------------------------------------------------------
// change notice
// ---------------------------------------------------------------------------

/**
 * "My profile is at `version` now" — what the owner's device mails each device it
 * granted the current epoch to, once a publish of that epoch has landed. Previously
 * a contact saw an edit at once because `users/global` broadcast it, in the
 * clear, to everyone; the pull that replaced it waited for the next trigger, so a
 * rename never showed on the other phone. The notice carries no
 * profile field and no key: the receiver fetches the blob it already may read.
 *
 * It names both ends, like a grant, so it is judged against the session that
 * delivered it: a contact cannot make a device fetch on another's behalf.
 */
export interface ProfileChanged {
  ownerUserId: string;
  ownerDeviceId: string;
  recipientUserId: string;
  recipientDeviceId: string;
  epoch: number;
  /** The owner's version when the notice was SEALED, which is at send. */
  version: number;
}

export function encodeProfileChanged(n: ProfileChanged): Uint8Array {
  assertEpoch(n.epoch, "profile change notice");
  if (!Number.isSafeInteger(n.version) || n.version < 1)
    throw new ProfileGrantError("version out of range");
  return canonicalBytes([
    LABEL_PROFILE_CHANGED,
    CURRENT_SUITE.id,
    n.ownerUserId,
    n.ownerDeviceId,
    n.recipientUserId,
    n.recipientDeviceId,
    n.epoch,
    n.version,
  ]);
}

export function decodeProfileChanged(bytes: Uint8Array): ProfileChanged {
  const f = openFrames(bytes, LABEL_PROFILE_CHANGED, () => 8);
  const epoch = int(f[6], "epoch");
  assertEpoch(epoch, "profile change notice");
  const version = int(f[7], "version");
  if (version < 1) throw new ProfileGrantError("version out of range");
  const out: ProfileChanged = {
    ownerUserId: str(f[2]),
    ownerDeviceId: str(f[3]),
    recipientUserId: str(f[4]),
    recipientDeviceId: str(f[5]),
    epoch,
    version,
  };
  if (!out.ownerUserId || !out.ownerDeviceId || !out.recipientUserId || !out.recipientDeviceId) {
    throw new ProfileGrantError("a change notice names an empty user or device");
  }
  return out;
}

// ---------------------------------------------------------------------------
// card hand-over (rides the archive-key share an admission seals)
// ---------------------------------------------------------------------------

export const LABEL_PROFILE_CARD_HANDOVER = "anchat-profile-card-handover-v1";

/**
 * The admitting member's own CARD key, handed to the newcomer inside the sealed
 * archive-key share. It names no recipient: a share is one plaintext for every
 * device of the newcomer, and the pairwise session it is sealed in already binds
 * who receives it. It names its owner, and the receiver requires that pair to be
 * the session's authenticated peer, as for a grant.
 */
export interface ProfileCardHandover {
  ownerUserId: string;
  ownerDeviceId: string;
  epoch: number;
  /** `K_card(epoch)` — the card tier's key and no other. */
  key: Uint8Array;
  /** The version the owner had published; 0 = none yet. */
  versionHint: number;
}

export function encodeProfileCardHandover(h: ProfileCardHandover): Uint8Array {
  assertEpoch(h.epoch, "card hand-over");
  if (h.key.length !== PROFILE_KEY_BYTES)
    throw new ProfileGrantError("the handed key must be 32 bytes");
  if (!Number.isSafeInteger(h.versionHint) || h.versionHint < 0)
    throw new ProfileGrantError("version_hint out of range");
  if (!h.ownerUserId || !h.ownerDeviceId)
    throw new ProfileGrantError("a card hand-over names an empty user or device");
  return canonicalBytes([
    LABEL_PROFILE_CARD_HANDOVER,
    CURRENT_SUITE.id,
    h.ownerUserId,
    h.ownerDeviceId,
    h.epoch,
    h.key,
    h.versionHint,
  ]);
}

export function decodeProfileCardHandover(bytes: Uint8Array): ProfileCardHandover {
  const f = openFrames(bytes, LABEL_PROFILE_CARD_HANDOVER, () => 7);
  const epoch = int(f[4], "epoch");
  assertEpoch(epoch, "card hand-over");
  if (f[5].length !== PROFILE_KEY_BYTES)
    throw new ProfileGrantError("the handed key must be 32 bytes");
  const out: ProfileCardHandover = {
    ownerUserId: str(f[2]),
    ownerDeviceId: str(f[3]),
    epoch,
    key: f[5],
    versionHint: int(f[6], "version_hint"),
  };
  if (!out.ownerUserId || !out.ownerDeviceId) {
    throw new ProfileGrantError("a card hand-over names an empty user or device");
  }
  return out;
}

/**
 * What a receiver does with a decoded card hand-over. `session` is the
 * authenticated identity of the pairwise session the share was sealed in: an
 * owner that is not that peer is refused — nobody hands over another account's key.
 */
export function acceptProfileCardHandover(input: {
  handover: ProfileCardHandover;
  session: { userId: string; deviceId: string };
  heldEpoch: number;
}): "store" | "ignored-not-newer" {
  const h = input.handover;
  if (h.ownerUserId !== input.session.userId || h.ownerDeviceId !== input.session.deviceId) {
    throw new ProfileGrantError("the card's owner is not the session's authenticated peer");
  }
  return h.epoch <= input.heldEpoch ? "ignored-not-newer" : "store";
}
