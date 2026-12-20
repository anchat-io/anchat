/**
 * The device a gateway session is bound to (Orama device-bound sessions).
 *
 * Every sign-in co-signs the gateway's message with a P-256 key that never
 * leaves this phone's hardware (modules/anchat-device-key: Secure Enclave,
 * StrongBox or TEE), so the session belongs to this install of this account:
 * it refreshes only with that key's proof, a refresh token copied off the
 * phone cannot be used, and device attestation binds to it.
 *
 * One key per account per namespace on this install, named by the account's
 * Solana address — the identity that signs in and the JWT's subject,
 * known at sign-in, at every refresh and at an account switch alike.
 *
 * ONE KEY, ONE ANCHAT DEVICE. The gateway's `did` is this key's
 * thumbprint, and the Keychain can outlive the app: an iOS install deleted and
 * installed again finds the key the removed install used, and an AnChat device
 * identity made there over it would sign in as the earlier device's `did`. So
 * beside each key this install keeps a RECORD in its own storage (which goes
 * with the app, as the database does): the `did` of a key it made itself, and
 * the AnChat device that took it. A key with no record was not made by this
 * install for any identity it holds; a record names at most one device, ever.
 * `sessionKeyGate.ts` holds every identity to it.
 *
 * A KEY IS RETIRED, NEVER JUST DROPPED. A key no new
 * identity may take was an earlier install's, and its `did` is a device of the
 * account at the gateway — active, for a device that was admitted. Deleting
 * the key alone left that device active with no key anywhere: a device that
 * looks like one of the account's and can never come back. So the install
 * first ends that device's session at the gateway WITH THAT KEY
 * (`endOwnGatewaySession`), and deletes the key only once the gateway has
 * ended it or said it was already gone. Between the two, a second record
 * beside the key says so (`DeviceKeyEnd`): "owed" while the gateway has not
 * ended it — no identity takes the key, and it signs only the session that
 * ends it — then "ended", when no sign-in or refresh is made with it again and
 * only its delete is left. The "ended" record outlives the key, so a late
 * refusal of that `did` is still known as this install's own retirement.
 */

import { toHex } from "@/data/crypto/utils/encoding";
import {
  deleteDeviceKey,
  ensureDeviceKey,
  findDeviceKey,
  listDeviceKeys,
  signWithDeviceKey,
  type DeviceKey,
} from "anchat-device-key";
import {
  deviceIdOf,
  type AppAttestAssertionProvider,
  type AuthClient,
  type DeviceSigner,
} from "@orama-network/orama";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { ENV } from "@/config/env";
import { logger } from "@/infrastructure/logger";
import { sha256 } from "@/data/crypto/core";

/** The Keychain / Keystore name of the account's key: a hash, so it carries no address. */
export function deviceKeyAlias(namespace: string, address: string): string {
  return toHex(
    sha256(new TextEncoder().encode(`anchat-device-key\n${namespace}\n${address}`)),
  ).slice(0, 40);
}

function signerOf(alias: string, key: DeviceKey): DeviceSigner {
  return {
    publicJwk: { kty: "EC", crv: "P-256", x: key.x, y: key.y },
    sign: message => signWithDeviceKey(alias, message),
  };
}

/** A refusal about the device key, with the code the app tells it apart by. */
export class DeviceSessionError extends Error {
  constructor(
    readonly code: "DEVICE_KEY_MISSING" | "DEVICE_PENDING" | "DEVICE_MESSAGE_MISMATCH",
    message: string,
  ) {
    super(message);
    this.name = "DeviceSessionError";
  }
}

/** Where this install records the key it made under an alias: the app's own storage. */
export const DEVICE_KEY_RECORD_PREFIX = "@anchat:device-key:v1:";

/**
 * What this install records of a device key it made: its `did`, and the AnChat
 * device that took it (`deviceId`), null until one does. Written when the key
 * is made and once more when a device claims it; never moved to another device.
 */
export interface DeviceKeyRecord {
  did: string;
  deviceId: string | null;
}

function parseRecord(raw: string): DeviceKeyRecord {
  const v = JSON.parse(raw) as { did?: unknown; deviceId?: unknown };
  if (
    typeof v.did !== "string" ||
    v.did === "" ||
    (v.deviceId !== null && (typeof v.deviceId !== "string" || v.deviceId === ""))
  ) {
    throw new Error("device key record is malformed");
  }
  return { did: v.did, deviceId: v.deviceId };
}

/**
 * The record of the account's key, or null when this install recorded none.
 * Strict: a read that fails, or a record that does not parse, throws — "could
 * not read it" is never "no record", which would read as "not made here".
 */
