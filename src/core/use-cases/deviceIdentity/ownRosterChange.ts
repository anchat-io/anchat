/**
 * Every change THIS device makes to its own account's roster, built one way: the next link on the verified head, co-signed by this device's
 * own `I_dev`, signed by `I_acct`, enqueued under a key derived from the link
 * itself.
 *
 * WHY ONE BUILDER
 *
 * Five writers change the roster — approve, revoke, remove-all, clear a
 * revoked entry, refresh the expiry — and every one of them must name the
 * previous link by hash, carry the same `R_pub`, follow it by exactly one
 * version and co-sign as a device the previous link lists. A rule that lived
 * in five places would be broken in one.
 *
 * CONFLICT IS A REBUILD, NOT A LOSS
 *
 * Two of our devices can each build version N+1 on the same head. The server
 * takes one; the other is refused as a conflict and must be rebuilt on the new
 * head — re-deciding against it — never retried as it was. So the outbox row
 * carries the INTENT beside the link (`intent`), and its idempotency key is the
 * link's own hash: a retry of the same link dedupes, a rebuilt link is a new
 * row the outbox will not throw away as a duplicate of the refused one.
 */

import type { Tx } from "@/infrastructure/db";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { DevicePrekeySecretRepository } from "@/data/repositories/DevicePrekeySecretRepository";
import type { OwnDeviceCredentialRepository } from "@/data/repositories/OwnDeviceCredentialRepository";
import type { GroupRekeyOwedRepository } from "@/data/repositories/GroupRekeyOwedRepository";
import type { AccountIdentityKeyPair } from "@/data/crypto/v2/accountIdentity";
import type {
  DeviceCredentialFields,
  ProfileAtRemoval,
  RosterEntry,
} from "@/data/crypto/v2/canonical";
import {
  entryDescribes,
  entryValidAt,
  rosterEntryFor,
  rosterLinkHash,
  signRoster,
  type SignedRoster,
} from "@/data/crypto/v2/roster";
import { primarySuccessor, type RosterChainHead } from "@/data/crypto/v2/rosterChain";
import { parseStrictTime } from "@/data/crypto/v2/strictTime";
import { serializeRosterBlob } from "@/data/crypto/v2/rosterWire";
import { decodeCredential } from "@/data/crypto/v2/credentialWire";
import { ed25519FromSeed } from "@/data/crypto/v2/deviceIdentity";
import { openDeviceIdentitySecret } from "@/data/crypto/v2/secretStore";
import { constantTimeEqual, fromBase64, toBase64, toHex } from "@/data/crypto/utils/encoding";

/**
 * The entry a new device is listed under, as an intent carries it:
 * every field base64 or the strict time, so a rebuild lists exactly what the
 * owner confirmed.
 */
interface IntentEntry {
  credHash: string;
  credExpiresAt: string;
  keysHash: string;
}

/** What a change asks for — kept beside the link so a conflict can be rebuilt. */
export type RosterIntent =
  | { kind: "genesis" }
  /** The entry the new device's credential makes — the credential it committed to in its request. */
  | ({ kind: "approve"; deviceId: string } & IntentEntry)
  | { kind: "revoke"; deviceId: string }
  | { kind: "revoke-all-others" }
  | { kind: "clear"; deviceId: string }
  /**
   * Keep this device and its account current: renew this device's
   * credential when due, refresh the roster's expiry, prune lapsed companions,
   * take the primary role from a lapsed primary, or revive a lapsed primary
   * that is the only device left. Built only in a present session.
   */
  | { kind: "maintain" }
  /** Hand the primary role to another device. Only the valid primary, after step-up. */
  | { kind: "transfer-primary"; deviceId: string }
  /**
   * Move the head past a recovery this device cancelled:
   * the recovery's link is signed by R and I_acct and extends version
   * `baseVersion`, and the cancel is the server's to keep — so while the head
   * stays at `baseVersion`, a hostile server could still serve that link as
   * the next one, and every verifier would accept it. One link from this
   * device (the roster as it stands, its expiry renewed) takes the version.
   * Nothing to build once the head is past `baseVersion`.
   */
  | { kind: "supersede-recovery"; baseVersion: number };

