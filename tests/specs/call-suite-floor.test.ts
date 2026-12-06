/**
 * A call is judged against the pair's suite floor (suite 2
 * follow-up S2).
 *
 * A call's sessions live in memory for one call (`CallSessionStore`), so they cannot hold a
 * floor. Without one, a gateway serving a suite-1-only call prekey — or a peer's suite-1 call
 * handshake — would run a pair that confirmed suite 2 back on suite 1 for the length of a
 * call. So both sides read the floor the pair's MESSAGE sessions reached
 * (`SuiteFloorRepository.floorOf`), read-only:
 *  - the caller selects at or above it, and refuses the device `suite-below-floor` by name;
 *  - the callee refuses a call handshake below it, by name, spending no one-time prekey and
 *    keeping nothing;
 *  - a call never raises a floor (the port it is handed has `floorOf` and nothing else).
 *
 * A MIXED REGISTRY, as `session-replacement-suite.test.ts`: what each side's build accepts is
 * switched per step (`ACCEPTED_SESSION_SUITE_BITS` read through a getter), and what each
 * device advertises is the set signed into its prekey.
 */
jest.mock("@/data/crypto/v2/cipherSuite", () => {
  const actual = jest.requireActual("@/data/crypto/v2/cipherSuite");
  const accepted = { bits: 0b11 };
  return {
    ...actual,
    __esModule: true,
    __accepted: accepted,
    get ACCEPTED_SESSION_SUITE_BITS() {
      return accepted.bits;
    },
    get ACCEPTED_SESSION_SUITES() {
      return actual.sessionSuitesOf(accepted.bits);
    },
  };
});

import * as SecureStore from "expo-secure-store";

import * as cipherSuite from "@/data/crypto/v2/cipherSuite";
import {
  CallSessionStore,
  openCallFrame,
  sealCallFrame,
  type OpenCallDeps,
  type SealCallDeps,
} from "@/core/use-cases/calls/callSessions";
import { rpcPrekeyBundle } from "@/core/use-cases/session/establishSession";
import type { RatchetTarget } from "@/core/use-cases/messages/encryptDirectMessage";
import { encodeCredential } from "@/data/crypto/v2/credentialWire";
import { getWrapKey } from "@/data/crypto/v2/secretStore";
import { deriveInstallSalt } from "@/data/crypto/v2/installSalt";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { freshRatchetKeysS2 } from "@/infrastructure/crypto/freshKeys";
import { __resetSendHighwaterCache } from "@/data/crypto/v2/sendHighwater";
import type { ReadOnlySuiteFloors } from "@/data/repositories/SuiteFloorRepository";
import type { PeerDevice } from "@/core/use-cases/session/pqReplacement";

import {
  ALICE,
  ALICE_DEVICE,
  BOB,
  BOB_DEVICE,
  freshKeys,
  judge,
  judgeDevice,
  JUDGE_NOW_MS,
  party,
  prekeyStore,
  type Party,
} from "../helpers/v2Party";

const accepted = (cipherSuite as unknown as { __accepted: { bits: number } }).__accepted;

beforeAll(() => runRngHealthCheck());

const NOW_ISO = "2026-09-20T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const keys = freshKeys();

/**
 * The floors one device holds, as a call reads them: `floorOf` and NOTHING else. Any other
 * property a call reached for (a raise, a cap) throws, so "a call never raises a floor" is
 * held by the port's shape AND by what the code under test touched.
 */
function floorsOf(held: Record<string, number>): ReadOnlySuiteFloors & { reads: PeerDevice[] } {
  const reads: PeerDevice[] = [];
  const port = {
    reads,
    floorOf: async (peer: PeerDevice) => {
      reads.push(peer);
      return held[`${peer.userId}/${peer.deviceId}`] ?? 1;
    },
  };
  return new Proxy(port, {
    get(target, prop) {
      if (prop === "floorOf" || prop === "reads" || typeof prop === "symbol") {
        return Reflect.get(target, prop);
      }
      throw new Error(`a call reached for the floors' ${String(prop)}`);
    },
  });
}

async function side(p: Party, rootId: string, floors: ReadOnlySuiteFloors) {
  const wrapKey = await getWrapKey(rootId);
  const prekeys = prekeyStore(p, wrapKey, "call");
  const consumed: string[] = [];
  return {
    p,
    prekeys,
    consumed,
    store: new CallSessionStore(),
    sealDeps: (peer: Party): SealCallDeps => ({
      prekeyBundle: rpcPrekeyBundle({
        invoke: (async () => peer.bundle(true)) as never,
      }),
      selfDeviceId: p.deviceId,
      selfIdentity: { secret: p.identity.secretKey, public: p.identity.publicKey },
      selfCredential: async () => encodeCredential(p.signedCredential),
      installSalt: deriveInstallSalt(wrapKey),
      freshRatchetKeys: keys.ratchet,
      freshRatchetKeysS2,
      freshEphemeralKeys: keys.ephemeral,
      freshOuterSealKeys: keys.outer,
      serverTime: { nowMs: () => JUDGE_NOW_MS },
      callFloors: floors,
    }),
    openDeps: (): OpenCallDeps => ({
      authenticateInitiator: judge,
      judgeSendingDevice: judgeDevice,
      prekeySecrets: prekeys,
      selfDeviceId: p.deviceId,
      wrapKey,
      installSalt: deriveInstallSalt(wrapKey),
      consumeOneTimePrekey: async keyId => {
        consumed.push(keyId);
        prekeys.consume(keyId);
      },
      callFloors: floors,
    }),
  };
}

