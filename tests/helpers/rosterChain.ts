/**
 * Building real, correctly signed roster chains for tests.
 *
 * Everything here signs with real keys through the production `signRoster`,
 * so a test that passes on these chains passes on the bytes a device would
 * actually publish — never on a hand-assembled imitation of them.
 */
import nacl from "tweetnacl";

import {
  signWithAccountIdentity,
  type AccountIdentityKeyPair,
} from "@/data/crypto/v2/accountIdentity";
import type {
  DeviceCredentialFields,
  ProfileAtRemoval,
  RevokedEntry,
  RosterLinkFields,
} from "@/data/crypto/v2/canonical";
import {
  accountSignedBytes,
  cosignedBytes,
  GENESIS_PREV_HASH,
  rosterEntryFor,
  rosterLinkHash,
  signRoster,
  type SignedRoster,
} from "@/data/crypto/v2/roster";
import { primarySuccessor, walkChain, type RosterChainHead } from "@/data/crypto/v2/rosterChain";
import { ServerClock } from "@/infrastructure/time/ServerClock";
import { CREDENTIAL_TTL_MS } from "@/data/crypto/v2/rosterPolicy";
import { formatStrictTime, parseStrictTime } from "@/data/crypto/v2/strictTime";
import { encodeCredential } from "@/data/crypto/v2/credentialWire";
import { serializeRosterBlob } from "@/data/crypto/v2/rosterWire";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { signDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import type { ThisDeviceCosigner } from "@/core/use-cases/deviceIdentity/ownRosterChange";
import { sealDeviceIdentitySecret } from "@/data/crypto/v2/secretStore";
import type { DevicePrekeySecretRow } from "@/data/repositories/DevicePrekeySecretRepository";
import type { OwnDeviceCredentialRow } from "@/data/repositories/OwnDeviceCredentialRepository";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { deliveryKeyFromSecrets, type DeliveryKeyPair } from "@/data/crypto/v2/deliveryKey";

export interface TestDevice {
  deviceId: string;
  credential: DeviceCredentialFields;
  /** tweetnacl 64-byte Ed25519 secret key. */
  secretKey: Uint8Array;
  /** The 32-byte Ed25519 seed `secretKey` was made from — what a device seals. */
  ed25519Seed: Uint8Array;
  /**
   * The delivery key: what the credential's `deliveryKeysHash` commits
   * to, its public halves served beside it. A real pair from fixed secrets, so
   * a device's store can hold it; a renewal moves to the next generation
   * (`renewed`).
   */
  delivery: DeliveryKeyPair;
  /** The seed byte and generation `delivery` was made from (`testDeliveryKeys`). */
  deliverySeed?: { seedByte: number; generation: number };
}

/**
 * The delivery key a test device holds at `generation` (0 at its first
 * credential, one more per renewal): secrets filled with `seed + 3 + 16g` and
 * `seed + 4 + 16g`. The Go twin is `fakeDeliveryKeys` (rostertestsupport.go):
 * the vectors hold both to the same bytes.
 */
export function testDeliveryKeys(seedByte: number, generation: number): DeliveryKeyPair {
  return deliveryKeyFromSecrets(
    CURRENT_SUITE.id,
    new Uint8Array(32).fill((seedByte + 3 + 16 * generation) & 0xff),
    new Uint8Array(64).fill((seedByte + 4 + 16 * generation) & 0xff),
  );
}

export interface TestAccount {
  userId: string;
  identity: AccountIdentityKeyPair;
  recovery: nacl.SignKeyPair;
}

export function testAccount(userId: string, seedByte: number): TestAccount {
  const kp = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(seedByte));
  return {
    userId,
    identity: { publicKey: kp.publicKey, secretKey: kp.secretKey },
    recovery: nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(seedByte ^ 0xaa)),
  };
}

/** When every test device's credential was minted, by default. */
export const DEVICE_CREATED = "2026-09-25T10:00:00.000Z";
/** When the links a helper signs were signed, by default. */
export const ISSUED = "2026-09-25T12:00:00.000Z";
/**
 * The server's database clock in tests: a day after `ISSUED`, long before any
 * test credential lapses — and fixed, so no test starts failing the day its
 * fixtures' dates pass. What a fake `roster.chain` answers as `server_now_ms`.
 */
