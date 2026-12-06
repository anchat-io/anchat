/**
 * The rule every verifier applies to a roster chain — peers AND this
 * account's own devices, through this one module.
 *
 * WHAT IT DECIDES
 *
 * Whether a roster link EXTENDS a chain this device already holds. A roster
 * that is merely signed by `I_acct` is not enough: `I_acct` comes from the
 * seed, and the seed is exactly what a phisher has. Each link must also be
 * co-signed by a device that was active in the PREVIOUS link, or by the
 * recovery key `R` — and must name the previous link by hash, carry the same
 * `R_pub`, and follow it by exactly one version.
 *
 * WHY THIS ONE PLACE
 *
 * A seed holder who could get a roster past ANY verifier — a peer, or one of
 * the owner's own devices deciding who gets self-copies and sender keys — would
 * be a device of the account. So there is one function, and every path that
 * stores a roster calls it; nothing is stored that it did not accept.
 *
 * TWO FACTS, TWO NAMES
 *
 * A link that is older than what we hold (rolled back), the same link again
 * (unchanged), a DIFFERENT link at a version we hold (equivocation), and a link
 * the rule refuses are four different facts, and each has its own verdict.
 */

import { constantTimeEqual } from "@/data/crypto/utils/encoding";
import { verifyAccountIdentitySignature } from "./accountIdentity";
import { verifyEd25519Strict } from "./ed25519Strict";
import {
  accountSignedBytes,
  cosignedBytes,
  entryDescribes,
  GENESIS_PREV_HASH,
  rosterLinkHash,
  type SignedRoster,
} from "./roster";
import { sameProfileAtRemoval, type RosterEntry } from "./canonical";
import {
  CREDENTIAL_TTL_MS,
  CREDENTIAL_WINDOW_SKEW_MS,
  MAX_DEVICES_PER_ACCOUNT,
  ROSTER_TTL_MS,
} from "./rosterPolicy";
import { parseStrictTime } from "./strictTime";

/**
 * The `recovery_pub` a genesis commits to when the owner chose no recovery
 * words: 32 zero bytes. Not a key — no Ed25519 key is all
 * zeros, and the chain rule refuses every recovery link under it outright
 * (`no-recovery-key`) rather than leave it to a signature check. Since a
 * chain's `recovery_pub` never changes (`recovery-key-changed`), an account
 * created without words can never be given them later:
 * a new device joins it only by an existing device's approval.
 */
export const NO_RECOVERY_KEY = new Uint8Array(32);

/** Does this chain commit to a recovery key at all? */
export function hasRecoveryKey(recoveryPub: Uint8Array): boolean {
  return !constantTimeEqual(recoveryPub, NO_RECOVERY_KEY);
}

/** What a verifier keeps about an account's chain: enough to judge the next link. */
export interface RosterChainHead {
  /** The latest accepted link. */
  roster: SignedRoster;
  /** H(roster) — the next link's `prevRosterHash`. */
  hash: Uint8Array;
  /** H(genesis) — pinned, and bound into the safety number. */
  rootHash: Uint8Array;
  /**
   * Every device id any accepted link has ever listed as revoked. The latest
   * roster alone forgets an id once "clear revoked entry" removes it, and a
   * revoked id must never become active again.
   */
  revokedEver: ReadonlySet<string>;
}