const targetOf = (p: Party): RatchetTarget => ({
  userId: p.userId,
  deviceId: p.deviceId,
  accountPublicKey: p.account.publicKey,
  roster: p.roster(),
});

let alice: Party;
let bob: Party;

beforeEach(() => {
  (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
  __resetSendHighwaterCache();
  alice = party(ALICE, ALICE_DEVICE, 0x10);
  bob = party(BOB, BOB_DEVICE, 0x40);
});

async function invite(from: Awaited<ReturnType<typeof side>>, to: Party, fromAccepts: number) {
  accepted.bits = fromAccepts;
  return sealCallFrame(
    from.store,
    {
      plaintext: '{"type":"call.invite"}',
      targets: [targetOf(to)],
      nowIso: NOW_ISO,
      nowMs: NOW_MS,
    },
    from.sealDeps(to),
  );
}

describe("a call is judged against the pair's suite floor", () => {
  it("the caller refuses a callee whose served call prekey is below the floor, by name, and keeps nothing", async () => {
    // Alice's message sessions with Bob's device confirmed suite 2: her floor for it is 2.
    const floors = floorsOf({ [`${BOB}/${BOB_DEVICE}`]: 2 });
    const caller = await side(alice, "root-alice", floors);
    // A gateway serves a call prekey advertising {1} alone.
    bob.signedPrekey.sessionSuites = 0b01;

    const sealed = await invite(caller, bob, 0b11);
    // MUTATION: a call's floor taken as suite 1 — the call rings Bob on suite 1.
    expect(sealed.envelopes.size).toBe(0);
    expect(sealed.refused).toEqual([
      expect.objectContaining({ userId: BOB, deviceId: BOB_DEVICE, reason: "suite-below-floor" }),
    ]);
    expect(caller.store.devicesOf(BOB)).toEqual([]);
    expect(floors.reads).toEqual([{ userId: BOB, deviceId: BOB_DEVICE }]);
  });

  it("the callee refuses a call handshake below its floor for the caller's device, by name, spending nothing", async () => {
    // Alice's build still selects suite 1 against Bob's {1,2} (her floor for Bob is 1);
    // Bob's message sessions with Alice's device confirmed suite 2.
    bob.signedPrekey.sessionSuites = 0b11;
    const caller = await side(alice, "root-alice", floorsOf({}));
    const calleeFloors = floorsOf({ [`${ALICE}/${ALICE_DEVICE}`]: 2 });
    const callee = await side(bob, "root-bob", calleeFloors);

    const sealed = await invite(caller, bob, 0b01);
    const mine = sealed.envelopes.get(BOB_DEVICE)!;
    expect(mine.suite).toBe(1);

    accepted.bits = 0b11;
    const opened = await openCallFrame(
      callee.store,
      { envelope: mine.envelope, senderUserId: ALICE, nowMs: NOW_MS, declaredSuite: mine.suite },
      callee.openDeps(),
    );
    // MUTATION: the callee judged against suite 1 — Bob answers a suite-1 call from a
    // device whose pair reached suite 2.
    expect(opened).toEqual({
      ok: false,
      reason: "bad-envelope",
      detail: "handshake suite-below-floor",
    });
    expect(callee.store.devicesOf(ALICE)).toEqual([]);
    expect(callee.consumed).toEqual([]);
    expect(calleeFloors.reads).toEqual([{ userId: ALICE, deviceId: ALICE_DEVICE }]);
  });

  it("a call at the floor runs suite 2 both ways, and reads the floors without raising them", async () => {
    bob.signedPrekey.sessionSuites = 0b11;
    alice.signedPrekey.sessionSuites = 0b11;
    const callerFloors = floorsOf({ [`${BOB}/${BOB_DEVICE}`]: 2 });
    const calleeFloors = floorsOf({ [`${ALICE}/${ALICE_DEVICE}`]: 2 });
    const caller = await side(alice, "root-alice", callerFloors);
    const callee = await side(bob, "root-bob", calleeFloors);

    const sealed = await invite(caller, bob, 0b11);
    const mine = sealed.envelopes.get(BOB_DEVICE)!;
    expect(mine.suite).toBe(2);
    const opened = await openCallFrame(
      callee.store,
      { envelope: mine.envelope, senderUserId: ALICE, nowMs: NOW_MS, declaredSuite: mine.suite },
      callee.openDeps(),
    );
    expect(opened).toMatchObject({ ok: true, plaintext: '{"type":"call.invite"}' });
    const held = await callee.store.loadVersioned(ALICE, ALICE_DEVICE, "fresh");
    expect(held!.state.suite).toBe(2);

    // The answer rides the session the invite made: the floor is read for a handshake
    // only, and nothing but `floorOf` was ever touched (the Proxy throws on anything else).
    const answer = await sealCallFrame(
      callee.store,
      {
        plaintext: '{"type":"call.answer"}',
        targets: [targetOf(alice)],
        nowIso: NOW_ISO,
        nowMs: NOW_MS,
      },
      callee.sealDeps(alice),
    );
    const back = answer.envelopes.get(ALICE_DEVICE)!;
    expect(back.suite).toBe(2);
    const heard = await openCallFrame(
      caller.store,
      { envelope: back.envelope, senderUserId: BOB, nowMs: NOW_MS, declaredSuite: back.suite },
      caller.openDeps(),
    );
    expect(heard).toMatchObject({ ok: true, plaintext: '{"type":"call.answer"}' });
  });
});