interface RosterChange {
  add?: readonly RosterEntry[];
  /** Devices to revoke, by id; revoked at the link's `issued_at`. */
  revoke?: readonly string[];
  /** Revoked entries to drop from the record ("clear from Removed"). */
  clear?: readonly string[];
  /** This device's own credential, renewed (the same keys, `created_at = issuedAt`). */
  renew?: DeviceCredentialFields;
  /** Hand the primary role to this device — a transfer, which changes nothing else. */
  primary?: string;
  /** When the link is signed: server time (`ServerTime.issuedAtIso`). */
  issuedAt: string;
  expiresAt: string;
  /**
   * The account's profile as THIS device verified it (`ProfileAtRemoval`): what every
   * removal of this link — asked for, or a lapsed companion pruned — commits to. Null when the
   * caller has established the link removes nobody (`removalsOf`): no profile is read for a link
   * that needs none. A link that removes with null is refused here, never built.
   */
  profileAtRemoval: ProfileAtRemoval | null;
}

/**
 * The devices a link built from `change` would revoke: those asked for and every companion
 * lapsed by its `issuedAt`. What decides whether a profile commitment is needed.
 */
export function removalsOf(
  head: RosterChainHead,
  change: Pick<RosterChange, "revoke" | "issuedAt">,
  cosigner: Pick<ThisDeviceCosigner, "deviceId">,
): Set<string> {
  const issued = parseStrictTime(change.issuedAt, "issued_at");
  const asked = new Set(change.revoke ?? []);
  const lapsed = head.roster.devices
    .filter(d => d.deviceId !== cosigner.deviceId && !asked.has(d.deviceId))
    .filter(d => !entryValidAt(d, issued))
    .map(d => d.deviceId);
  return new Set([...asked, ...lapsed]);
}

export function intentEntry(entry: RosterEntry): IntentEntry {
  return {
    credHash: toBase64(entry.credHash),
    credExpiresAt: entry.credExpiresAt,
    keysHash: toBase64(entry.keysHash),
  };
}

export function entryFromIntent(deviceId: string, e: IntentEntry): RosterEntry {
  return {
    deviceId,
    credHash: fromBase64(e.credHash),
    credExpiresAt: e.credExpiresAt,
    keysHash: fromBase64(e.keysHash),
  };
}

/**
 * This device's credential has lapsed and the link it would build is not a
 * revive: it has no authority left. A companion in this state
 * returns as a new device; a primary with another device still valid waits for
 * that device to take the role.
 */
export class CosignerLapsedError extends Error {
  constructor(readonly deviceId: string) {
    super(`this device (${deviceId}) has lapsed and may not sign a roster change`);
    this.name = "CosignerLapsedError";
  }
}

/** This device as a co-signer: its credential as the roster lists it, and its signing key. */
export interface ThisDeviceCosigner {
  deviceId: string;
  credential: DeviceCredentialFields;
  /** The account-signed credential as it travels on the wire (`encodeCredential`). */
  credentialBytes: Uint8Array;
  secretKey: Uint8Array;
}

/**
 * This device's co-signing identity: the credential it published (the one
 * the roster's `cred_hash` names) and the Ed25519 key sealed with its identity.
 */
export async function loadThisDeviceCosigner(
  deviceId: string,
  deps: {
    prekeySecrets: Pick<DevicePrekeySecretRepository, "findOne">;
    ownCredential: Pick<OwnDeviceCredentialRepository, "find">;
    wrapKey: Uint8Array;
  },
): Promise<ThisDeviceCosigner> {
  const [identityRow, credentialRow] = await Promise.all([
    deps.prekeySecrets.findOne(deviceId, "identity", deviceId),
    deps.ownCredential.find(deviceId, "fresh"),
  ]);
  if (!identityRow) throw new Error(`ownRosterChange: device ${deviceId} has no sealed identity`);
  if (!credentialRow) throw new Error(`ownRosterChange: device ${deviceId} holds no credential`);
  const credentialBytes = fromBase64(credentialRow.credential);
  const signed = decodeCredential(credentialBytes);
  const secret = openDeviceIdentitySecret(identityRow.sealed_secret, deps.wrapKey);
  const credential: DeviceCredentialFields = {
    suite: signed.suite,
    userId: signed.userId,
    deviceId: signed.deviceId,
    ed25519Pub: signed.ed25519Pub,
    x25519Pub: signed.x25519Pub,
    mlkemPub: signed.mlkemPub,
    deliveryKeysHash: signed.deliveryKeysHash,
    createdAt: signed.createdAt,
    expiresAt: signed.expiresAt,
  };
  const secretKey = ed25519FromSeed(secret.ed25519Seed).secretKey;
  // The sealed key and the recorded credential are written together
  // (`ensureDeviceKeys`); one that does not name the other is a corrupt store,
  // and a co-signature made with it would be refused by every verifier.
  if (!constantTimeEqual(secretKey.slice(32), credential.ed25519Pub)) {
    throw new Error(
      `ownRosterChange: device ${deviceId}'s key is not the one its credential names`,
    );
  }
  return { deviceId, credential, credentialBytes, secretKey };
}

