/**
 * An AnChat device identity and the gateway device key its session
 * runs on are born together, and no key serves two devices.
 *
 * Over the REAL key module stub (real P-256 keys, so a `did` here is the
 * thumbprint the gateway computes), the real AsyncStorage stub that holds the
 * keys' records, the real `ensureDeviceKeys` and the real binder. Only the
 * sign-in and the gateway are scripted: the sign-in signs in the way tier 2
 * does, through `deviceSignerFor`, and the session then runs on that key's
 * `did`; the end of a retired key's session revokes its device there. The
 * real end (`endOwnGatewaySession`) is held against the SDK's auth client
 * at the bottom.
 *
 * A reinstall that keeps the Keychain is the app's own storage cleared while
 * the hardware keys stay — exactly what iOS does to an app deleted and
 * installed again.
 */
import { memoryDeliveryKeyStore } from "../helpers/deliveryKeyStore";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { deviceIdOf } from "@orama-network/orama";
import * as deviceKeyStub from "anchat-device-key";

import {
  DEVICE_KEY_END_PREFIX,
  DEVICE_KEY_RECORD_PREFIX,
  deviceKeyAlias,
  deviceSignerFor,
  endOwnGatewaySession,
  existingDeviceSignerFor,
  forgetDeviceKey,
  heldDeviceKeyDid,
  oweDeviceKeyEnd,
  readDeviceKeyEnd,
  readDeviceKeyRecord,
  recordDeviceKeyEnded,
  retireDeviceKey,
  sweepDeviceKeysOfUnknownAccounts,
  __forgetLiveDeviceKeysForTests,
  type GatewaySessionEnd,
} from "@/infrastructure/auth/deviceSessionKey";
import {
  createSessionKeyGate,
  judgeSessionKey,
  type SessionKeyFacts,
} from "@/infrastructure/auth/sessionKeyGate";
import {
  ensureDeviceKeys,
  SessionKeyNotReadyError,
} from "@/core/use-cases/deviceIdentity/ensureDeviceKeys";
import { DeviceSessionBinder } from "@/infrastructure/auth/DeviceSessionBinder";
import type { DevicePrekeySecretRow } from "@/data/repositories/DevicePrekeySecretRepository";
import type { OwnDeviceCredentialRow } from "@/data/repositories/OwnDeviceCredentialRepository";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { keptBySignOut } from "@/features/settings/services/logoutKeptStorage";
import { ENV } from "@/config/env";
import { testAccount } from "../helpers/rosterChain";

beforeAll(() => runRngHealthCheck());

const keys = (deviceKeyStub as unknown as { __keys: Map<string, Uint8Array> }).__keys;
const failDeletes = (deviceKeyStub as unknown as { __failDeletes: (m: string | null) => void })
  .__failDeletes;
const keptByTheKeychain = (alias: string) =>
  (
    deviceKeyStub as unknown as { ensureDeviceKey: (a: string) => Promise<unknown> }
  ).ensureDeviceKey(alias);

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x71);
const ADDR = "AliceSoLAddress1111111111111111111111111111";
const ALIAS = deviceKeyAlias(ENV.NAMESPACE, ADDR);
const NOW = "2026-10-31T12:00:00.000Z";

/**
 * The scripted gateway: which `did` the access token names, and the account's
 * devices there. A sign-in enrols its key's device (active: the gateway's
 * state is not what this spec is about); an end revokes one — asked, as the
 * real one is, with the key it ends still held (`endOwnGatewaySession`).
 */
function phone() {
  let session: string | null = null;
  let signIns = 0;
  let signInFails: string | null = null;
  let endFails: string | null = null;
  // A sign-in that resolves and leaves the session where it was.
  let signInsStall = false;
  const devices = new Map<string, "active" | "revoked">();
  const ends: Array<{ did: string; keyHeld: boolean }> = [];
  const signIn = async () => {
    signIns += 1;
    if (signInFails) throw new Error(signInFails);
    if (signInsStall) return;
    // Tier 2: the sign-in message is asked for the key this install holds, or
    // a new one it makes; the session is bound to it.
    const signer = await deviceSignerFor(ADDR);
    session = await deviceIdOf(signer.publicJwk);
    if (!devices.has(session)) devices.set(session, "active");
  };
  const endSession = async (did: string): Promise<GatewaySessionEnd> => {
    ends.push({ did, keyHeld: (await heldDeviceKeyDid(ADDR)) === did });
    if (endFails) {
      return { ended: false, code: "NETWORK_ERROR", httpStatus: 0, message: endFails };
    }
    if (devices.get(did) === "revoked") return { ended: true, how: "already-revoked" };
    devices.set(did, "revoked");
    return { ended: true, how: "revoked" };
  };
  const gate = createSessionKeyGate({
    address: () => ADDR,
    sessionDid: async () => session,
    signInAgain: signIn,
    endSession,
  });
  return {
    gate,
    signIn,
    devices,
    ends,
    failEnds: (why: string | null) => (endFails = why),
    stallSignIns: (on: boolean) => (signInsStall = on),
    get session() {
      return session;
    },
    set session(did: string | null) {
      session = did;
    },
    get signIns() {
      return signIns;
    },
    failSignIns: (why: string | null) => (signInFails = why),
  };
}