export type LinkRefusal =
  | "wrong-account"
  | "bad-account-signature"
  | "bad-cosignature"
  | "version-gap"
  | "prev-hash-mismatch"
  | "recovery-key-changed"
  | "cosigner-not-active"
  | "cosigner-credential-mismatch"
  | "device-in-both-sets"
  | "revoked-device-returned"
  /** The same device id listed twice in the active set, or twice in the revoked set. */
  | "duplicate-device"
  /**
   * More active devices than an account may hold (`MAX_DEVICES_PER_ACCOUNT`,
   * wireSizes.json). The set a link lists is the ACTIVE devices — a revoked one
   * is in `revoked`, so it frees its slot. Every fan-out is bounded by it (a
   * message carries at most twice as many envelopes), peers refuse a roster
   * past it, and the writers answer it as `DEVICE_LIMIT`.
   */
  | "device-limit"
  /**
   * A device active in the previous link is absent from this one without being
   * revoked. A device leaves only by revocation — otherwise its id never enters
   * the cumulative revoked set, and a later link could list it again.
   */
  | "dropped-without-revocation"
  /**
   * A device this link revokes that N did not list. A revocation is of a device of the account: an id it never had is
   * not one, and a server empties a revoked device's key mailbox by its id —
   * a link revoking another account's device id would empty that one's.
   */
  | "revoked-not-listed"
  /**
   * A revocation dated otherwise than the link that makes it, or a carried
   * revocation re-dated. The date says whether
   * a device was REMOVED or pruned for disuse — on the device itself, the
   * difference between "your account is compromised" and "signed out after a
   * long time" — so it is the link's own signed `issued_at`, and it never moves.
   */
  | "revocation-time-mismatch"
  | "removal-profile-version-changed"
  | "removal-profile-commitment"
  /**
   * A device active in the previous link is listed under a different
   * credential hash, and the link is not that device's own renewal. Any other
   * co-signer could otherwise put a key of its own under the device's id.
   */
  | "credential-replaced"
  | "genesis-malformed"
  | "genesis-after-genesis"
  /** A genesis different from the one pinned for this account: substitution. */
  | "root-substituted"
  /** A recovery link on a chain whose genesis committed to no recovery key. */
  | "no-recovery-key"
  // ---- times and windows ----
  /** A time that is not in the one spelling (`strictTime`). The parsers refuse it first. */
  | "time-malformed"
  /** `issued_at` earlier than the previous link's. */
  | "issued-before-previous"
  /** The link's `expires_at` is not after `issued_at`, or reaches past `issued_at + ROSTER_TTL`. */
  | "roster-window-invalid"
  /** A device listed although it has lapsed at the link's `issued_at`. */
  | "lapsed-device-listed"
  /** A listed credential whose window reaches past `issued_at + CREDENTIAL_TTL` (and the skew). */
  | "credential-window-too-long"
  /** The co-signer's credential has lapsed at `issued_at`, and the link is not a revive. */
  | "cosigner-expired"
  /** A lapsed primary's revive that does more, or less, than renew it alone. */
  | "revive-malformed"
  /** A `renewed_credential` that is not the co-signer's, keeps not its keys, or is not what the link lists. */
  | "renewal-malformed"
  /**
   * A renewal that commits to the delivery key the credential it replaces
   * committed to. The delivery key rotates with the
   * credential and only then: a renewal that kept it would keep one outer-seal
   * key for the device's whole life.
   */
  | "renewal-delivery-key-reused"
  /** The primary the link names is not one it lists. */
  | "primary-not-listed"
  /** The primary changed in a way nothing authorizes. */
  | "primary-changed-without-authority"
  /** A primary transfer that also adds, renews, clears or revokes a valid device. */
  | "primary-transfer-malformed";

export type ChainStep =
  | { kind: "extended"; head: RosterChainHead }
  /** The link we already hold, served again. */
  | { kind: "unchanged" }
  /** Older than what we hold: suppression or replay. Nothing stored. */
  | { kind: "rolled-back"; headVersion: number; servedVersion: number }
  /** A DIFFERENT link at a version we hold: the gateway is showing two histories. */
  | { kind: "equivocation"; version: number }
  | { kind: "refused"; reason: LinkRefusal; version: number }
  /**
   * A link the rule would accept, signed later than the walker's own server
   * time allows (`walkChain`'s `notAfterMs`). Not refused and not stored: the
   * walk stops before it and the next walk judges it again.
   */
  | { kind: "not-yet"; version: number; issuedAt: string };

/**
 * Accept an account's genesis on first sight (TOFU) — or, when a root
 * is already pinned for the account, only if it IS that root.
 */