export async function readDeviceKeyRecord(address: string): Promise<DeviceKeyRecord | null> {
  const raw = await AsyncStorage.getItem(
    DEVICE_KEY_RECORD_PREFIX + deviceKeyAlias(ENV.NAMESPACE, address),
  );
  return raw === null ? null : parseRecord(raw);
}

/**
 * The AnChat device `deviceId` takes the account's key whose `did` is `did`.
 * Refused when the record is another key's or names another device: a record
 * is claimed once, and a key another device took is never handed on. With no
 * record at all it is written: whether an unrecorded key may be taken is the
 * session-key gate's to say (only by a device this install already holds).
 */
export async function claimDeviceKey(
  address: string,
  deviceId: string,
  did: string,
): Promise<void> {
  const alias = deviceKeyAlias(ENV.NAMESPACE, address);
  const record = await readDeviceKeyRecord(address);
  if (record && record.did !== did) {
    throw new Error("the device key record is another key's");
  }
  if (record?.deviceId && record.deviceId !== deviceId) {
    throw new Error("the device key was taken by another AnChat device");
  }
  if (record?.deviceId === deviceId) return;
  await AsyncStorage.setItem(DEVICE_KEY_RECORD_PREFIX + alias, JSON.stringify({ did, deviceId }));
}

/** Where this install records the retirement of the account's key: the app's own storage. */
export const DEVICE_KEY_END_PREFIX = "@anchat:device-key-end:v1:";

/**
 * The retirement of a key no identity may take, keyed by
 * the alias the key is held under. `owed`: the gateway has not ended the
 * session of `did` yet; the key is kept, for that end and nothing else.
 * `ended`: the gateway ended it, or said it was already gone; the key is
 * deleted, or its delete is owed. One per alias: the latest retirement.
 */
export interface DeviceKeyEnd {
  did: string;
  state: "owed" | "ended";
}

function parseEnd(raw: string): DeviceKeyEnd {
  const v = JSON.parse(raw) as { did?: unknown; state?: unknown };
  if (typeof v.did !== "string" || v.did === "" || (v.state !== "owed" && v.state !== "ended")) {
    throw new Error("device key retirement record is malformed");
  }
  return { did: v.did, state: v.state };
}

/** The retirement recorded for the account's key, or null. Strict, as the key's record is. */
export async function readDeviceKeyEnd(address: string): Promise<DeviceKeyEnd | null> {
  const raw = await AsyncStorage.getItem(
    DEVICE_KEY_END_PREFIX + deviceKeyAlias(ENV.NAMESPACE, address),
  );
  return raw === null ? null : parseEnd(raw);
}

async function writeDeviceKeyEnd(address: string, end: DeviceKeyEnd): Promise<void> {
  await AsyncStorage.setItem(
    DEVICE_KEY_END_PREFIX + deviceKeyAlias(ENV.NAMESPACE, address),
    JSON.stringify(end),
  );
}

/**
 * The key `did` is retired: its gateway session's end is owed. Written BEFORE
 * the end is asked for, so a kill at any point after leaves the key marked and
 * the end owed — never a key that a new identity could take, or that is
 * deleted with its device still active at the gateway.
 */
export function oweDeviceKeyEnd(address: string, did: string): Promise<void> {
  return writeDeviceKeyEnd(address, { did, state: "owed" });
}

/** The gateway ended the session of `did` (or said it was gone): only the key's delete is left. */
export function recordDeviceKeyEnded(address: string, did: string): Promise<void> {
  return writeDeviceKeyEnd(address, { did, state: "ended" });
}

/**
 * A retirement whose key went without its end (a key store that lost it): the
 * end can never be made now, so the record of it owing one goes.
 */
export async function dropDeviceKeyEnd(address: string): Promise<void> {
  await AsyncStorage.removeItem(DEVICE_KEY_END_PREFIX + deviceKeyAlias(ENV.NAMESPACE, address));
}

// ONE KEY OPERATION PER ALIAS AT A TIME. A retired key's delete and a sign-in
// that makes the next key race otherwise: the delete, having read the old key,
// could land on the new one the sign-in made a moment later.
const lanes = new Map<string, Promise<unknown>>();

/**
 * The aliases whose key this process signs, or is about to sign, with: a sign-in
 * that is under way (a sign-up's account is in no registry until it ends) is never
 * an "unknown account" to the launch sweep, which ran 30 s behind a sign-up on a
 * phone with another account kept and slow secure-element reads, and deleted the
 * new account's key between its sign-in and the re-mint after it.
 */
const liveAliases = new Set<string>();