/**
 * Where a device an approval names stands in the head the approval is decided
 * on — by its KEY, not its id alone. One decision for the first attempt
 * (`approveJoinRequest`) and for a rebuild (`runRosterIntent`):
 *
 *   absent            build the link that adds it.
 *   listed-same-key   another link already added exactly the key the owner
 *                     confirmed: nothing to build, and the owner's answer
 *                     settles any "was this you?" outstanding for it.
 *   listed-other-key  the account lists that id under a key the owner never
 *                     confirmed. Nothing is built and nothing is acknowledged —
 *                     approving it would vouch for a key no one checked.
 */
type ApprovalStanding = "absent" | "listed-same-key" | "listed-other-key";

/**
 * The account already lists the device an approval names under a key other
 * than the one the owner confirmed by code. Nothing is approved: vouching for
 * that id would vouch for a key no one checked. One error for the first
 * attempt and for a rebuild, so the fact reads the same in both.
 */
export class JoinDeviceListedUnderOtherKeyError extends Error {
  constructor(readonly deviceId: string) {
    super(`the account already lists ${deviceId} under a different key`);
    this.name = "JoinDeviceListedUnderOtherKeyError";
  }
}

export function approvalStanding(
  roster: SignedRoster,
  deviceId: string,
  credHash: Uint8Array,
): ApprovalStanding {
  const listed = roster.devices.find(d => d.deviceId === deviceId);
  if (!listed) return "absent";
  return constantTimeEqual(listed.credHash, credHash) ? "listed-same-key" : "listed-other-key";
}

/**
 * Build and sign link N+1 on the verified head. Refuses what every verifier
 * would refuse, so nothing is published that no one will accept:
 *   - this device is not active in the head (it cannot co-sign);
 *   - an id being added was ever revoked (never active again);
 *   - an id being added is already active (`duplicate-device`);
 *   - this device has lapsed and the link is not a revive;
 *   - a transfer that is not the valid primary's, or does anything else.
 *
 * And does, in every link, what the chain rule requires of every link: a companion that has lapsed by `issuedAt` is revoked, and the
 * primary role moves where the rule says it must — to this device when the
 * primary is gone, to the successor when this device, the primary, removes
 * itself. A caller asks for its change; nothing else has to remember these.
 */