export function acceptGenesis(
  genesis: SignedRoster,
  userId: string,
  accountPublicKey: Uint8Array,
  pinnedRootHash: Uint8Array | null,
): ChainStep {
  const version = genesis.rosterVersion;
  if (genesis.userId !== userId) return refused("wrong-account", version);
  const auth = genesis.authorization;
  if (auth.kind !== "genesis") return refused("genesis-malformed", version);
  const only = genesis.devices.length === 1 ? genesis.devices[0] : null;
  if (
    version !== 1 ||
    genesis.revoked.length !== 0 ||
    !only ||
    only.deviceId !== auth.deviceId ||
    genesis.primaryDeviceId !== auth.deviceId ||
    genesis.renewedCredential !== null ||
    auth.credential.deviceId !== auth.deviceId ||
    auth.credential.userId !== userId ||
    !constantTimeEqual(genesis.prevRosterHash, GENESIS_PREV_HASH) ||
    genesis.recoveryPub.length !== 32
  ) {
    return refused("genesis-malformed", version);
  }
  if (!entryDescribes(only, auth.credential)) {
    return refused("cosigner-credential-mismatch", version);
  }
  const times = linkTimes(genesis);
  if (!times) return refused("time-malformed", version);
  const windowProblem = windowRefusal(genesis, times);
  if (windowProblem) return refused(windowProblem, version);
  if (!verifyEd25519Strict(genesis.cosig, cosignedBytes(genesis), auth.credential.ed25519Pub)) {
    return refused("bad-cosignature", version);
  }
  if (
    !verifyAccountIdentitySignature(
      accountSignedBytes(genesis, genesis.cosig),
      genesis.accountSig,
      accountPublicKey,
    )
  ) {
    return refused("bad-account-signature", version);
  }
  const hash = rosterLinkHash(genesis);
  if (pinnedRootHash && !constantTimeEqual(hash, pinnedRootHash)) {
    return refused("root-substituted", version);
  }
  return {
    kind: "extended",
    head: { roster: genesis, hash, rootHash: hash, revokedEver: new Set() },
  };
}

/** A link's times, in milliseconds; null when any is not in the one spelling. */
interface LinkTimes {
  issuedAt: number;
  expiresAt: number;
  /** Each listed device's `cred_expires_at`, by id. */
  credExpiresAt: Map<string, number>;
}

function tryTime(value: string): number | null {
  try {
    return parseStrictTime(value);
  } catch {
    // Not a failure to hide: the caller turns it into the refusal
    // `time-malformed`, which is the answer about this link.
    return null;
  }
}

function linkTimes(link: SignedRoster): LinkTimes | null {
  const issuedAt = tryTime(link.issuedAt);
  const expiresAt = tryTime(link.expiresAt);
  if (issuedAt === null || expiresAt === null) return null;
  const credExpiresAt = new Map<string, number>();
  for (const d of link.devices) {
    const t = tryTime(d.credExpiresAt);
    if (t === null) return null;
    credExpiresAt.set(d.deviceId, t);
  }
  for (const r of link.revoked) if (tryTime(r.revokedAt) === null) return null;
  const auth = link.authorization;
  if (auth.kind !== "recovery") {
    if (
      tryTime(auth.credential.createdAt) === null ||
      tryTime(auth.credential.expiresAt) === null
    ) {
      return null;
    }
  }
  const renewed = link.renewedCredential;
  if (renewed && (tryTime(renewed.createdAt) === null || tryTime(renewed.expiresAt) === null)) {
    return null;
  }
  return { issuedAt, expiresAt, credExpiresAt };
}

/**
 * The windows every link must keep: its own, inside the roster
 * bound; every listed device valid at `issued_at`; no listed credential
 * reaching past what a credential minted now could. Shared by genesis and
 * every later link, so neither can skip one.
 */