/** This install's database: the identity rows `ensureDeviceKeys` writes, in memory. */
function database() {
  const identities: DevicePrekeySecretRow[] = [];
  let credential: OwnDeviceCredentialRow | null = null;
  const clock: string[] = [];
  return {
    identities,
    clock,
    keysDeps: (gate: ReturnType<typeof phone>["gate"]) =>
      ({
        db: { runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn({} as never) },
        prekeySecrets: {
          findOne: async () => identities[0] ?? null,
          insertMany: async (rows: readonly DevicePrekeySecretRow[]) => {
            identities.push(...rows);
          },
        },
        ownCredential: {
          find: async () => credential,
          record: async (row: OwnDeviceCredentialRow) => {
            credential = row;
          },
        },
        accountIdentity: alice.identity,
        wrapKey: new Uint8Array(32).fill(0x5a),
        sessionKey: gate,
        deliveryKeys: memoryDeliveryKeyStore(),
      }) as unknown as Parameters<typeof ensureDeviceKeys>[1],
    input: (deviceId: string) => ({
      userId: alice.userId,
      deviceId,
      createdAt: () => {
        clock.push("asked");
        return NOW;
      },
      credentialLifetimeMs: 90 * 24 * 60 * 60 * 1000,
      recordedAt: NOW,
    }),
  };
}

/** Make an identity the way the bootstrap does: its key first, then the keys, then the claim. */
async function makeIdentity(p: ReturnType<typeof phone>, deviceId: string) {
  const db = database();
  await ensureDeviceKeys(db.input(deviceId), db.keysDeps(p.gate));
  const claimed = await p.gate.claim(deviceId);
  return { db, claimed };
}

beforeEach(async () => {
  keys.clear();
  failDeletes(null);
  await AsyncStorage.clear();
});

describe("the rule (every crash window)", () => {
  const facts = (over: Partial<SessionKeyFacts>): SessionKeyFacts => ({
    record: { did: "D1", deviceId: null },
    end: null,
    keyDid: "D1",
    sessionDid: "D1",
    deviceId: null,
    ...over,
  });

  it("a new identity takes only a key this install made, no device took, with the session on it", () => {
    expect(judgeSessionKey(facts({}))).toEqual({ kind: "free", did: "D1" });
    // MUTATION: an unrecorded key taken — the Keychain's key of the removed
    // install becomes the new device's `did` (the bug).
    expect(judgeSessionKey(facts({ record: null }))).toEqual({
      kind: "renew",
      reason: "unrecorded",
    });
    expect(judgeSessionKey(facts({ record: { did: "D0", deviceId: null } }))).toEqual({
      kind: "renew",
      reason: "unrecorded",
    });
    // MUTATION: a taken record handed on — two devices on one `did`.
    expect(judgeSessionKey(facts({ record: { did: "D1", deviceId: "ios-old" } }))).toEqual({
      kind: "renew",
      reason: "taken",
    });
  });

  it("the session must run on the key held: never drawn, never bound, on another `did`", () => {
    // Killed after the old key went and before a new one: no key.
    expect(judgeSessionKey(facts({ keyDid: null }))).toEqual({ kind: "sign-in", reason: "no-key" });
    // The new key recorded, the sign-in on it not landed: the token still names the old one.
    // MUTATION: the session's `did` not compared — the identity is drawn and
    // binds on the OLD did, the one the removed device bound.
    expect(judgeSessionKey(facts({ sessionDid: "D0" }))).toEqual({
      kind: "sign-in",
      reason: "session-on-another-key",
    });
    expect(judgeSessionKey(facts({ sessionDid: null }))).toEqual({
      kind: "sign-in",
      reason: "no-session",
    });
    // The same for a device this install holds.
    expect(judgeSessionKey(facts({ deviceId: "ios-x", sessionDid: "D0" }))).toMatchObject({
      kind: "sign-in",
    });
  });

  it("a retired key is taken by no identity, and its steps run in order", () => {
    const owed = { end: { did: "D1", state: "owed" as const } };
    const ended = { end: { did: "D1", state: "ended" as const } };
    // Owed, the session on it: the end is what is asked for — even over a
    // record that reads free, and even under an identity this install holds.
    // MUTATION: the record judged before the retirement — the kept key is
    // taken as free by the next identity.
    expect(judgeSessionKey(facts(owed))).toEqual({ kind: "retire", step: "end", did: "D1" });
    expect(judgeSessionKey(facts({ ...owed, deviceId: "ios-x" }))).toEqual({
      kind: "retire",
      step: "end",
      did: "D1",
    });
    expect(
      judgeSessionKey(
        facts({ ...owed, deviceId: "ios-x", record: { did: "D1", deviceId: "ios-x" } }),
      ),
    ).toMatchObject({ kind: "retire" });
    // Owed, no session on it: a session on the key first, to end it with.
    expect(judgeSessionKey(facts({ ...owed, sessionDid: null }))).toEqual({
      kind: "sign-in",
      reason: "no-session",
    });
    // Ended: its delete, whatever the session.
    expect(judgeSessionKey(facts({ ...ended, sessionDid: null }))).toEqual({
      kind: "retire",
      step: "delete",
      did: "D1",
    });
    // Owed for a key that is no longer held: the end can never be made.
    expect(judgeSessionKey(facts({ ...owed, keyDid: null }))).toEqual({
      kind: "retire",
      step: "lost",
      did: "D1",
    });
    expect(judgeSessionKey(facts({ ...owed, keyDid: "D2", sessionDid: "D2" }))).toMatchObject({
      kind: "retire",
      step: "lost",
    });
    // An ended retirement of an EARLIER key changes nothing for the key held now.
    // MUTATION: any retirement record refuses — the new key is never taken.
    expect(
      judgeSessionKey(
        facts({ end: { did: "D0", state: "ended" }, record: { did: "D1", deviceId: null } }),
      ),
    ).toEqual({ kind: "free", did: "D1" });
  });

  it("a device this install holds keeps its key: held, taken once, or adopted — never renewed", () => {
    const x = { deviceId: "ios-x" };
    expect(judgeSessionKey(facts({ ...x, record: { did: "D1", deviceId: "ios-x" } }))).toEqual({
      kind: "held",
      did: "D1",
    });
    // Killed after its keys committed, before the claim.
    expect(judgeSessionKey(facts(x))).toEqual({ kind: "free", did: "D1" });
    // A key made before records existed, or a record a logout's sweep took.
    // MUTATION: renewed — another gateway device, held pending, that nothing admits.
    expect(judgeSessionKey(facts({ ...x, record: null }))).toEqual({ kind: "adopt", did: "D1" });
    // Recorded for another device: refused, never bound.
    expect(judgeSessionKey(facts({ ...x, record: { did: "D1", deviceId: "ios-y" } }))).toEqual({
      kind: "refuse",
      takenBy: "ios-y",
    });
  });
});

