/**
 * Which key may sign an account's profile (reader rule step 2).
 *
 * The blob names a signing DEVICE. Its public key is not in the roster (the
 * roster commits to a hash of each credential), so it comes from the device's
 * credential — served with its prekey bundle by `prekeys.fetch`, without
 * claiming a one-time prekey (`claim_one_time: false`, the same call the
 * handshake's session replacement makes) — and is trusted ONLY after the same check every
 * handshake applies to a credential (`verifyDeviceCredential`): the account's
 * key signed it, and the account's VERIFIED roster lists exactly those keys and
 * has not lapsed them. The gateway is a transport here, never an authority: a
 * credential it invents, or one the roster does not list, yields no key.
 *
 * "Not known" is `null`, with its reason in the log — never a key assumed from
 * a cache the roster has since moved past. The cache is keyed by the roster
 * version it was verified against, so a revocation (a new roster version)
 * invalidates it.
 */
import { constantTimeEqual, fromBase64, toHex } from "@/data/crypto/utils/encoding";
import { deviceKeysHash } from "@/data/crypto/v2/canonical";
import { verifyDeviceCredential } from "@/data/crypto/v2/prekeyBundle";
import { ProfileRefusal } from "@/data/crypto/v2/profileBlob";
import { entryValidAt, rosterLinkHash, type SignedRoster } from "@/data/crypto/v2/roster";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import type { MemberTrust } from "@/core/use-cases/groups/distributeSenderKey";
import { NOT_PUBLISHED_REASONS } from "@/core/use-cases/session/establishSession";
import { logger } from "@/infrastructure/logger";
import { GROWING_WAIT_STEPS_MS, OutboxWait, RpcError } from "@/infrastructure/sync/types";

/** The reason a publish waiting for its signing device's keys carries. */
export const PROFILE_SIGNER_NOT_PUBLISHED = "profile-signer-not-published";

interface PrekeyFetchCredential {
  /** The suite the credential row was stored with; absent is 0, which the verdict names. */
  cred_suite?: number;
  ed25519_pub?: string;
  x25519_pub?: string;
  mlkem_pub?: string;
  /** The delivery-key commitment the account signed inside the credential. */
  delivery_keys_hash?: string;
  account_sig?: string;
  cred_created_at?: string;
  expires_at?: string;
}

export interface SignerKeyDeps {
  /** The account's verified roster and key from local tables, or null when none is held. */
  trustOf: (userId: string) => Promise<MemberTrust | null>;
  /** Fetch and verify the account's roster chain afresh (a peer's, or this account's own). */
  refreshTrust: (userId: string) => Promise<void>;
  /** `prekeys.fetch` with `claim_one_time: false`; throws the RpcError it got. */
  fetchCredential: (userId: string, deviceId: string) => Promise<PrekeyFetchCredential>;
  /** Server time, never the raw device clock. */
  nowMs: () => number;
  /**
   * THIS device's own key, when `(userId, deviceId)` names this device: the
   * credential it generated and published, held locally — or null for any other
   * device, or before it holds one. A blob this device signed is verified with
   * its own key, never fetched: the server serves a credential only with a
   * current signed prekey, and a new account's device publishes those a moment
   * after its first profile.
   */
  ownDeviceKey: (userId: string, deviceId: string) => Promise<Uint8Array | null>;
}

/**
 * The signing device is listed by its roster and has not published its keys
 * yet (`prekeys.fetch` answers `no_credential` / `no_signed_prekey`): a device
 * its account created or admitted a moment ago. Its key is coming, so this is a
 * wait, never "the signer is unknown" and never a refusal of the profile — a
 * publish that read its own new blob before the device's prekeys landed was
 * closed for good on it. An outbox wait: the row is held
 * without an attempt and rechecked at a growing floor, and a reader asks again
 * later.
 */
export class ProfileSignerNotPublishedError extends OutboxWait {
  constructor(
    readonly userId: string,
    readonly deviceId: string,
    readonly detail: string,
  ) {
    super(
      `the profile's signing device has not published its keys yet (${detail})`,
      PROFILE_SIGNER_NOT_PUBLISHED,
      GROWING_WAIT_STEPS_MS[0],
      true,
    );
    this.name = "ProfileSignerNotPublishedError";
  }
}