function windowRefusal(link: SignedRoster, t: LinkTimes): LinkRefusal | null {
  if (!(t.expiresAt > t.issuedAt && t.expiresAt <= t.issuedAt + ROSTER_TTL_MS)) {
    return "roster-window-invalid";
  }
  for (const d of link.devices) {
    const until = t.credExpiresAt.get(d.deviceId) as number;
    if (until > t.issuedAt + CREDENTIAL_TTL_MS + CREDENTIAL_WINDOW_SKEW_MS) {
      return "credential-window-too-long";
    }
    if (until <= t.issuedAt) return "lapsed-device-listed";
  }
  return null;
}

/** Two entries for one device that say exactly the same thing. */
function sameEntry(a: RosterEntry, b: RosterEntry): boolean {
  return (
    constantTimeEqual(a.credHash, b.credHash) &&
    a.credExpiresAt === b.credExpiresAt &&
    constantTimeEqual(a.keysHash, b.keysHash)
  );
}

/**
 * Who takes the primary role when the primary removes itself: the
 * listed device renewed most recently — the latest `cred_expires_at` — and,
 * between two renewed at the same instant, the lowest device id. One answer,
 * computed the same by every builder and every verifier.
 */
export function primarySuccessor(devices: ReadonlyArray<RosterEntry>): string | null {
  let best: RosterEntry | null = null;
  let bestUntil = -Infinity;
  for (const d of devices) {
    const until = parseStrictTime(d.credExpiresAt, "cred_expires_at");
    if (best === null || until > bestUntil || (until === bestUntil && d.deviceId < best.deviceId)) {
      best = d;
      bestUntil = until;
    }
  }
  return best ? best.deviceId : null;
}

/**
 * Does `next` extend the chain at `head`? The rule, in full.
 *
 * The version is judged FIRST, because a rolled-back or repeated link carries
 * genuinely valid signatures — signature-first would invite a caller to
 * short-circuit on "signature ok" before learning it is old. Then, in this
 * order, which the Go mirror (`ExtendChain`) keeps step for step: the
 * signatures, the membership, the times, the renewal, the windows, the
 * co-signer's authority, the primary.
 */
export function extendChain(
  head: RosterChainHead,
  next: SignedRoster,
  accountPublicKey: Uint8Array,
): ChainStep {
  const current = head.roster;
  const version = next.rosterVersion;
  const position = positionStep(head, next);
  if (position) return position;

  const problem =
    signatureRefusal(current, next, accountPublicKey) ?? membershipRefusal(head, next);
  if (problem) return refused(problem, version);

  // ---- time ----
  const times = linkTimes(next);
  const prevIssued = tryTime(current.issuedAt);
  if (!times || prevIssued === null) return refused("time-malformed", version);
  const issued = times.issuedAt;
  if (issued < prevIssued) return refused("issued-before-previous", version);

  const authority = authorityAt(current, next, issued);
  const later =
    renewalRefusal(current, next, issued) ??
    windowRefusal(next, times) ??
    authority.refusal ??
    primaryRefusal(current, next, issued, authority.cosignerValid);
  if (later) return refused(later, version);

  const revokedEver = new Set(head.revokedEver);
  for (const r of next.revoked) revokedEver.add(r.deviceId);
  return {
    kind: "extended",
    head: { roster: next, hash: rosterLinkHash(next), rootHash: head.rootHash, revokedEver },
  };
}

/**
 * Where `next` stands against the head: another account's, older (a
 * rollback), the same version (the same link, or a second history), a gap, or
 * not chained to the head. Null when it is the head's very next link.
 */
function positionStep(head: RosterChainHead, next: SignedRoster): ChainStep | null {
  const current = head.roster;
  const version = next.rosterVersion;
  if (next.userId !== current.userId) return refused("wrong-account", version);
  if (version <= current.rosterVersion) {
    if (version < current.rosterVersion) {
      return { kind: "rolled-back", headVersion: current.rosterVersion, servedVersion: version };
    }
    return constantTimeEqual(rosterLinkHash(next), head.hash)
      ? { kind: "unchanged" }
      : { kind: "equivocation", version };
  }
  if (version !== current.rosterVersion + 1) return refused("version-gap", version);
  if (!constantTimeEqual(next.prevRosterHash, head.hash)) {
    return refused("prev-hash-mismatch", version);
  }
  if (!constantTimeEqual(next.recoveryPub, current.recoveryPub)) {
    return refused("recovery-key-changed", version);
  }
  return null;
}