describe("a new identity, a new gateway key", () => {
  it("reinstall with the Keychain kept: the new device signs in on a NEW did and the kept key is gone", async () => {
    // Install 1: signs in, makes its device, binds.
    const p = phone();
    await p.signIn();
    const firstDid = p.session!;
    const first = await makeIdentity(p, "ios-first");
    expect(first.claimed).toEqual({ ok: true, did: firstDid });

    // Deleted and installed again: the app's own storage and database are
    // gone, the Keychain's key is not. The sign-in finds it and signs in on it.
    await AsyncStorage.clear();
    const reinstalled = phone();
    await reinstalled.signIn();
    expect(reinstalled.session).toBe(firstDid);

    // The new device's keys are drawn only over a fresh key.
    const db = database();
    expect(await ensureDeviceKeys(db.input("ios-second"), db.keysDeps(reinstalled.gate))).toBe(
      true,
    );
    // MUTATION: the gate skipped — the new device is drawn over the removed
    // device's `did`, and its binding replays onto this session.
    expect(reinstalled.session).not.toBe(firstDid);
    expect(await heldDeviceKeyDid(ADDR)).toBe(reinstalled.session);
    // The kept key is deleted, not just set aside: one key held.
    expect(keys.size).toBe(1);
    // And its device is ended at the gateway first, with that same key: it is
    // not left active there with no key anywhere.
    // MUTATION: the end skipped — the old did stays active at the gateway.
    expect(reinstalled.ends).toEqual([{ did: firstDid, keyHeld: true }]);
    expect(reinstalled.devices.get(firstDid)).toBe("revoked");
    expect(await readDeviceKeyEnd(ADDR)).toEqual({ did: firstDid, state: "ended" });
    const claimed = await reinstalled.gate.claim("ios-second");
    expect(claimed).toEqual({ ok: true, did: reinstalled.session });
    expect(await readDeviceKeyRecord(ADDR)).toEqual({
      did: reinstalled.session,
      deviceId: "ios-second",
    });
  });

  it("rejoin after removal: the erase takes the key; one left behind is renewed, and the old key goes", async () => {
    const p = phone();
    await p.signIn();
    const oldDid = p.session!;
    await makeIdentity(p, "ios-removed");

    // The removal's erase: the key's delete refused (a locked phone), the
    // record gone with the database.
    failDeletes("the Keychain refused");
    await expect(forgetDeviceKey(ADDR)).rejects.toThrow("the Keychain refused");
    failDeletes(null);
    // MUTATION: the key deleted before its record — a refused delete leaves a
    // key still recorded as free.
    expect(await readDeviceKeyRecord(ADDR)).toBeNull();
    expect(await heldDeviceKeyDid(ADDR)).toBe(oldDid);

    // The seed signs in again (the gateway's revoke not yet made), and the
    // device that joins is a new one.
    const again = phone();
    await again.signIn();
    expect(again.session).toBe(oldDid);
    const db = database();
    await ensureDeviceKeys(db.input("ios-rejoined"), db.keysDeps(again.gate));
    expect(again.session).not.toBe(oldDid);
    expect(keys.size).toBe(1);
    expect(await heldDeviceKeyDid(ADDR)).toBe(again.session);
  });

  it("a database lost under a key a device took: the next device renews it", async () => {
    const p = phone();
    await p.signIn();
    const oldDid = p.session!;
    await makeIdentity(p, "ios-x");
    // The database went, the record and the key stayed.
    const db = database();
    await ensureDeviceKeys(db.input("ios-y"), db.keysDeps(p.gate));
    expect(p.session).not.toBe(oldDid);
    expect(await readDeviceKeyRecord(ADDR)).toEqual({ did: p.session, deviceId: null });
  });

  it("a first sign-in's own key is the new device's: no second sign-in", async () => {
    const p = phone();
    await p.signIn();
    const did = p.session;
    const { claimed } = await makeIdentity(p, "ios-new");
    // MUTATION: every new identity renews — a first device ever signs in
    // again as a second gateway device, held pending, and its genesis is refused.
    expect(p.signIns).toBe(1);
    expect(claimed).toEqual({ ok: true, did });
  });
});