export const SERVER_NOW = "2026-09-26T00:00:00.000Z";
export const SERVER_NOW_MS = Date.parse(SERVER_NOW);
/** The default roster `expires_at`: inside `ISSUED + ROSTER_TTL`. */
export const EXPIRES = "2026-10-25T00:00:00.000Z";

/**
 * The `notAfterMs` a walk is given when the test is not about dating: a
 * walker whose server time is past every fixture's `issued_at`, so no link is
 * `not-yet`. A test about a link dated ahead passes its own time.
 */
export const WALK_NOT_AFTER = Date.parse("2100-01-01T00:00:00.000Z");

/**
 * The production `ServerClock`, measured once: the device and the server agree
 * that it is `iso`, and the device clock stands still there. What a use case
 * that signs and judges in server time is handed in a test.
 */
export function serverClockAt(iso: string): ServerClock {
  const at = Date.parse(iso);
  const clock = new ServerClock(() => at);
  clock.observe(at, at, at);
  return clock;
}

/** `iso` moved by `ms`, in the one spelling. */
export function isoPlus(iso: string, ms: number): string {
  return formatStrictTime(parseStrictTime(iso) + ms);
}

export function testDevice(
  account: TestAccount,
  deviceId: string,
  seedByte: number,
  createdAt: string = DEVICE_CREATED,
  lifetimeMs: number = CREDENTIAL_TTL_MS,
): TestDevice {
  const ed25519Seed = new Uint8Array(32).fill(seedByte);
  const ed = nacl.sign.keyPair.fromSeed(ed25519Seed);
  const delivery = testDeliveryKeys(seedByte, 0);
  return {
    deviceId,
    secretKey: ed.secretKey,
    ed25519Seed,
    delivery,
    deliverySeed: { seedByte, generation: 0 },
    credential: {
      suite: CURRENT_SUITE.id,
      userId: account.userId,
      deviceId,
      ed25519Pub: ed.publicKey,
      x25519Pub: new Uint8Array(32).fill(seedByte + 1),
      mlkemPub: new Uint8Array(1184).fill(seedByte + 2),
      deliveryKeysHash: delivery.hash,
      createdAt,
      expiresAt: isoPlus(createdAt, lifetimeMs),
    },
  };
}

/**
 * The same device, its credential renewed at `issuedAt`: the same
 * three keys, `created_at = issued_at`, a new window — and the next
 * generation's delivery key (rule 4 as amended).
 */
export function renewed(
  device: TestDevice,
  issuedAt: string,
  lifetimeMs: number = CREDENTIAL_TTL_MS,
): TestDevice {
  if (!device.deliverySeed) {
    throw new Error(`renewed: ${device.deviceId} was not made by testDevice`);
  }
  const deliverySeed = {
    seedByte: device.deliverySeed.seedByte,
    generation: device.deliverySeed.generation + 1,
  };
  const delivery = testDeliveryKeys(deliverySeed.seedByte, deliverySeed.generation);
  return {
    ...device,
    delivery,
    deliverySeed,
    credential: {
      ...device.credential,
      deliveryKeysHash: delivery.hash,
      createdAt: issuedAt,
      expiresAt: isoPlus(issuedAt, lifetimeMs),
    },
  };
}

/**
 * `recoveryPub` defaults to the account's R; pass `NO_RECOVERY_KEY` for an
 * account created without recovery words.
 */
export function genesis(
  account: TestAccount,
  first: TestDevice,
  recoveryPub: Uint8Array = account.recovery.publicKey,
  issuedAt: string = ISSUED,
  expiresAt: string = EXPIRES,
): SignedRoster {
  return signRoster(
    {
      suite: CURRENT_SUITE.id,
      userId: account.userId,
      rosterVersion: 1,
      prevRosterHash: GENESIS_PREV_HASH,
      recoveryPub,
      issuedAt,
      primaryDeviceId: first.deviceId,
      authorization: { kind: "genesis", deviceId: first.deviceId, credential: first.credential },
      renewedCredential: null,
      devices: [rosterEntryFor(first.credential)],
      revoked: [],
      expiresAt,
    },
    account.identity,
    { secretKey: first.secretKey },
  );
}