/** The co-signature — a device of N, or `R` — and the account signature over both. */
function signatureRefusal(
  current: SignedRoster,
  next: SignedRoster,
  accountPublicKey: Uint8Array,
): LinkRefusal | null {
  const auth = next.authorization;
  if (auth.kind === "genesis") return "genesis-after-genesis";
  if (auth.kind === "device") {
    // The co-signer must be ACTIVE in the link being extended, and its
    // embedded credential must be the one that link listed for it — never a
    // credential looked up by id, which a seed holder could mint afresh.
    const listed = current.devices.find(d => d.deviceId === auth.deviceId);
    if (!listed) return "cosigner-not-active";
    if (auth.credential.userId !== current.userId || !entryDescribes(listed, auth.credential)) {
      return "cosigner-credential-mismatch";
    }
    if (!verifyEd25519Strict(next.cosig, cosignedBytes(next), auth.credential.ed25519Pub)) {
      return "bad-cosignature";
    }
  } else if (!hasRecoveryKey(current.recoveryPub)) {
    return "no-recovery-key";
  } else if (!verifyEd25519Strict(next.cosig, cosignedBytes(next), current.recoveryPub)) {
    return "bad-cosignature";
  }
  return verifyAccountIdentitySignature(
    accountSignedBytes(next, next.cosig),
    next.accountSig,
    accountPublicKey,
  )
    ? null
    : "bad-account-signature";
}

/**
 * Who `next` lists and revokes, against N: each id once, never in both sets,
 * never back from revocation, every device of N either kept as it was or
 * revoked — the one change allowed to a kept entry being the co-signer's own
 * renewal, judged in `renewalRefusal`.
 */
function membershipRefusal(head: RosterChainHead, next: SignedRoster): LinkRefusal | null {
  const current = head.roster;
  const nextRevoked = new Set(next.revoked.map(r => r.deviceId));
  // A set lists each id once. Two entries for one id — two credential hashes
  // for one device — would leave every reader to pick one, and readers that
  // pick differently disagree about which keys the device holds.
  if (
    nextRevoked.size !== next.revoked.length ||
    new Set(next.devices.map(d => d.deviceId)).size !== next.devices.length
  ) {
    return "duplicate-device";
  }
  if (next.devices.length > MAX_DEVICES_PER_ACCOUNT) return "device-limit";
  const listedBefore = new Map(current.devices.map(d => [d.deviceId, d]));
  const auth = next.authorization;
  const renewing = next.renewedCredential !== null && auth.kind === "device" ? auth.deviceId : null;
  for (const d of next.devices) {
    if (nextRevoked.has(d.deviceId)) return "device-in-both-sets";
    if (head.revokedEver.has(d.deviceId)) return "revoked-device-returned";
    // A DEVICE KEEPS WHAT IT IS. One listed in both links is listed
    // identically in both — the one exception is the co-signer renewing its
    // own window, judged below. Any other co-signer (another device, or R)
    // could otherwise put a key of its own under the device's id: contacts
    // would seal to it, and the id would vouch for links it never signed.
    const before = listedBefore.get(d.deviceId);
    if (before && d.deviceId !== renewing && !sameEntry(before, d)) {
      return "credential-replaced";
    }
  }
  const nextActive = new Set(next.devices.map(d => d.deviceId));
  for (const d of current.devices) {
    if (!nextActive.has(d.deviceId) && !nextRevoked.has(d.deviceId)) {
      return "dropped-without-revocation";
    }
  }
  // Every id newly revoked is a device N listed — never another account's id —
  // revoked at this link's own `issued_at`; one carried keeps its date.
  const revokedBefore = new Map(current.revoked.map(r => [r.deviceId, r]));
  for (const r of next.revoked) {
    const was = revokedBefore.get(r.deviceId);
    if (was === undefined && !listedBefore.has(r.deviceId)) return "revoked-not-listed";
    if (r.revokedAt !== (was?.revokedAt ?? next.issuedAt)) return "revocation-time-mismatch";
    // The profile a removal committed to never moves afterwards.
    if (was !== undefined && !sameProfileAtRemoval(r.profileAtRemoval, was.profileAtRemoval)) {
      return "removal-profile-version-changed";
    }
    // A new removal commits to what its signer could verify: a device to the profile it opened
    // (or none), a recovery — whose device reads nothing while pending — to nothing.
    if (
      was === undefined &&
      (next.authorization.kind === "recovery") !== (r.profileAtRemoval.state === "unverified")
    ) {
      return "removal-profile-commitment";
    }
  }
  return null;
}