/**
 * Where a profile says it was signed (blob format 2): the roster version it was
 * published under, and — for a signer the account revoked afterwards — what the server serves to
 * judge it by (`signer_evidence`: the signer's public keys and the links from that version up).
 * Absent `at`: the head alone judges (a caller with no blob, e.g. a hand-over).
 */
export interface SignerAt {
  rosterVersion: number;
  /** The blob's own profile version: held to what the signer's removal committed to. */
  profileVersion: number;
  /**
   * The digest of the PAIR the blob was served in (`profilePairDigestHex(full, card)`, the blob
   * itself in its own tier's slot): at the committed version, it must be the committed pair. The
   * caller refuses an answer without both blobs before it asks (each read path by its own name).
   */
  pairDigestHex: string;
  /**
   * Whether this reader remembers an applied profile of the owner (its own floor). A reader that
   * does not takes the removal's committed point as its floor.
   */
  remembered: boolean;
  evidence: unknown;
}

export type SignerKeyResolver = (
  userId: string,
  deviceId: string,
  at?: SignerAt,
) => Promise<Uint8Array | null>;

/** Why a signer's evidence did not prove it at the blob's version, each its own fact (logged). */
export type SignerAtVersionRefusal =
  | "evidence-absent"
  | "evidence-malformed"
  | "version-ahead-of-head"
  | "signer-active-on-head"
  | "links-not-a-chain"
  | "links-do-not-reach-head"
  | "not-listed-at-version"
  | "keys-not-the-entry"
  | "signed-after-removal"
  | "not-the-committed-blob"
  | "below-committed-floor";

/**
 * THE READER RULE'S STEP 2 FOR A SIGNER NOT ACTIVE AT THE HEAD:
 * one the account removed afterwards, or one still LISTED whose credential has
 * lapsed. A lapsed device's credential is served to nobody (`PEER_DEVICE_EXPIRED`),
 * so the credential path cannot judge it; until a link prunes it, every profile it signed would
 * be `profile-signer-unknown` — and a removal, which must verify the stored profile, could
 * never be signed. Both are judged here, the same way. A profile is valid if its signer was a device of the account at the roster version the
 * blob names — signed, and the head at the publish (the server's guard) — so a profile signed
 * before a removal stays readable and one signed after it is refused (a removed device is listed
 * at no version at or after its removal, and the publish must name the head).
 *
 * Judged against the head THIS device verified (`trust`), never the server's word: the links
 * from the blob's version up are a hash chain whose last link must BE the verified head (its
 * `rosterLinkHash`), so the link at the blob's version is part of the chain already verified and
 * needs no signature of its own; the signer must be listed there, and its three public keys must
 * hash to that entry's `keys_hash`. The answer is its Ed25519 key, or the named reason it is not.
 */