export interface NextLink {
  add?: TestDevice[];
  remove?: string[];
  /**
   * What each removal of this link commits to: "none" for a device's link and
   * "unverified" for a recovery's unless a spec says (the Go twin's `NextLink.Profile`).
   */
  profile?: ProfileAtRemoval;
  /** Ids to drop from the revoked set ("clear revoked entry"). */
  clear?: string[];
  /**
   * Ids to drop from the active set WITHOUT a revoked entry. The chain rule
   * refuses such a link (`dropped-without-revocation`) and no writer in this
   * app produces one. For the rule's own tests, and for paths that must cope
   * with such a link already stored.
   */
  drop?: string[];
  /**
   * Devices already listed in `prev`, relisted under THIS credential (same id,
   * another key). The chain rule refuses it (`credential-replaced`): a device
   * keeps its keys, and even its own renewal only moves the window.
   */
  rekey?: TestDevice[];
  /**
   * `by`'s own credential, renewed by this link — `renewed(by, …)`.
   * The link carries it as `renewed_credential` and lists `by` under it.
   */
  renew?: TestDevice;
  /** Who co-signs: a device active in `prev`, or "recovery". */
  by: TestDevice | "recovery";
  /** When the link is signed. Defaults to `prev`'s `issued_at`. */
  issuedAt?: string;
  expiresAt?: string;
  /**
   * The primary this link names. Defaults to what the chain rule requires:
   * the same one, or — when it is no longer listed — the co-signer (its
   * successor when the co-signer removed itself), or a recovery's new device.
   */
  primary?: string;
  /**
   * FORGERY: co-sign with this 64-byte secret key instead of `by`'s own, while
   * the link still names `by`. The account signature stays genuine — what a
   * seed holder (or a server holding the seed) can produce without the device.
   */
  cosignWith?: Uint8Array;
}

export function next(account: TestAccount, prev: SignedRoster, link: NextLink): SignedRoster {
  const fields = nextFields(prev, link);
  const by = link.by;
  const signed = signRoster(fields, account.identity, {
    secretKey: by === "recovery" ? account.recovery.secretKey : by.secretKey,
  });
  return link.cosignWith ? forgeCosignature(account, signed, link.cosignWith) : signed;
}

/** The unsigned fields `next` signs — for a test that must bend one before signing. */
export function nextFields(prev: SignedRoster, link: NextLink): RosterLinkFields {
  const issuedAt = link.issuedAt ?? prev.issuedAt;
  const removed = new Set(link.remove ?? []);
  const cleared = new Set(link.clear ?? []);
  const dropped = new Set(link.drop ?? []);
  const by = link.by;
  const replaced = new Map(
    [...(link.rekey ?? []), ...(link.renew ? [link.renew] : [])].map(d => [
      d.deviceId,
      rosterEntryFor(d.credential),
    ]),
  );
  const devices = [
    ...prev.devices
      .filter(d => !removed.has(d.deviceId) && !dropped.has(d.deviceId))
      .map(d => replaced.get(d.deviceId) ?? d),
    ...(link.add ?? []).map(d => rosterEntryFor(d.credential)),
  ];
  const revoked: RevokedEntry[] = [
    ...prev.revoked.filter(r => !cleared.has(r.deviceId)),
    ...[...removed].map(deviceId => ({
      deviceId,
      revokedAt: issuedAt,
      profileAtRemoval:
        link.profile ?? (link.by === "recovery" ? { state: "unverified" } : { state: "none" }),
    })),
  ];
  const listed = new Set(devices.map(d => d.deviceId));
  const primaryDeviceId =
    link.primary ??
    (by === "recovery"
      ? (link.add?.[0]?.deviceId ?? prev.primaryDeviceId)
      : listed.has(prev.primaryDeviceId)
        ? prev.primaryDeviceId
        : !listed.has(by.deviceId)
          ? (primarySuccessor(devices) ?? "")
          : by.deviceId);
  return {
    suite: prev.suite,
    userId: prev.userId,
    rosterVersion: prev.rosterVersion + 1,
    prevRosterHash: rosterLinkHash(prev),
    // The chain's own R — whatever its genesis committed to.
    recoveryPub: prev.recoveryPub,
    issuedAt,
    primaryDeviceId,
    authorization:
      by === "recovery"
        ? { kind: "recovery" }
        : { kind: "device", deviceId: by.deviceId, credential: by.credential },
    renewedCredential: link.renew ? link.renew.credential : null,
    devices,
    revoked,
    expiresAt:
      link.expiresAt ?? (link.issuedAt ? isoPlus(issuedAt, 30 * 24 * 60 * 60 * 1000) : EXPIRES),
  };
}