/** The renewal: the co-signer's own, the same keys, a new window, nothing else. */
function renewalRefusal(
  current: SignedRoster,
  next: SignedRoster,
  issued: number,
): LinkRefusal | null {
  const renewed = next.renewedCredential;
  if (!renewed) return null;
  const auth = next.authorization;
  if (auth.kind !== "device") return "renewal-malformed";
  const c = auth.credential;
  const until = parseStrictTime(renewed.expiresAt);
  const entry = next.devices.find(d => d.deviceId === auth.deviceId);
  const sound =
    renewed.userId === current.userId &&
    renewed.deviceId === auth.deviceId &&
    constantTimeEqual(renewed.ed25519Pub, c.ed25519Pub) &&
    constantTimeEqual(renewed.x25519Pub, c.x25519Pub) &&
    constantTimeEqual(renewed.mlkemPub, c.mlkemPub) &&
    // A renewal moves the window and nothing else: the same suite too.
    renewed.suite === c.suite &&
    renewed.createdAt === next.issuedAt &&
    until > issued &&
    until <= issued + CREDENTIAL_TTL_MS &&
    !!entry &&
    entryDescribes(entry, renewed);
  if (!sound) return "renewal-malformed";
  // A DEVICE KEEPS ITS THREE IDENTITY KEYS, AND ROTATES ITS DELIVERY KEY (rule 4,
  // amended). The identity keys are what the device is; the delivery key
  // is what senders seal deposits to, and a renewal is the one moment `I_acct`
  // signs, so it is the one moment the key can move.
  return constantTimeEqual(renewed.deliveryKeysHash, c.deliveryKeysHash)
    ? "renewal-delivery-key-reused"
    : null;
}

/**
 * The co-signer's authority at `issued_at`: valid then, or the
 * primary reviving alone — every other device of N lapsed, the link renewing
 * it and revoking all of them, and doing nothing else.
 */
function authorityAt(
  current: SignedRoster,
  next: SignedRoster,
  issued: number,
): { cosignerValid: boolean; refusal: LinkRefusal | null } {
  const auth = next.authorization;
  if (auth.kind !== "device") return { cosignerValid: true, refusal: null };
  if (parseStrictTime(auth.credential.expiresAt) > issued) {
    return { cosignerValid: true, refusal: null };
  }
  const othersOfN = current.devices.filter(d => d.deviceId !== auth.deviceId);
  const othersLapsed = othersOfN.every(d => parseStrictTime(d.credExpiresAt) <= issued);
  if (current.primaryDeviceId !== auth.deviceId || !next.renewedCredential || !othersLapsed) {
    return { cosignerValid: false, refusal: "cosigner-expired" };
  }
  const newlyRevoked = next.revoked.filter(
    r => !current.revoked.some(p => p.deviceId === r.deviceId),
  );
  const revive =
    next.devices.length === 1 &&
    next.devices[0].deviceId === auth.deviceId &&
    keepsRevokedRecord(current, next) &&
    newlyRevoked.length === othersOfN.length &&
    othersOfN.every(d => newlyRevoked.some(r => r.deviceId === d.deviceId));
  return { cosignerValid: false, refusal: revive ? null : "revive-malformed" };
}