export function verifySignerAtVersion(input: {
  userId: string;
  deviceId: string;
  rosterVersion: number;
  /** The blob's profile version. */
  profileVersion: number;
  /** The served pair's digest, hex (`profilePairDigestHex`). */
  pairDigestHex: string;
  /** Whether the reader remembers an applied profile of the owner. */
  remembered: boolean;
  evidence: unknown;
  trust: Pick<MemberTrust, "roster">;
  /** Server time: whether a listed signer has lapsed at the head. */
  nowMs: number;
}): { ok: true; key: Uint8Array } | { ok: false; reason: SignerAtVersionRefusal } {
  const head = input.trust.roster;
  if (input.evidence === undefined || input.evidence === null) {
    return { ok: false, reason: "evidence-absent" };
  }
  if (input.rosterVersion > head.rosterVersion)
    return { ok: false, reason: "version-ahead-of-head" };
  const onHead = head.devices.find(d => d.deviceId === input.deviceId);
  // ACTIVE at the head: the head judges it (the credential path), never this one.
  // MUTATION: an active signer judged here — a key the account has since rekeyed away from
  // signs again through an old link's entry.
  if (onHead && entryValidAt(onHead, input.nowMs)) {
    return { ok: false, reason: "signer-active-on-head" };
  }
  const ev = input.evidence as {
    device_id?: unknown;
    suite?: unknown;
    ed25519_pub?: unknown;
    x25519_pub?: unknown;
    mlkem_pub?: unknown;
    links?: unknown;
  };
  if (
    ev.device_id !== input.deviceId ||
    !Number.isInteger(ev.suite) ||
    typeof ev.ed25519_pub !== "string" ||
    typeof ev.x25519_pub !== "string" ||
    typeof ev.mlkem_pub !== "string" ||
    !Array.isArray(ev.links) ||
    ev.links.length === 0
  ) {
    return { ok: false, reason: "evidence-malformed" };
  }
  let links: SignedRoster[];
  let keys: { suite: number; ed25519Pub: Uint8Array; x25519Pub: Uint8Array; mlkemPub: Uint8Array };
  try {
    links = (ev.links as Array<Record<string, unknown>>).map(l => {
      const link = parseRosterBlob(
        String(l.roster_blob),
        String(l.account_sig),
        typeof l.cosig === "string" ? l.cosig : null,
      );
      if (link.rosterVersion !== l.roster_version || link.userId !== input.userId) {
        throw new Error("a served link does not match its envelope");
      }
      return link;
    });
    keys = {
      suite: ev.suite as number,
      ed25519Pub: fromBase64(ev.ed25519_pub),
      x25519Pub: fromBase64(ev.x25519_pub),
      mlkemPub: fromBase64(ev.mlkem_pub),
    };
  } catch {
    return { ok: false, reason: "evidence-malformed" };
  }
  if (links[0].rosterVersion !== input.rosterVersion)
    return { ok: false, reason: "links-not-a-chain" };
  for (let i = 1; i < links.length; i++) {
    if (
      links[i].rosterVersion !== links[i - 1].rosterVersion + 1 ||
      !constantTimeEqual(links[i].prevRosterHash, rosterLinkHash(links[i - 1]))
    ) {
      return { ok: false, reason: "links-not-a-chain" };
    }
  }
  const last = links[links.length - 1];
  // MUTATION: the last link not compared with the verified head — a server serves a chain of its
  // own making and any key it likes signs the profile.
  if (
    last.rosterVersion !== head.rosterVersion ||
    !constantTimeEqual(rosterLinkHash(last), rosterLinkHash(head))
  ) {
    return { ok: false, reason: "links-do-not-reach-head" };
  }
  // MUTATION: the signer judged at the head (or any link) instead of the blob's version — a
  // device removed before publishing is accepted.
  const entry = links[0].devices.find(d => d.deviceId === input.deviceId);
  if (!entry) return { ok: false, reason: "not-listed-at-version" };
  let hash: Uint8Array;
  try {
    hash = deviceKeysHash(keys);
  } catch {
    return { ok: false, reason: "evidence-malformed" };
  }
  if (!constantTimeEqual(hash, entry.keysHash)) return { ok: false, reason: "keys-not-the-entry" };
  // LISTED AND LAPSED: no link removed it, so nothing cuts what it signed; it
  // signs as any listed device does, at the version it was listed at (the rollback floor of
  // step 4 still judges). A lapsed device calls nothing on the server, so it publishes nothing
  // new; the first link that prunes it commits to what this rule verified.
  // MUTATION: a lapsed listed signer refused — the account's profile is unreadable, and no
  // device can sign the removal that would prune it.
  if (onHead) return { ok: true, key: keys.ed25519Pub }; // gitleaks:allow
  // THE POINT IS IN THE CHAIN: the link that removed the signer
  // committed, signed, to the profile its removing device verified (epoch, version, digest). A
  // removed device that kept K_p, with the gateway, re-signing under the roster version it was in,
  // can hand a reader nothing but that blob (or, to a reader that remembers, an older one).
  // MUTATION: the committed version not compared — a removed device pushes a profile of its own
  // to every contact still holding the old epoch's key.
  const removal = links.find(l => !l.devices.some(d => d.deviceId === input.deviceId));
  const entryAtRemoval = removal?.revoked.find(r => r.deviceId === input.deviceId);
  if (!entryAtRemoval) return { ok: false, reason: "links-not-a-chain" };
  const committed = entryAtRemoval.profileAtRemoval;
  // A recovery's removal commits to nothing: its device read nothing while pending. The stated
  // residual: a removed device with a hostile gateway can
  // sign FRESH content at any version under a roster version it was listed at, and the restore
  // reads it — name, bio, avatar, never messages; a reader's own floor (step 4) still holds.
  if (committed.state === "unverified") return { ok: true, key: keys.ed25519Pub }; // gitleaks:allow
  // Nothing was published at the removal: whatever the removed device signed came after it.
  if (committed.state === "none") return { ok: false, reason: "signed-after-removal" };
  if (input.profileVersion > committed.version) {
    return { ok: false, reason: "signed-after-removal" };
  }
  // At the committed version, only the pair the removing device verified — whichever tier this
  // reader opens: the digest binds both blobs (`profilePairDigest`).
  // MUTATION: the digest not compared — a removed device re-signs another blob at that version.
  // MUTATION: the full blob's digest alone compared — every card reader is refused for ever, or
  // (compared only when opening the full blob) a removed device re-signs another card.
  if (input.profileVersion === committed.version) {
    return toHex(committed.digest) === input.pairDigestHex
      ? { ok: true, key: keys.ed25519Pub } // gitleaks:allow
      : { ok: false, reason: "not-the-committed-blob" };
  }
  // Below it: only for a reader whose own memory is the floor. One with none (a recovered or new
  // device) takes the committed point as its floor.
  // MUTATION: an older blob accepted with no memory — a removed device steers a new reader to
  // a profile of its own choosing, signed back when it was listed.
  if (!input.remembered) return { ok: false, reason: "below-committed-floor" };
  return { ok: true, key: keys.ed25519Pub }; // gitleaks:allow
}