/**
 * Sign link fields with no checks at all — co-signature by `cosignerKey`,
 * account signature over it. For the chain rule's own tests and vectors: a
 * link `signRoster` refuses to build (a primary it does not list, a renewal by
 * the recovery key) is exactly what a seed holder can still assemble.
 */
export function signUnchecked(
  account: TestAccount,
  fields: RosterLinkFields,
  cosignerKey: Uint8Array,
): SignedRoster {
  const cosig = nacl.sign.detached(cosignedBytes(fields), cosignerKey);
  const accountSig = signWithAccountIdentity(accountSignedBytes(fields, cosig), account.identity);
  return { ...fields, cosig, accountSig };
}

/**
 * The same link, co-signed by `secretKey` instead of the key it names, and
 * account-signed afresh over that co-signature — so the account signature is
 * valid and only the co-signature is wrong. `signRoster` refuses to produce
 * this, which is why it is assembled here.
 */
export function forgeCosignature(
  account: TestAccount,
  link: SignedRoster,
  secretKey: Uint8Array,
): SignedRoster {
  const cosig = nacl.sign.detached(cosignedBytes(link), secretKey);
  const accountSig = signWithAccountIdentity(accountSignedBytes(link, cosig), account.identity);
  return { ...link, cosig, accountSig };
}

/**
 * The head a verifier holds after walking `links` from nothing — through the
 * production `walkChain`, so a helper-built head is one a device could hold.
 * Throws if the walk does not accept every link.
 */
export function headOf(account: TestAccount, links: ReadonlyArray<SignedRoster>): RosterChainHead {
  const walk = walkChain(
    null,
    links,
    account.userId,
    account.identity.publicKey,
    null,
    WALK_NOT_AFTER,
  );
  if (walk.kind !== "accepted") {
    throw new Error(
      `headOf: walk did not accept the chain: ${JSON.stringify(walk.kind === "stopped" ? walk.at : walk.kind)}`,
    );
  }
  return walk.head;
}

/**
 * A device as the co-signer its own roster changes use (`ownRosterChange`),
 * with the account-signed credential encoded exactly as it travels.
 */
export function cosignerOf(account: TestAccount, device: TestDevice): ThisDeviceCosigner {
  return {
    deviceId: device.deviceId,
    credential: device.credential,
    credentialBytes: encodeCredential(signDeviceCredential(device.credential, account.identity)),
    secretKey: device.secretKey,
  };
}

/** A link as the local tables and the server store it: blob beside its two signatures. */
export function wireOf(link: SignedRoster): {
  roster_blob: string;
  account_sig: string;
  cosig: string;
} {
  return {
    roster_blob: serializeRosterBlob(link),
    account_sig: toBase64(link.accountSig),
    cosig: toBase64(link.cosig),
  };
}

/**
 * What `ensureDeviceKeys` leaves behind for `device`: its sealed identity and
 * its recorded, account-signed credential — so `loadThisDeviceCosigner` can
 * load it through the production path.
 */
export function storedKeysOf(
  account: TestAccount,
  device: TestDevice,
  wrapKey: Uint8Array,
): { identity: DevicePrekeySecretRow; credential: OwnDeviceCredentialRow } {
  return {
    identity: {
      device_id: device.deviceId,
      kind: "identity",
      key_id: device.deviceId,
      pool: null,
      sealed_secret: sealDeviceIdentitySecret(
        {
          ed25519Seed: device.ed25519Seed,
          x25519Priv: new Uint8Array(32).fill(0x0c),
          mlkemSeed: new Uint8Array(64).fill(0x0d),
        },
        wrapKey,
      ),
      created_at: device.credential.createdAt,
      retired_at: null,
      session_suites: null,
    },
    credential: {
      device_id: device.deviceId,
      user_id: account.userId,
      credential: toBase64(
        encodeCredential(signDeviceCredential(device.credential, account.identity)),
      ),
      recorded_at: device.credential.createdAt,
    },
  };
}

/**
 * A real chain for `account` whose head lists exactly `deviceIds`: genesis by
 * the first, every other one approved by it. Returns the head link. For specs
 * that need "an account with these devices" and nothing about how it got there.
 */
export function listing(account: TestAccount, deviceIds: readonly string[]): SignedRoster {
  if (deviceIds.length === 0) throw new Error("listing: a chain starts with one device");
  const [first, ...rest] = deviceIds.map((id, i) => testDevice(account, id, 0x40 + i));
  let link = genesis(account, first);
  for (const d of rest) link = next(account, link, { add: [d], by: first });
  return link;
}