export function buildNextLink(
  head: RosterChainHead,
  change: RosterChange,
  cosigner: ThisDeviceCosigner,
  accountIdentity: AccountIdentityKeyPair,
): SignedRoster {
  const current = head.roster;
  const issued = parseStrictTime(change.issuedAt, "issued_at");
  refuseUnbuildable(head, change, cosigner, issued);
  const { valid, isPrimary } = cosignerStanding(current, change, cosigner, issued);

  // Asked for, and pruned because it lapsed: both revoked at `issuedAt`.
  const asked = new Set(change.revoke ?? []);
  const revoking = removalsOf(head, change, cosigner);
  const profileAtRemoval = change.profileAtRemoval;
  if (revoking.size > 0 && profileAtRemoval === null) {
    throw new Error("buildNextLink: a link that removes devices needs the profile it commits to");
  }
  const cleared = new Set(change.clear ?? []);
  const renewedEntry = change.renew ? rosterEntryFor(change.renew) : null;
  const devices = [
    ...current.devices
      .filter(d => !revoking.has(d.deviceId))
      .map(d => (renewedEntry && d.deviceId === cosigner.deviceId ? renewedEntry : d)),
    ...(change.add ?? []),
  ];
  const revoked = [
    ...current.revoked.filter(r => !cleared.has(r.deviceId)),
    ...[...revoking].map(deviceId => ({
      deviceId,
      revokedAt: change.issuedAt,
      profileAtRemoval: profileAtRemoval as ProfileAtRemoval,
    })),
  ];
  const primaryDeviceId = primaryAfter(current, change, cosigner, devices, {
    valid,
    isPrimary,
    asked: asked.size,
    cleared: cleared.size,
  });

  return signRoster(
    {
      // The link is written under the suite of the chain it extends: one chain,
      // one suite, until a deliberate suite change (4.5) says otherwise.
      suite: current.suite,
      userId: current.userId,
      rosterVersion: current.rosterVersion + 1,
      prevRosterHash: head.hash,
      recoveryPub: current.recoveryPub,
      issuedAt: change.issuedAt,
      primaryDeviceId,
      authorization: {
        kind: "device",
        deviceId: cosigner.deviceId,
        credential: cosigner.credential,
      },
      renewedCredential: change.renew ?? null,
      devices,
      revoked,
      expiresAt: change.expiresAt,
    },
    accountIdentity,
    { secretKey: cosigner.secretKey },
  );
}

/** What every verifier would refuse, said by name before anything is signed. */
function refuseUnbuildable(
  head: RosterChainHead,
  change: RosterChange,
  cosigner: ThisDeviceCosigner,
  issued: number,
): void {
  const current = head.roster;
  // Every verifier refuses it for good (`issued-before-previous`). Callers
  // date links with `issuedAtNotBefore`, which cannot produce one.
  if (issued < parseStrictTime(current.issuedAt, "issued_at")) {
    throw new Error(
      `ownRosterChange: issued_at ${change.issuedAt} is before the head's ${current.issuedAt}`,
    );
  }
  const listed = current.devices.find(d => d.deviceId === cosigner.deviceId);
  if (!listed) {
    throw new Error("ownRosterChange: this device is not active in the roster it would extend");
  }
  // Co-signed under exactly the credential the head lists (the chain rule's
  // `cosigner-credential-mismatch`, refused for good): a renewal of ours the
  // head lists must be adopted — or carried — before anything is built.
  if (!entryDescribes(listed, cosigner.credential)) {
    throw new Error(
      "ownRosterChange: this device's credential is not the one the head lists — adopt the renewal first",
    );
  }
  for (const d of change.add ?? []) {
    if (head.revokedEver.has(d.deviceId)) {
      throw new Error(`ownRosterChange: ${d.deviceId} was revoked and can never be active again`);
    }
    if (current.devices.some(listed => listed.deviceId === d.deviceId)) {
      throw new Error(`ownRosterChange: ${d.deviceId} is already active in the head`);
    }
  }
  const r = change.renew;
  const c = cosigner.credential;
  if (
    r &&
    (r.deviceId !== c.deviceId ||
      r.userId !== c.userId ||
      !constantTimeEqual(r.ed25519Pub, c.ed25519Pub) ||
      !constantTimeEqual(r.x25519Pub, c.x25519Pub) ||
      !constantTimeEqual(r.mlkemPub, c.mlkemPub) ||
      r.createdAt !== change.issuedAt)
  ) {
    throw new Error("ownRosterChange: a renewal keeps this device's keys and starts at issuedAt");
  }
}

/**
 * This device's authority at `issued`: valid, or the primary reviving alone
 * (every other device lapsed, renewing itself, doing nothing else). Anything
 * else is a lapsed co-signer, which no verifier accepts.
 */
function cosignerStanding(
  current: SignedRoster,
  change: RosterChange,
  cosigner: ThisDeviceCosigner,
  issued: number,
): { valid: boolean; isPrimary: boolean } {
  const valid = parseStrictTime(cosigner.credential.expiresAt, "expires_at") > issued;
  const isPrimary = current.primaryDeviceId === cosigner.deviceId;
  const othersLapsed = current.devices.every(
    d => d.deviceId === cosigner.deviceId || !entryValidAt(d, issued),
  );
  const revive = !valid && isPrimary && othersLapsed && !!change.renew;
  if (!valid && !revive) throw new CosignerLapsedError(cosigner.deviceId);
  if (
    revive &&
    ((change.add ?? []).length > 0 || (change.clear ?? []).length > 0 || change.primary)
  ) {
    throw new Error("ownRosterChange: a revive renews this device and does nothing else");
  }
  return { valid, isPrimary };
}