/** Every revoked entry of `current` is still in `next`, unchanged: nothing cleared. */
function keepsRevokedRecord(current: SignedRoster, next: SignedRoster): boolean {
  return current.revoked.every(p =>
    next.revoked.some(
      r =>
        r.deviceId === p.deviceId &&
        r.revokedAt === p.revokedAt &&
        sameProfileAtRemoval(r.profileAtRemoval, p.profileAtRemoval),
    ),
  );
}

/**
 * Who may be primary in `next`. The role moves only:
 *   - to the device a recovery adds;
 *   - from a valid primary that hands it on by a transfer, which changes
 *     nothing else (it may prune lapsed companions, as every link does);
 *   - when the primary is not listed any more: to the co-signer (it revoked
 *     the primary, or the primary lapsed and every link prunes a lapsed
 *     device), or — when the co-signer removed itself — to the successor.
 */
function primaryRefusal(
  current: SignedRoster,
  next: SignedRoster,
  issued: number,
  cosignerValid: boolean,
): LinkRefusal | null {
  const auth = next.authorization;
  const prevPrimary = current.primaryDeviceId;
  // The last valid device removing itself (Forget) — pruning any
  // lapsed device with it — leaves a roster with no device, and so with no
  // primary: "" — only a recovery can extend it. A device co-signer that is
  // listed in N and not in `next` is exactly that removal.
  if (next.devices.length === 0) {
    return next.primaryDeviceId === "" && auth.kind === "device" ? null : "primary-not-listed";
  }
  if (!next.devices.some(d => d.deviceId === next.primaryDeviceId)) return "primary-not-listed";
  const listedBefore = new Set(current.devices.map(d => d.deviceId));

  if (auth.kind === "recovery") {
    return listedBefore.has(next.primaryDeviceId) ? "primary-changed-without-authority" : null;
  }
  if (auth.kind !== "device") return "primary-changed-without-authority";

  if (next.devices.some(d => d.deviceId === prevPrimary)) {
    if (next.primaryDeviceId === prevPrimary) return null;
    if (auth.deviceId !== prevPrimary || !cosignerValid) {
      return "primary-changed-without-authority";
    }
    const added = next.devices.some(d => !listedBefore.has(d.deviceId));
    const prunedOnlyLapsed = next.revoked
      .filter(r => !current.revoked.some(p => p.deviceId === r.deviceId))
      .every(r => {
        const was = current.devices.find(d => d.deviceId === r.deviceId);
        return !!was && parseStrictTime(was.credExpiresAt) <= issued;
      });
    if (
      added ||
      next.renewedCredential !== null ||
      !keepsRevokedRecord(current, next) ||
      !prunedOnlyLapsed
    ) {
      return "primary-transfer-malformed";
    }
    return null;
  }

  // The primary is not listed any more. The co-signer takes the role — unless
  // it removed itself in this same link, primary or companion alike: then the
  // successor among the devices that stay.
  const cosignerStays = next.devices.some(d => d.deviceId === auth.deviceId);
  const expected = cosignerStays ? auth.deviceId : primarySuccessor(next.devices);
  return next.primaryDeviceId === expected ? null : "primary-changed-without-authority";
}

/**
 * `accepted` is every link this walk extended the chain with, in order — the
 * exact objects the rule verified. A caller that needs to know what those links
 * say (who added a device) reads them here, never the served array by version:
 * that array can also hold a link the walk refused at a version it reached.
 */
export type WalkResult =
  | { kind: "accepted"; head: RosterChainHead; accepted: SignedRoster[] }
  /** Nothing new: the links were all ones we hold. */
  | { kind: "unchanged"; head: RosterChainHead; accepted: SignedRoster[] }
  | { kind: "stopped"; at: ChainStep; head: RosterChainHead | null; accepted: SignedRoster[] };