/** A new process, for a spec modelling keys an earlier run left: nothing is held live. */
export function __forgetLiveDeviceKeysForTests(): void {
  liveAliases.clear();
}

function inLane<T>(alias: string, work: () => Promise<T>): Promise<T> {
  const run = (lanes.get(alias) ?? Promise.resolve()).then(work, work);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  lanes.set(alias, tail);
  void tail.then(() => {
    if (lanes.get(alias) === tail) lanes.delete(alias);
  });
  return run;
}

/** Delete the retired key `did` held under `alias`, with its record. Nothing when another key is held there. */
async function deleteRetiredKey(alias: string, address: string, did: string): Promise<boolean> {
  const held = await findDeviceKey(alias);
  if (!held || (await deviceIdOf({ kty: "EC", crv: "P-256", x: held.x, y: held.y })) !== did) {
    return false;
  }
  // The record first, as forgetDeviceKey does: a delete the Keychain refuses
  // leaves a key no new identity takes. The retirement stays: "ended".
  await AsyncStorage.removeItem(DEVICE_KEY_RECORD_PREFIX + alias);
  await deleteDeviceKey(alias);
  await SecureStore.deleteItemAsync(appAttestKeyIdName(address), APP_ATTEST_KEY_ID_OPTS);
  return true;
}

/**
 * Delete a key whose gateway session has ENDED (`recordDeviceKeyEnded` first).
 * Throws when the Keychain refuses: the retirement stays "ended", so no sign-in
 * or refresh uses the key, and the delete is asked again. Its "ended" record is
 * kept as the account's latest retirement.
 */
export async function retireDeviceKey(address: string, did: string): Promise<void> {
  const alias = deviceKeyAlias(ENV.NAMESPACE, address);
  await inLane(alias, async () => {
    const end = await readDeviceKeyEnd(address);
    if (end?.did !== did || end.state !== "ended") {
      throw new Error("a device key is deleted as retired only once its session ended");
    }
    await deleteRetiredKey(alias, address, did);
  });
}

/** Whether `key` is the account's retired key whose gateway session has ended. */
async function isEndedKey(address: string, key: DeviceKey): Promise<boolean> {
  const end = await readDeviceKeyEnd(address);
  return (
    end?.state === "ended" &&
    end.did === (await deviceIdOf({ kty: "EC", crv: "P-256", x: key.x, y: key.y }))
  );
}

/** The `did` of the account's key this install holds, or null when it holds none. */
export async function heldDeviceKeyDid(address: string): Promise<string | null> {
  const key = await findDeviceKey(deviceKeyAlias(ENV.NAMESPACE, address));
  return key ? deviceIdOf({ kty: "EC", crv: "P-256", x: key.x, y: key.y }) : null;
}

// One creation per key at a time: two calls racing the first sign-in would
// otherwise make two keys under one name, and the session would be bound to
// whichever the Keychain or Keystore keeps.
const ensuring = new Map<string, Promise<DeviceKey>>();

/**
 * The key under `alias`, or a new one in hardware, recorded as made here and
 * taken by no device before anything signs with it. A key that is
 * found is left as it is, recorded or not: whether it may serve an identity is
 * the session-key gate's to say, with the identity in hand — never decided
 * here, at a sign-in that does not know whether this install holds one.
 *
 * Except a key whose gateway session has ENDED (a retirement, `DeviceKeyEnd`):
 * a sign-in on it would be refused as a revoked device's, so its delete — owed
 * when the Keychain refused it, or when the app stopped between the end and the
 * delete — is finished here, and the sign-in gets a new key. A delete refused
 * again throws: a sign-in is never made with an ended key.
 */
async function findOrMakeKey(alias: string, address: string): Promise<DeviceKey> {
  const found = await findDeviceKey(alias);
  if (found && !(await isEndedKey(address, found))) {
    // Which key a sign-in runs on is the question a reinstall test asks: a key
    // the Keychain kept (and whether this install recorded making it) or a new
    // one. Without this line "kept, nothing to retire" and "none kept" read
    // the same.
    logger.info("device_key.sign_in_key", {
      key: "found",
      recorded: (await readDeviceKeyRecord(address)) !== null,
    });
    return found;
  }
  if (found) {
    const did = await deviceIdOf({ kty: "EC", crv: "P-256", x: found.x, y: found.y });
    await deleteRetiredKey(alias, address, did);
    logger.info("device_key.retired_at_sign_in", {});
  }
  const made = await ensureDeviceKey(alias);
  const did = await deviceIdOf({ kty: "EC", crv: "P-256", x: made.x, y: made.y });
  await AsyncStorage.setItem(
    DEVICE_KEY_RECORD_PREFIX + alias,
    JSON.stringify({ did, deviceId: null } satisfies DeviceKeyRecord),
  );
  logger.info("device_key.sign_in_key", { key: "made" });
  return made;
}