describe("an existing identity keeps its key", () => {
  it("across launches: the same did, no sign-in asked, the record unchanged", async () => {
    const p = phone();
    await p.signIn();
    const did = p.session;
    await makeIdentity(p, "ios-x");
    for (let launch = 0; launch < 3; launch++) {
      expect(await p.gate.claim("ios-x")).toEqual({ ok: true, did });
    }
    expect(p.signIns).toBe(1);
    expect(keys.size).toBe(1);
    expect(await heldDeviceKeyDid(ADDR)).toBe(did);
    expect(await readDeviceKeyRecord(ADDR)).toEqual({ did, deviceId: "ios-x" });
  });

  it("a key made before records existed is adopted, never renewed", async () => {
    await keptByTheKeychain(ALIAS); // made by a build without records
    const p = phone();
    await p.signIn();
    const did = p.session;
    expect(await p.gate.claim("ios-legacy")).toEqual({ ok: true, did });
    expect(p.signIns).toBe(1);
    expect(await readDeviceKeyRecord(ADDR)).toEqual({ did, deviceId: "ios-legacy" });
  });

  // A phone waiting for an approval or a recovery is signed out to
  // use another account and later signs back in. The request and the recovery
  // recorded the session's `did` (device-join-request, recovery-start), and the
  // server admits by it (join-status / recovery-status `IsCaller`,
  // recovery-complete's `approve_device(subject, did)`): the returning session
  // must run on the same key, and the gate must judge it held.
  it("across a sign-out that keeps the account: the returning session runs on the same key, held", async () => {
    const p = phone();
    await p.signIn();
    const did = p.session;
    await makeIdentity(p, "ios-waiting");

    // The plain logout: the session ends, and AsyncStorage is swept of all a
    // sign-out does not keep (`clearAllCaches`, through the same rule).
    p.session = null;
    const swept = (await AsyncStorage.getAllKeys()).filter(k => !keptBySignOut(k));
    await AsyncStorage.multiRemove(swept);
    // MUTATION: the key's record not kept by a sign-out — the returning
    // identity adopts the key instead (and a record swept with a key under
    // retirement would sign in as a revoked device).
    expect(await readDeviceKeyRecord(ADDR)).toEqual({ did, deviceId: "ios-waiting" });

    // Signing back in from the picker: tier 2 finds the key this install holds.
    await p.signIn();
    expect(p.session).toBe(did);
    expect(
      judgeSessionKey({
        record: await readDeviceKeyRecord(ADDR),
        end: await readDeviceKeyEnd(ADDR),
        keyDid: await heldDeviceKeyDid(ADDR),
        sessionDid: p.session,
        deviceId: "ios-waiting",
      }),
    ).toEqual({ kind: "held", did });
    expect(await p.gate.claim("ios-waiting")).toEqual({ ok: true, did });
    expect(keys.size).toBe(1);
  });

  it("a key another device took is refused, and nothing is bound", async () => {
    const p = phone();
    await p.signIn();
    await makeIdentity(p, "ios-x");
    const answer = await p.gate.claim("ios-y");
    expect(answer).toEqual({ ok: false, refusal: { kind: "refuse", takenBy: "ios-x" } });
    // MUTATION: the claim overwrites the record — two devices on one `did`.
    expect((await readDeviceKeyRecord(ADDR))?.deviceId).toBe("ios-x");
  });
});