/**
 * Walk served links onto what we hold, one by one.
 *
 * `head` is null on first contact: the first link must then be the genesis
 * (and, if `pinnedRootHash` is known — our own account, or a peer whose cached
 * roster was lost — it must be THAT genesis). Links are applied in version
 * order; the walk stops at the first one the rule does not accept and reports
 * it, keeping everything accepted before it.
 *
 * NOT BEFORE IT WAS SIGNED. `notAfterMs` is the walker's own server
 * time plus `ISSUED_AT_FUTURE_SKEW_MS`. The rule judges every authority at a
 * link's `issued_at`, which the signer chooses: a lapsed primary dating its
 * revive past every companion's window, with a server that accepts it, would
 * otherwise revoke devices still in use. A link the rule accepts but that is
 * dated later than that is `not-yet` — the walk stops before it, records
 * nothing from it, and judges it again next time. The rule itself reads no
 * clock; the walker brings its own.
 */
export function walkChain(
  head: RosterChainHead | null,
  links: ReadonlyArray<SignedRoster>,
  userId: string,
  accountPublicKey: Uint8Array,
  pinnedRootHash: Uint8Array | null,
  notAfterMs: number,
): WalkResult {
  const ordered = [...links].sort((a, b) => a.rosterVersion - b.rosterVersion);
  let current = head;
  const accepted: SignedRoster[] = [];
  for (const link of ordered) {
    let step: ChainStep = current
      ? extendChain(current, link, accountPublicKey)
      : acceptGenesis(link, userId, accountPublicKey, pinnedRootHash);
    if (step.kind === "extended" && parseStrictTime(link.issuedAt) > notAfterMs) {
      step = { kind: "not-yet", version: link.rosterVersion, issuedAt: link.issuedAt };
    }
    if (step.kind === "extended") {
      current = step.head;
      accepted.push(link);
      continue;
    }
    if (step.kind === "unchanged") continue;
    return { kind: "stopped", at: step, head: current, accepted };
  }
  if (!current) {
    return {
      kind: "stopped",
      at: { kind: "refused", reason: "genesis-malformed", version: 0 },
      head: null,
      accepted,
    };
  }
  return accepted.length > 0
    ? { kind: "accepted", head: current, accepted }
    : { kind: "unchanged", head: current, accepted };
}

function refused(reason: LinkRefusal, version: number): ChainStep {
  return { kind: "refused", reason, version };
}

/**
 * Rebuild the head a verifier holds from what it stored.
 *
 * The stored row is what THIS device accepted earlier, so the chain relation is
 * not re-walked — but the link itself is re-verified standalone (its account
 * and co-signatures, which the embedded co-signer credential makes possible),
 * so a tampered row is refused rather than extended.
 */
export function headFromStored(
  stored: SignedRoster,
  rootHash: Uint8Array,
  revokedEver: ReadonlySet<string>,
  accountPublicKey: Uint8Array,
): RosterChainHead {
  if (!verifyStandaloneLink(stored, accountPublicKey)) {
    throw new Error(
      `rosterChain: the stored roster v${stored.rosterVersion} for ${stored.userId} no longer verifies`,
    );
  }
  return { roster: stored, hash: rosterLinkHash(stored), rootHash, revokedEver };
}

/**
 * The signatures of one link, checked on their own: the account signature,
 * and the co-signature under the key the link names (the embedded co-signer
 * credential, or `R`). Says nothing about whether the link EXTENDS anything —
 * that is `extendChain`. For re-checking a row this device stored itself.
 */
export function verifyStandaloneLink(link: SignedRoster, accountPublicKey: Uint8Array): boolean {
  const auth = link.authorization;
  const cosigKey = auth.kind === "recovery" ? link.recoveryPub : auth.credential.ed25519Pub;
  if (auth.kind !== "recovery") {
    const listed =
      auth.kind === "genesis" ? link.devices.find(d => d.deviceId === auth.deviceId) : null;
    if (auth.kind === "genesis" && (!listed || !entryDescribes(listed, auth.credential))) {
      return false;
    }
  }
  return (
    verifyEd25519Strict(link.cosig, cosignedBytes(link), cosigKey) &&
    verifyAccountIdentitySignature(
      accountSignedBytes(link, link.cosig),
      link.accountSig,
      accountPublicKey,
    )
  );
}