/** The account's device key as the SDK signs with it, created in hardware on first use: for a sign-in. */
export async function deviceSignerFor(address: string): Promise<DeviceSigner> {
  const alias = deviceKeyAlias(ENV.NAMESPACE, address);
  liveAliases.add(alias);
  let pending = ensuring.get(alias);
  if (!pending) {
    pending = inLane(alias, () => findOrMakeKey(alias, address)).finally(() =>
      ensuring.delete(alias),
    );
    ensuring.set(alias, pending);
  }
  return signerOf(alias, await pending);
}

/**
 * The account's device key if this install holds one, never a new one: for a
 * refresh. A new key would be another device, whose proof the session refuses;
 * with none, the refresh says DEVICE_PROOF_REQUIRED and a sign-in binds anew.
 * A key whose gateway session ended (a retirement) is none: its proof can only
 * be refused, and the sign-in that follows finishes its delete.
 */
export async function existingDeviceSignerFor(address: string): Promise<DeviceSigner | null> {
  const alias = deviceKeyAlias(ENV.NAMESPACE, address);
  liveAliases.add(alias);
  const key = await findDeviceKey(alias);
  return key && !(await isEndedKey(address, key)) ? signerOf(alias, key) : null;
}

/**
 * Refresh the session of `address` (tier 1). A device-bound session refreshes
 * with the device key's proof, which the SDK makes with the signer set here —
 * this account's existing key. With none on this install no signer is set, and
 * a device-bound session's refresh says DEVICE_PROOF_REQUIRED: the caller then
 * signs in again, binding a new key. On iOS the proof carries the App Attest
 * assertion `appAttestAssertion` makes for it, set here for
 * this account alone, as the signer is.
 */
export async function refreshWithDeviceKey(
  auth: Pick<AuthClient, "setDeviceSigner" | "setAppAttestAssertion" | "refresh">,
  address: string,
  appAttestAssertion: AppAttestAssertionProvider | undefined,
): Promise<string> {
  auth.setDeviceSigner((await existingDeviceSignerFor(address)) ?? undefined);
  auth.setAppAttestAssertion(appAttestAssertion);
  return auth.refresh();
}

/** How the gateway ended a retired key's session — each its own fact. */
type GatewaySessionEndHow =
  /**
   * Revoked by its own key, admitted or still pending (a pending session may
   * revoke its own device since Orama 0.4.0). Tombstoned; the key
   * can never sign in again.
   */
  | "revoked"
  /** The gateway answered that the device was already revoked: nothing left to end. */
  | "already-revoked"
  /** The gateway answered that the account has no such device: nothing to end. */
  | "unknown-device";

export type GatewaySessionEnd =
  | { ended: true; how: GatewaySessionEndHow }
  /** Not ended: the gateway did not answer (`code` null, or the SDK's NETWORK_ERROR/TIMEOUT), or refused. Owed. */
  | { ended: false; code: string | null; httpStatus: number | null; message: string };

function notEnded(err: unknown): GatewaySessionEnd {
  const { code, httpStatus } = (err ?? {}) as { code?: unknown; httpStatus?: unknown };
  return {
    ended: false,
    code: typeof code === "string" ? code : null,
    httpStatus: typeof httpStatus === "number" ? httpStatus : null,
    message: err instanceof Error ? err.message : String(err),
  };
}

/**
 * End, at the gateway, the session of the account's key `did` — a key this
 * install retires because no new identity may take it (sessionKeyGate.ts) —
 * signed by that same key, before the key is deleted. Never another device's:
 * the key it signs with is the one it ends.
 *
 * The device revokes itself (Orama's device revoke, its own proof over its own
 * id), admitted or still held pending — a pending session may revoke its own
 * device since Orama 0.4.0; before it, this logged a pending
 * session out instead and left the device pending with no key. Its
 * row is tombstoned, its tokens and sockets stop, its key can never sign in
 * again — so the account lists it as revoked, not as a device that is active
 * and gone. "Already revoked" and "no such device" are the gateway saying
 * there is nothing to end. Anything else — no answer, a refusal — is not an end, and
 * the caller keeps the key and owes it.
 */