describe("the crash between the two steps never leaves the new device on the old did", () => {
  it("killed after the old key went: no key, so nothing is drawn until a sign-in makes one", async () => {
    const p = phone();
    await keptByTheKeychain(ALIAS);
    await p.signIn();
    const oldDid = p.session;
    p.failSignIns("the app was killed");
    const db = database();
    const err = await ensureDeviceKeys(db.input("ios-new"), db.keysDeps(p.gate)).catch(e => e);
    expect(err).toBeInstanceOf(SessionKeyNotReadyError);
    // Drawn over nothing, and dated over nothing: the clock was not asked.
    expect(db.identities).toEqual([]);
    expect(db.clock).toEqual([]);
    expect(keys.size).toBe(0);
    // The session still names the old did: no identity was made on it.
    expect(p.session).toBe(oldDid);

    // The next launch: the session's refresh signs in on a new key.
    p.failSignIns(null);
    await p.signIn();
    await ensureDeviceKeys(db.input("ios-new"), db.keysDeps(p.gate));
    expect(db.identities).toHaveLength(1);
    expect(p.session).not.toBe(oldDid);
  });

  it("the new key recorded, the token still on the old did: refused, and the binder binds nothing", async () => {
    const p = phone();
    await p.signIn();
    const oldDid = p.session!;
    // A renewal whose sign-in has not landed: the new key is made and
    // recorded, the token still names the old one.
    await forgetDeviceKey(ADDR);
    await deviceSignerFor(ADDR);
    p.session = oldDid;
    p.failSignIns("no network");

    const db = database();
    await expect(ensureDeviceKeys(db.input("ios-new"), db.keysDeps(p.gate))).rejects.toThrow(
      /session key: sign-in:session-on-another-key/,
    );
    expect(db.identities).toEqual([]);

    // An identity committed before the session moved (killed before its claim):
    // the binder signs nothing over the old did.
    const sent: string[] = [];
    const binder = new DeviceSessionBinder({
      rpc: {
        invoke: (async (op: string) => {
          sent.push(op);
          return {};
        }) as never,
      },
      userId: () => alice.userId,
      device: async () => ({ deviceId: "ios-new" }),
      sessionDid: async () => p.session,
      sessionKey: p.gate,
      sign: async () => new Uint8Array(64),
      stored: { find: async () => null, save: async () => undefined, clear: async () => undefined },
      onBound: () => undefined,
    });
    // MUTATION: the binder does not ask the gate — it binds the new device
    // over the old did.
    expect(await binder.ensureBound("live")).toEqual({
      outcome: "deferred",
      reason: "session-key:sign-in:session-on-another-key",
    });
    expect(sent).toEqual([]);

    // The sign-in lands: the binding is over the new key.
    p.failSignIns(null);
    await p.signIn();
    expect(await binder.ensureBound("asked_again")).toMatchObject({
      outcome: "bound",
      did: await heldDeviceKeyDid(ADDR),
    });
    expect(p.session).not.toBe(oldDid);
  });

  it("a step that does not move the facts is said, not chased: one sign-in per call", async () => {
    const p = phone();
    await p.signIn();
    const oldDid = p.session!;
    await forgetDeviceKey(ADDR);
    await deviceSignerFor(ADDR);
    p.session = oldDid;
    p.stallSignIns(true);
    const before = p.signIns;
    // MUTATION: a refusal remedied again and again in one call — a loop of
    // sign-ins against a session that does not move.
    expect(await p.gate.forNewIdentity()).toEqual({
      ok: false,
      refusal: { kind: "sign-in", reason: "session-on-another-key" },
    });
    expect(p.signIns - before).toBe(1);
  });

  it("a key made but killed before its record is never taken for free", async () => {
    await keptByTheKeychain(ALIAS); // ensureKey returned, the record never written
    const p = phone();
    await p.signIn();
    const killedDid = p.session;
    expect(await p.gate.forNewIdentity()).toMatchObject({ ok: true });
    expect(p.session).not.toBe(killedDid);
  });

  it("killed after the keys committed, before the claim: the next pass claims the same key", async () => {
    const p = phone();
    await p.signIn();
    const did = p.session;
    const db = database();
    await ensureDeviceKeys(db.input("ios-x"), db.keysDeps(p.gate));
    // (killed here)
    expect(await readDeviceKeyRecord(ADDR)).toEqual({ did, deviceId: null });
    expect(await p.gate.claim("ios-x")).toEqual({ ok: true, did });
    expect(p.signIns).toBe(1);
  });
});