/**
 * Who is primary after the change: the one a transfer names (only
 * from the valid primary, changing nothing else); the same one while listed;
 * when this device removes itself, the successor among those that stay, or
 * none; otherwise — the primary revoked by this link, or pruned as lapsed —
 * this device.
 */
function primaryAfter(
  current: SignedRoster,
  change: RosterChange,
  cosigner: ThisDeviceCosigner,
  devices: ReadonlyArray<RosterEntry>,
  how: { valid: boolean; isPrimary: boolean; asked: number; cleared: number },
): string {
  const listed = new Set(devices.map(d => d.deviceId));
  if (change.primary) {
    if (!how.isPrimary || !how.valid) {
      throw new Error("ownRosterChange: only the valid primary hands the role on");
    }
    if (
      change.primary === cosigner.deviceId ||
      !listed.has(change.primary) ||
      (change.add ?? []).length > 0 ||
      change.renew ||
      how.cleared > 0 ||
      how.asked > 0
    ) {
      throw new Error("ownRosterChange: a transfer names a listed device and changes nothing else");
    }
    return change.primary;
  }
  if (listed.has(current.primaryDeviceId)) return current.primaryDeviceId;
  if (!listed.has(cosigner.deviceId)) return primarySuccessor(devices) ?? "";
  return cosigner.deviceId;
}

/** The ids `link` revokes that `head` did not: what it was asked plus what it pruned. */
export function newlyRevokedIds(head: SignedRoster, link: SignedRoster): string[] {
  const before = new Set(head.revoked.map(r => r.deviceId));
  return link.revoked.filter(r => !before.has(r.deviceId)).map(r => r.deviceId);
}

/**
 * A link that prunes a lapsed device revokes it, and a revoked
 * device's group keys retire whatever the link was built for — an
 * approval, a transfer, a clear or maintenance. Owed in the link's own
 * transaction, not before the server serves it (migration 0063).
 */
export async function owePrunedRekeys(
  tx: Tx,
  rekeyOwed: Pick<GroupRekeyOwedRepository, "owe">,
  groupsToRekey: readonly string[],
  head: SignedRoster,
  link: SignedRoster,
  nowIso: string,
): Promise<void> {
  const pruned = newlyRevokedIds(head, link);
  if (pruned.length === 0 || groupsToRekey.length === 0) return;
  await rekeyOwed.owe(
    groupsToRekey,
    `lapsed device ${pruned.join(",")} pruned`,
    link.rosterVersion,
    nowIso,
    tx,
  );
}

/** The roster fields every roster-writing op carries. */
export function rosterPayload(link: SignedRoster): {
  roster_version: number;
  roster_blob: string;
  account_sig: string;
  cosig: string;
} {
  return {
    roster_version: link.rosterVersion,
    roster_blob: serializeRosterBlob(link),
    account_sig: toBase64(link.accountSig),
    cosig: toBase64(link.cosig),
  };
}

/** A key derived from the link: a retry dedupes, a rebuilt link does not. */
export function rosterLinkIdempotencyKey(userId: string, link: SignedRoster): string {
  return `${userId}:roster:${toHex(rosterLinkHash(link))}`;
}

/** Enqueue a roster-writing op carrying its intent, in the caller's transaction. */
export async function enqueueRosterOp(
  tx: Tx,
  outbox: Pick<OutboxRepository, "enqueue">,
  op: "roster.publish" | "device.revoke" | "device.approve",
  link: SignedRoster,
  intent: RosterIntent,
  extra: Record<string, unknown>,
): Promise<string> {
  // The row's id: what a device approval's archive hand-over waits on.
  const { outbox_id } = await outbox.enqueue(tx, {
    op,
    idempotency_key: rosterLinkIdempotencyKey(link.userId, link),
    payload: { ...rosterPayload(link), ...extra, intent },
  });
  return outbox_id;
}