export async function endOwnGatewaySession(
  auth: Pick<AuthClient, "setDeviceSigner" | "revokeDevice">,
  address: string,
  did: string,
): Promise<GatewaySessionEnd> {
  const signer = await existingDeviceSignerFor(address);
  if (!signer || (await deviceIdOfSigner(signer)) !== did) {
    throw new Error("ending a retired key's gateway session needs that key");
  }
  auth.setDeviceSigner(signer);
  try {
    await auth.revokeDevice(did);
    return { ended: true, how: "revoked" };
  } catch (err) {
    const { code } = (err ?? {}) as { code?: unknown };
    if (code === "DEVICE_REVOKED") return { ended: true, how: "already-revoked" };
    if (code === "DEVICE_NOT_FOUND") return { ended: true, how: "unknown-device" };
    return notEnded(err);
  }
}

/** The gateway's id for the device: the RFC 7638 thumbprint of its key. */
export function deviceIdOfSigner(signer: DeviceSigner): Promise<string> {
  return deviceIdOf(signer.publicJwk);
}

/**
 * The label the gateway lists the device under (`GET /v1/auth/devices`). The
 * platform only: a phone's own name is personal and the gateway never needs it.
 */
export function deviceLabel(): string {
  return Platform.OS === "ios" ? "AnChat iOS" : "AnChat Android";
}

/** Where this install keeps the id of the account's App Attest key (iOS). */
export function appAttestKeyIdName(address: string): string {
  return `anchat-appattest-${deviceKeyAlias(ENV.NAMESPACE, address)}`;
}

export const APP_ATTEST_KEY_ID_OPTS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

/**
 * Removes the account's device key from this phone — its sessions can never
 * refresh again — and the id of the App Attest key it attested with (iOS).
 *
 * The record goes FIRST: a key whose delete the Keychain refuses is
 * then a key this install has no record of, which no new AnChat device may
 * take — never a key still recorded as free for one. Its retirement record
 * goes with it, before the key: the account is leaving the phone, and a key
 * left behind by a refused delete is unrecorded, so any identity made here
 * later retires it again (its end included). An end that was still owed is
 * dropped with the account, and said so.
 */
export async function forgetDeviceKey(address: string): Promise<void> {
  const alias = deviceKeyAlias(ENV.NAMESPACE, address);
  await AsyncStorage.removeItem(DEVICE_KEY_RECORD_PREFIX + alias);
  const end = await readDeviceKeyEnd(address);
  if (end) {
    await AsyncStorage.removeItem(DEVICE_KEY_END_PREFIX + alias);
    if (end.state === "owed") logger.warn("device_key.end_dropped_with_account", {});
  }
  await deleteDeviceKey(alias);
  await SecureStore.deleteItemAsync(appAttestKeyIdName(address), APP_ATTEST_KEY_ID_OPTS);
}

/**
 * At launch: remove the device key of every account no longer on this device —
 * what a Forget, Vanish or destruct could not delete (a refused Keychain delete,
 * an app killed half-way) — and its record, the record first. The
 * keys and records are listed BEFORE the accounts are read, so a key made after
 * the read began (a sign-in right now) is never a candidate. A retirement's
 * record goes with them. Removes NOTHING
 * when the device cannot tell which accounts it holds: `readKnownAddresses`
 * throwing, or answering null. Never a key a sign-in of this process signs with
 * (`liveAliases`): a sign-up's account is in no registry until it ends.
 */
export async function sweepDeviceKeysOfUnknownAccounts(
  readKnownAddresses: () => Promise<Set<string> | null>,
): Promise<void> {
  const held = await listDeviceKeys();
  const stored = await AsyncStorage.getAllKeys();
  const aliasesUnder = (prefix: string) =>
    stored.filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length));
  const recorded = aliasesUnder(DEVICE_KEY_RECORD_PREFIX);
  const retired = aliasesUnder(DEVICE_KEY_END_PREFIX);
  if (held.length === 0 && recorded.length === 0 && retired.length === 0) return;
  const known = await readKnownAddresses();
  if (!known) return;
  const kept = new Set([...known].map(address => deviceKeyAlias(ENV.NAMESPACE, address)));
  for (const alias of new Set([...recorded, ...retired, ...held])) {
    if (kept.has(alias)) continue;
    // In the key's lane, and never a key this process signs with: a sign-in under
    // way holds it, whether or not its account is registered yet.
    // MUTATION: the live check dropped — a sign-up's key is deleted mid sign-up.
    await inLane(alias, async () => {
      if (liveAliases.has(alias)) return;
      if (recorded.includes(alias)) await AsyncStorage.removeItem(DEVICE_KEY_RECORD_PREFIX + alias);
      if (retired.includes(alias)) await AsyncStorage.removeItem(DEVICE_KEY_END_PREFIX + alias);
      if (held.includes(alias)) await deleteDeviceKey(alias);
    });
  }
}