describe("the record lives and dies with the key", () => {
  it("is written when a key is made, never for one that is found", async () => {
    await deviceSignerFor(ADDR);
    const did = await heldDeviceKeyDid(ADDR);
    expect(await readDeviceKeyRecord(ADDR)).toEqual({ did, deviceId: null });
    await AsyncStorage.clear();
    await deviceSignerFor(ADDR);
    // MUTATION: a found key recorded as made here — the Keychain's key passes for fresh.
    expect(await readDeviceKeyRecord(ADDR)).toBeNull();
  });

  it("a record that cannot be read is thrown, never taken for 'not made here'", async () => {
    await AsyncStorage.setItem(DEVICE_KEY_RECORD_PREFIX + ALIAS, "{not json");
    await expect(readDeviceKeyRecord(ADDR)).rejects.toThrow();
    await AsyncStorage.setItem(DEVICE_KEY_RECORD_PREFIX + ALIAS, JSON.stringify({ did: "" }));
    await expect(readDeviceKeyRecord(ADDR)).rejects.toThrow(/malformed/);
  });

  it("the launch sweep removes the record of an account no longer here, with its key", async () => {
    const BOB = "BobSoLAddress22222222222222222222222222222222";
    await deviceSignerFor(ADDR);
    await deviceSignerFor(BOB);
    // The next launch: keys an earlier run made, no sign-in of this process holding one.
    __forgetLiveDeviceKeysForTests();
    await sweepDeviceKeysOfUnknownAccounts(async () => new Set([BOB]));
    expect(await readDeviceKeyRecord(ADDR)).toBeNull();
    expect(await heldDeviceKeyDid(ADDR)).toBeNull();
    expect(await readDeviceKeyRecord(BOB)).not.toBeNull();
  });
});