/** The verdicts about the blob itself, each a named refusal of the reader rule. */
const BLOB_VERDICTS = {
  "signed-after-removal": "profile-signed-after-removal",
  "not-the-committed-blob": "profile-not-the-committed-blob",
  "below-committed-floor": "profile-below-committed-floor",
} as const;

/**
 * The retired-signer half of the resolver, for a caller that has its own head path (a contact
 * read through its door): judge the evidence against the verified head this device holds, and
 * when the served links reach a head newer than it, refresh the head once and judge again.
 */
export function makeRetiredSignerKey(
  deps: Pick<SignerKeyDeps, "trustOf" | "refreshTrust" | "nowMs">,
) {
  return async (userId: string, deviceId: string, at: SignerAt): Promise<Uint8Array | null> => {
    for (let pass = 0; pass < 2; pass++) {
      const trust = await deps.trustOf(userId);
      if (trust) {
        const verdict = verifySignerAtVersion({
          userId,
          deviceId,
          rosterVersion: at.rosterVersion,
          profileVersion: at.profileVersion,
          pairDigestHex: at.pairDigestHex,
          remembered: at.remembered,
          evidence: at.evidence,
          trust,
          nowMs: deps.nowMs(),
        });
        if (verdict.ok) return verdict.key;
        // A verdict about the blob, by name: never "unknown", never asked again.
        const named = BLOB_VERDICTS[verdict.reason as keyof typeof BLOB_VERDICTS];
        if (named) {
          logger.warn("profile.retired_signer_blob_refused", { userId, deviceId, reason: named });
          throw new ProfileRefusal(named, deviceId);
        }
        if (
          verdict.reason !== "links-do-not-reach-head" &&
          verdict.reason !== "version-ahead-of-head"
        ) {
          logger.warn("profile.retired_signer_refused", {
            userId,
            deviceId,
            reason: verdict.reason,
          });
          return null;
        }
        if (pass === 1) {
          logger.warn("profile.retired_signer_refused", {
            userId,
            deviceId,
            reason: verdict.reason,
          });
          return null;
        }
      }
      await deps.refreshTrust(userId);
    }
    return null;
  };
}