describe("the old gateway device is ended before its key goes", () => {
  /** Install 1 made its device; the app was deleted and installed again, the Keychain kept. */
  async function reinstalledWithTheKeychainKept() {
    const first = phone();
    await first.signIn();
    const oldDid = first.session!;
    await makeIdentity(first, "ios-first");
    await AsyncStorage.clear();
    const p = phone();
    await p.signIn();
    expect(p.session).toBe(oldDid);
    return { p, oldDid };
  }

  it("offline: the end is owed, the old key kept and marked, nothing drawn — and it ends once online", async () => {
    const { p, oldDid } = await reinstalledWithTheKeychainKept();
    p.failEnds("no network");
    const db = database();
    const err = await ensureDeviceKeys(db.input("ios-second"), db.keysDeps(p.gate)).catch(e => e);
    expect(err).toBeInstanceOf(SessionKeyNotReadyError);
    expect((err as SessionKeyNotReadyError).refusal).toEqual({
      kind: "retire",
      step: "end",
      did: oldDid,
    });
    // MUTATION: the key deleted though its end did not land — the old device
    // stays active at the gateway with no key anywhere.
    expect(await heldDeviceKeyDid(ADDR)).toBe(oldDid);
    expect(await readDeviceKeyEnd(ADDR)).toEqual({ did: oldDid, state: "owed" });
    expect(p.devices.get(oldDid)).toBe("active");
    // Nothing drawn, no new key made, no sign-in on one.
    expect(db.identities).toEqual([]);
    expect(keys.size).toBe(1);
    expect(p.signIns).toBe(1);

    // Asked again, still offline: still owed, still the one key.
    await expect(ensureDeviceKeys(db.input("ios-second"), db.keysDeps(p.gate))).rejects.toThrow(
      /session key: retire:end/,
    );
    expect(keys.size).toBe(1);

    // The network is back: the end lands, the key goes, the session moves to a new one.
    p.failEnds(null);
    expect(await ensureDeviceKeys(db.input("ios-second"), db.keysDeps(p.gate))).toBe(true);
    expect(p.devices.get(oldDid)).toBe("revoked");
    expect(p.session).not.toBe(oldDid);
    expect(await heldDeviceKeyDid(ADDR)).toBe(p.session);
    expect(keys.size).toBe(1);
    expect(p.ends.every(e => e.did === oldDid && e.keyHeld)).toBe(true);
  });

  it("the kept key serves no identity while its end is owed: a claim is refused and nothing is ended", async () => {
    const { p, oldDid } = await reinstalledWithTheKeychainKept();
    p.failEnds("no network");
    await expect(p.gate.forNewIdentity()).resolves.toMatchObject({ ok: false });
    p.failEnds(null);
    const ended = p.ends.length;
    // An identity asking for the key (no step writes this; the rule holds anyway).
    // MUTATION: the remedy run for an identity — its own session ended at the gateway.
    expect(await p.gate.claim("ios-intruder")).toEqual({
      ok: false,
      refusal: { kind: "retire", step: "end", did: oldDid },
    });
    expect(p.ends).toHaveLength(ended);
    expect(await readDeviceKeyRecord(ADDR)).toBeNull();
  });

  it("killed with the end owed, before the gateway answered: the next pass asks again", async () => {
    const { p, oldDid } = await reinstalledWithTheKeychainKept();
    await oweDeviceKeyEnd(ADDR, oldDid); // (killed here)
    expect(await p.gate.forNewIdentity()).toMatchObject({ ok: true });
    expect(p.devices.get(oldDid)).toBe("revoked");
    expect(p.session).not.toBe(oldDid);
  });

  it("killed after the end landed, before it was recorded: the gateway's 'already revoked' ends it", async () => {
    const { p, oldDid } = await reinstalledWithTheKeychainKept();
    await oweDeviceKeyEnd(ADDR, oldDid);
    p.devices.set(oldDid, "revoked"); // the revoke landed; its answer never arrived
    expect(await p.gate.forNewIdentity()).toMatchObject({ ok: true });
    expect(await heldDeviceKeyDid(ADDR)).not.toBe(oldDid);
    expect(await readDeviceKeyEnd(ADDR)).toEqual({ did: oldDid, state: "ended" });
  });

  it("killed after the end, before the delete: no refresh or sign-in uses the ended key, and the sign-in deletes it", async () => {
    const { p, oldDid } = await reinstalledWithTheKeychainKept();
    await oweDeviceKeyEnd(ADDR, oldDid);
    p.devices.set(oldDid, "revoked");
    await recordDeviceKeyEnded(ADDR, oldDid); // (killed here)
    // A refresh gets no proof from it: it can only be refused as a revoked device's.
    // MUTATION: the ended key still offered to a refresh.
    expect(await existingDeviceSignerFor(ADDR)).toBeNull();
    // The sign-in finishes the delete and signs on a new key.
    // MUTATION: the ended key found and signed with — refused as revoked, and
    // read as this install's own revoke.
    await p.signIn();
    expect(p.session).not.toBe(oldDid);
    expect(keys.size).toBe(1);
    expect(await readDeviceKeyRecord(ADDR)).toEqual({ did: p.session, deviceId: null });
    expect(await p.gate.forNewIdentity()).toEqual({ ok: true, did: p.session });
  });

  it("a delete the Keychain refuses: the key stays ended, no sign-in is made with it, and the next pass deletes it", async () => {
    const { p, oldDid } = await reinstalledWithTheKeychainKept();
    failDeletes("the Keychain refused");
    expect(await p.gate.forNewIdentity()).toEqual({
      ok: false,
      refusal: { kind: "retire", step: "delete", did: oldDid },
    });
    expect(p.devices.get(oldDid)).toBe("revoked");
    expect(await readDeviceKeyEnd(ADDR)).toEqual({ did: oldDid, state: "ended" });
    // MUTATION: the sign-in not asked whether its key ended — it signs in as
    // the revoked device, and the refusal reads as this install's own revoke.
    await expect(p.signIn()).rejects.toThrow("the Keychain refused");
    expect(p.session).toBe(oldDid);
    failDeletes(null);
    expect(await p.gate.forNewIdentity()).toMatchObject({ ok: true });
    expect(p.session).not.toBe(oldDid);
  });

  it("a key lost while its end was owed: said, the record of it dropped, and the pass goes on", async () => {
    const { p, oldDid } = await reinstalledWithTheKeychainKept();
    await oweDeviceKeyEnd(ADDR, oldDid);
    keys.clear(); // the key store lost it
    // MUTATION: the lost end not dropped — the account is held up for good by
    // an end no key can make.
    expect(await p.gate.forNewIdentity()).toMatchObject({ ok: true });
    expect(await readDeviceKeyEnd(ADDR)).toBeNull();
    expect(p.ends).toEqual([]);
  });

  it("the retired key's delete never lands on the key a sign-in made after it", async () => {
    const { oldDid } = await reinstalledWithTheKeychainKept();
    // A retirement asks for its delete only once its end is recorded.
    await expect(retireDeviceKey(ADDR, oldDid)).rejects.toThrow(/only once its session ended/);
    await recordDeviceKeyEnded(ADDR, oldDid);
    // The socket the revoke cut asks for a refresh, which signs in first.
    const signer = await deviceSignerFor(ADDR);
    const newDid = await deviceIdOf(signer.publicJwk);
    expect(newDid).not.toBe(oldDid);
    // MUTATION: the delete not held to the retired `did` — the new key goes.
    await retireDeviceKey(ADDR, oldDid);
    expect(await heldDeviceKeyDid(ADDR)).toBe(newDid);
    expect(await readDeviceKeyRecord(ADDR)).toEqual({ did: newDid, deviceId: null });
  });

  it("forgetting the account takes its retirement record; the launch sweep too", async () => {
    const { oldDid } = await reinstalledWithTheKeychainKept();
    await oweDeviceKeyEnd(ADDR, oldDid);
    await forgetDeviceKey(ADDR);
    expect(await readDeviceKeyEnd(ADDR)).toBeNull();
    expect(await heldDeviceKeyDid(ADDR)).toBeNull();

    await deviceSignerFor(ADDR);
    await recordDeviceKeyEnded(ADDR, "did-of-an-earlier-key");
    // The next launch: no sign-in of this process holds the key.
    __forgetLiveDeviceKeysForTests();
    // MUTATION: the sweep leaves retirement records of accounts no longer here.
    await sweepDeviceKeysOfUnknownAccounts(async () => new Set());
    expect(await readDeviceKeyEnd(ADDR)).toBeNull();
    expect(await AsyncStorage.getItem(DEVICE_KEY_END_PREFIX + ALIAS)).toBeNull();
  });
});

describe("ending a retired key's session at the gateway (endOwnGatewaySession)", () => {
  const sdkError = (code: string, httpStatus: number) =>
    Object.assign(new Error(code), { code, httpStatus });

  /** The SDK's auth client, as far as the end touches it. */
  function auth(revoke: () => Promise<void>, logout: () => Promise<void> = async () => undefined) {
    const calls: string[] = [];
    let signer: unknown;
    const client = {
      setDeviceSigner: (s: unknown) => {
        signer = s;
      },
      revokeDevice: async (did: string) => {
        calls.push(`revoke:${did}`);
        return revoke();
      },
      logout: async (opts?: unknown) => {
        calls.push(`logout:${JSON.stringify(opts)}`);
        return logout();
      },
    };
    return { client, calls, signer: () => signer };
  }

  async function heldDid() {
    const signer = await deviceSignerFor(ADDR);
    return deviceIdOf(signer.publicJwk);
  }

  it("an admitted device revokes itself, signed by the key it ends", async () => {
    const did = await heldDid();
    const a = auth(async () => undefined);
    expect(await endOwnGatewaySession(a.client as never, ADDR, did)).toEqual({
      ended: true,
      how: "revoked",
    });
    expect(a.calls).toEqual([`revoke:${did}`]);
    const used = a.signer() as { publicJwk: Record<string, string> };
    expect(await deviceIdOf(used.publicJwk)).toBe(did);
  });

  it("the gateway saying the device is gone is an end, each by its name", async () => {
    const did = await heldDid();
    expect(
      await endOwnGatewaySession(
        auth(async () => Promise.reject(sdkError("DEVICE_REVOKED", 403))).client as never,
        ADDR,
        did,
      ),
    ).toEqual({ ended: true, how: "already-revoked" });
    expect(
      await endOwnGatewaySession(
        auth(async () => Promise.reject(sdkError("DEVICE_NOT_FOUND", 404))).client as never,
        ADDR,
        did,
      ),
    ).toEqual({ ended: true, how: "unknown-device" });
  });

  it("a device held pending revokes itself like an admitted one, and is never logged out instead", async () => {
    // Orama 0.4.0: a pending session revokes its own device. The
    // logout that stood in for it left the device pending at the
    // gateway with no key anywhere. MUTATION: the logout put back — a pending
    // refusal read as an end, the key deleted with its device still there.
    const did = await heldDid();
    for (const code of ["DEVICE_PENDING_APPROVAL", "DEVICE_PENDING"]) {
      const a = auth(async () => Promise.reject(sdkError(code, 403)));
      expect(await endOwnGatewaySession(a.client as never, ADDR, did)).toEqual({
        ended: false,
        code,
        httpStatus: 403,
        message: code,
      });
      expect(a.calls).toEqual([`revoke:${did}`]);
    }
  });

  it("no answer, or any other refusal, is not an end", async () => {
    const did = await heldDid();
    for (const [code, status] of [
      ["NETWORK_ERROR", 0],
      ["TIMEOUT", 0],
      ["DEVICE_PROOF_CLOCK_SKEW", 401],
      ["HTTP_503", 503],
    ] as const) {
      // MUTATION: every refusal read as "gone" — the key deleted with its device active.
      expect(
        await endOwnGatewaySession(
          auth(async () => Promise.reject(sdkError(code, status))).client as never,
          ADDR,
          did,
        ),
      ).toEqual({ ended: false, code, httpStatus: status, message: code });
    }
  });

  it("never ends a session with any key but the one it ends", async () => {
    await heldDid();
    const a = auth(async () => undefined);
    await expect(
      endOwnGatewaySession(a.client as never, ADDR, "did-of-another-key"),
    ).rejects.toThrow(/needs that key/);
    expect(a.calls).toEqual([]);
  });
});