export function makeSignerKeyResolver(deps: SignerKeyDeps): SignerKeyResolver {
  // userId:deviceId -> the key and the roster version it was verified against.
  const verified = new Map<string, { key: Uint8Array; rosterVersion: number }>();

  const attempt = async (userId: string, deviceId: string): Promise<Uint8Array | null> => {
    const trust = await deps.trustOf(userId);
    if (!trust) return null;
    const cacheKey = `${userId}:${deviceId}`;
    const hit = verified.get(cacheKey);
    if (hit && hit.rosterVersion === trust.roster.rosterVersion) return hit.key;
    const listed = trust.roster.devices.some(d => d.deviceId === deviceId);
    if (!listed) return null;
    let c: PrekeyFetchCredential;
    try {
      c = await deps.fetchCredential(userId, deviceId);
    } catch (err) {
      // A device that lapsed signs for nobody: that IS the answer.
      // Any other failure is the network's, and is the caller's to retry.
      if (err instanceof RpcError && err.code === "PEER_DEVICE_EXPIRED") {
        logger.warn("profile.signer_credential_expired", { userId, deviceId });
        return null;
      }
      const named = err instanceof RpcError ? err.details?.reason : undefined;
      if (
        err instanceof RpcError &&
        err.code === "NOT_FOUND" &&
        typeof named === "string" &&
        NOT_PUBLISHED_REASONS.has(named)
      ) {
        logger.info("profile.signer_not_published", { userId, deviceId, detail: named });
        throw new ProfileSignerNotPublishedError(userId, deviceId, named);
      }
      throw err;
    }
    if (
      !c.ed25519_pub ||
      !c.x25519_pub ||
      !c.mlkem_pub ||
      !c.delivery_keys_hash ||
      !c.account_sig ||
      !c.cred_created_at ||
      !c.expires_at
    ) {
      logger.warn("profile.signer_credential_unreadable", { userId, deviceId });
      return null;
    }
    if (c.cred_suite !== undefined && !Number.isInteger(c.cred_suite)) {
      logger.warn("profile.signer_credential_unreadable", { userId, deviceId });
      return null;
    }
    const credential = {
      suite: c.cred_suite ?? 0,
      userId,
      deviceId,
      ed25519Pub: fromBase64(c.ed25519_pub),
      x25519Pub: fromBase64(c.x25519_pub),
      mlkemPub: fromBase64(c.mlkem_pub),
      deliveryKeysHash: fromBase64(c.delivery_keys_hash),
      accountSig: fromBase64(c.account_sig),
      createdAt: c.cred_created_at,
      expiresAt: c.expires_at,
    };
    const verdict = verifyDeviceCredential(
      credential,
      trust.accountPublicKey,
      trust.roster,
      deps.nowMs(),
    );
    if (!verdict.ok) {
      logger.warn("profile.signer_credential_refused", {
        userId,
        deviceId,
        reason: verdict.reason,
      });
      return null;
    }
    verified.set(cacheKey, {
      key: credential.ed25519Pub,
      rosterVersion: trust.roster.rosterVersion,
    });
    return credential.ed25519Pub;
  };

  const retired = makeRetiredSignerKey(deps);

  // Reader rule step 2: a roster not yet held — or one that does not list the
  // signer yet — is fetched ONCE, never skipped, then the question is asked
  // again. A signer not active at the head — no longer listed, or listed and
  // lapsed — is then judged at the roster version the blob names,
  // by the evidence served with it; a "no" there is
  // `profile-signer-unknown`.
  return async (userId, deviceId, at) => {
    const own = await deps.ownDeviceKey(userId, deviceId);
    if (own) return own;
    const first = await attempt(userId, deviceId);
    if (first) return first;
    await deps.refreshTrust(userId);
    const second = await attempt(userId, deviceId);
    if (second) return second;
    if (!at || at.evidence === undefined || at.evidence === null) return null;
    return retired(userId, deviceId, at);
  };
}
