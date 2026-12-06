/**
 * Moving a pair from suite 1 to suite 2, end to end, with its seams.
 *
 * Two devices with their own databases and session stores, through the two use cases a
 * deposit seals and opens with (`encryptDirectMessage` / `openDirectEnvelope`), each commit
 * written the way the deposit path writes it (`RatchetSessionStore.sealInto`), with a MIXED
 * REGISTRY: what each build accepts is switched per side (`accepted`, the module's
 * `ACCEPTED_SESSION_SUITE_BITS` read through a getter), and what each device advertises is
 * the set signed into its prekey.
 *
 * - a pair runs suite 1 while one side accepts {1}; once the peer's VERIFIED advertisement
 *   holds 2, the session is replaced by a suite-2 handshake (the re-handshake path), compared at most once
 *   a day;
 * - the responder judges the handshake against the set of the prekey it NAMES,
 *   the floor it holds, and its current accepted set;
 * - the floor rises with the confirmation, on both sides, and from then a suite-1 session is
 *   receive-only, a served suite-1-only prekey gets nothing sent, and a suite-1 handshake is
 *   refused by name;
 * - the replacement seam: a failed braid is replaced on the next send, once a day per peer device, the
 *   cap recorded in the transaction that stores the replacing session — the deposit's own,
 *   or, for a seal outside any transaction (a hand-over), the one `commitSessions` runs in.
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
  encryptDirectMessage,
  SUITE_CHECK_INTERVAL_MS,
} from "@/core/use-cases/messages/encryptDirectMessage";
import { openDirectEnvelope } from "@/core/use-cases/messages/decryptDirectMessage";
import {
  rpcPrekeyBundle,
  readServedBundle,
  type ServedSignedPrekey,
} from "@/core/use-cases/session/establishSession";
import { RatchetSessionStore } from "@/data/crypto/v2/ratchetSessionStore";
import { RatchetSessionRepository } from "@/data/repositories/RatchetSessionRepository";
import { SuiteFloorRepository } from "@/data/repositories/SuiteFloorRepository";
import { encodeCredential } from "@/data/crypto/v2/credentialWire";
import { getWrapKey } from "@/data/crypto/v2/secretStore";
import { deriveInstallSalt } from "@/data/crypto/v2/installSalt";
import { __resetSendHighwaterCache } from "@/data/crypto/v2/sendHighwater";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { freshRatchetKeysS2 } from "@/infrastructure/crypto/freshKeys";
import { isSessionS2, type AnySessionState } from "@/data/crypto/v2/sessionOps";
import { PQ_REPLACEMENT_SPACING_MS } from "@/core/use-cases/session/pqReplacement";
import { DirectMessageCryptoAdapter } from "@/infrastructure/crypto/DirectMessageCryptoAdapter";
import type { ReadVia, Tx } from "@/infrastructure/db";

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import {
  ALICE,
  ALICE_DEVICE,
  BOB,
  BOB_DEVICE,
  freshKeys,
  judge,
  judgeDevice,
  party,
  prekeyStore,
  type Party,
} from "../helpers/v2Party";

const accepted = (cipherSuite as unknown as { __accepted: { bits: number } }).__accepted;

// Two devices with their own databases and several handshakes per case: past jest's 5 s
// under a loaded full run (the precedent of call-signaling-v2).
jest.setTimeout(20_000);

beforeAll(() => runRngHealthCheck());

const NOW_ISO = "2026-09-20T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
let serverNow = NOW_MS;
const SERVER_TIME = { nowMs: () => serverNow };
const utf8 = (t: string) => new TextEncoder().encode(t);
const text = (b: Uint8Array) => new TextDecoder().decode(b);
const keys = freshKeys();

type Device = Awaited<ReturnType<typeof device>>;

async function device(p: Party, rootId: string) {
  const fixture: LocalDbFixture = await makeLocalDb();
  const wrapKey = await getWrapKey(rootId);
  const floors = new SuiteFloorRepository(fixture.db as never);
  return {
    p,
    fixture,
    wrapKey,
    floors,
    store: new RatchetSessionStore(
      new RatchetSessionRepository(fixture.db as never),
      rootId,
      floors,
    ),
    installSalt: deriveInstallSalt(wrapKey),
    prekeys: prekeyStore(p, wrapKey),
    /** What this device's build accepts: switched in around each of its steps. */
    accepts: 0b11,
  };
}

let alice: Party;
let bob: Party;
let A: Device;
let B: Device;
/** What `servedSignedPrekeyId` answers for the peer: the bundle its door serves now. */
let servedFor: (peer: Party) => ServedSignedPrekey;
let servedAsks = 0;

beforeEach(async () => {
  (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
  __resetSendHighwaterCache();
  serverNow = NOW_MS;
  servedAsks = 0;
  alice = party(ALICE, ALICE_DEVICE, 0x10);
  bob = party(BOB, BOB_DEVICE, 0x40);
  A = await device(alice, "alice-root");
  B = await device(bob, "bob-root");
  servedFor = peer => {
    const read = readServedBundle(peer.userId, peer.deviceId, peer.bundle(false));
    if (!read.ok) throw new Error(read.reason);
    return { kind: "advertised", spkId: read.bundle.signedPrekey.spkId, bundle: read.bundle };
  };
});
afterEach(async () => {
  await A.fixture.close();
  await B.fixture.close();
});

/** A device advertises `bits` from now on: a new signed prekey of that set, stored as drawn. */
function advertise(d: Device, bits: number) {
  d.p.signedPrekey.sessionSuites = bits;
  d.prekeys = prekeyStore(d.p, d.wrapKey);
}

const peerOf = (d: Device) => (d === A ? B : A);

/**
 * `from` seals `message` to its peer, inside ONE transaction that also commits what the seal
 * stepped — the deposit path (`sealDepositFor`: `sessionsVia: tx`). `via: "fresh"` seals
 * outside any transaction, as a hand-over does, and commits after; `"seal-only"` commits nothing.
 */
async function send(from: Device, message: string, via: "tx" | "fresh" | "seal-only" = "tx") {
  const to = peerOf(from).p;
  accepted.bits = from.accepts;
  const run = async (sessionsVia: ReadVia) => {
    const rpc = { invoke: jest.fn().mockResolvedValue(to.bundle()) };
    const result = await encryptDirectMessage(
      {
        plaintext: (suite: number) => utf8(`${suite}:${message}`),
        targets: [
          {
            userId: to.userId,
            deviceId: to.deviceId,
            accountPublicKey: to.account.publicKey,
            roster: to.roster(),
          },
        ],
        nowIso: new Date(serverNow).toISOString(),
        nowMs: serverNow,
      },
      {
        prekeyBundle: rpcPrekeyBundle(rpc),
        sessionsVia,
        sessions: from.store,
        selfDeviceId: from.p.deviceId,
        selfIdentity: { secret: from.p.identity.secretKey, public: from.p.identity.publicKey },
        selfCredential: async () => encodeCredential(from.p.signedCredential),
        installSalt: from.installSalt,
        freshRatchetKeys: keys.ratchet,
        freshRatchetKeysS2,
        freshEphemeralKeys: keys.ephemeral,
        freshOuterSealKeys: keys.outer,
        serverTime: SERVER_TIME,
        servedSignedPrekeyId: async () => {
          servedAsks += 1;
          return servedFor(to);
        },
        domain: "msg",
      },
    );
    return { result, rpc };
  };
  const raises: Array<() => Promise<void>> = [];
  // The production commit of a send's sessions (`DirectMessageCryptoAdapter.commitSessions`):
  // it stores each session and writes a braid replacement's cap in the same transaction.
  const commit = async (
    tx: Tx,
    sessions: Awaited<ReturnType<typeof run>>["result"]["sessions"],
  ) => {
    raises.push(
      await committer(from).commitSessions(tx, sessions, new Date(serverNow).toISOString()),
    );
  };
  let out: Awaited<ReturnType<typeof run>>;
  if (via === "seal-only") {
    return run("fresh");
  } else if (via === "fresh") {
    out = await run("fresh");
    await from.fixture.db.runInTransaction(tx => commit(tx, out.result.sessions));
  } else {
    out = await from.fixture.db.runInTransaction(async tx => {
      const sealed = await run(tx);
      await commit(tx, sealed.result.sessions);
      return sealed;
    });
  }
  // The anchors after the commit, as the deposit path's after-commit runs them.
  for (const raise of raises) await raise();
  return out;
}

/** A seal outside any transaction, committed by nobody (yet). */
async function encryptOnlyFresh(from: Device, message: string) {
  return (await send(from, message, "seal-only")).result;
}

/** The adapter's commit over this device's session store: all `commitSessions` reads of its config. */
function committer(d: Device): DirectMessageCryptoAdapter {
  return new DirectMessageCryptoAdapter(async () => ({ sessions: d.store }) as never);
}

/** `to` opens what its peer sealed for it, and commits it as the deposit opener does. */
async function read(to: Device, envelope: Uint8Array) {
  const from = peerOf(to).p;
  accepted.bits = to.accepts;
  let raise: (() => Promise<void>) | null = null;
  const result = await to.fixture.db.runInTransaction(async tx => {
    const opened = await openDirectEnvelope(
      envelope,
      { senderUserId: from.userId, nowMs: serverNow, via: tx },
      {
        sessions: to.store,
        prekeySecrets: to.prekeys,
        selfDeviceId: to.p.deviceId,
        wrapKey: to.wrapKey,
        installSalt: to.installSalt,
        domain: "msg",
        authenticateInitiator: judge,
        judgeSendingDevice: judgeDevice,
      },
    );
    if (opened.ok) {
      const target = opened.session.target;
      const pending = await to.store.sealInto(tx, {
        peerUserId: opened.session.peerUserId,
        peerDeviceId: opened.session.peerDeviceId,
        state: opened.session.state,
        nowIso: new Date(serverNow).toISOString(),
        write:
          target.kind === "handshake"
            ? { kind: "handshake", activate: true }
            : {
                kind: "receive",
                sessionId: opened.session.state.sessionId,
                version: target.version,
                activate: true,
              },
        handshakes: opened.session.handshakes,
      });
      raise = () => pending.raise();
      if (opened.consumedOneTimePrekeyId) to.prekeys.consume(opened.consumedOneTimePrekeyId);
    }
    return opened;
  });
  if (raise) await (raise as () => Promise<void>)();
  return result;
}

/** One message from `from` to its peer, opened there; the suite it rode and its text. */
async function say(from: Device, message: string) {
  const { result } = await send(from, message);
  const envelope = result.envelopes.get(peerOf(from).p.deviceId);
  if (!envelope) throw new Error(`not sealed: ${JSON.stringify(result.refused)}`);
  const opened = await read(peerOf(from), envelope);
  if (!opened.ok) throw new Error(`not opened: ${opened.reason} ${opened.detail ?? ""}`);
  return { suite: opened.suite, text: text(opened.plaintext) };
}

async function activeSuite(on: Device): Promise<number> {
  const peer = peerOf(on).p;
  const loaded = await on.store.loadVersioned(peer.userId, peer.deviceId, "fresh");
  return (loaded!.state as AnySessionState).suite;
}

const floorOf = (on: Device) => {
  const peer = peerOf(on).p;
  return on.floors.floorOf({ userId: peer.userId, deviceId: peer.deviceId }, "fresh");
};

/** Alice {1,2} meets Bob {1}: their session is suite 1, both ways, floors 1. */
async function mixedPairOnSuite1() {
  A.accepts = 0b11;
  advertise(A, 0b11);
  B.accepts = 0b01;
  advertise(B, 0b01);
  expect(await say(A, "hello")).toEqual({ suite: 1, text: "1:hello" });
  expect(await say(B, "hi")).toEqual({ suite: 1, text: "1:hi" });
  expect(await say(A, "again")).toEqual({ suite: 1, text: "1:again" });
}

/** Bob updates: accepts and advertises {1, 2}. */
function bobUpdates() {
  B.accepts = 0b11;
  advertise(B, 0b11);
}

describe("a mixed pair moves from suite 1 to suite 2", () => {
  it("stays on suite 1 while one side accepts {1}, and the floors stay 1", async () => {
    await mixedPairOnSuite1();
    expect(await activeSuite(A)).toBe(1);
    expect(await floorOf(A)).toBe(1);
    expect(await floorOf(B)).toBe(1);
  });

  it("is replaced under suite 2 once the peer's verified advertisement holds 2, and the floor rises with the confirmation on both sides", async () => {
    await mixedPairOnSuite1();
    bobUpdates();
    // The last compare was today, when Bob advertised {1}: the next is a day on.
    serverNow += SUITE_CHECK_INTERVAL_MS;

    // The next send compares (once a day): a common suite above the session's.
    // MUTATION: `higherSuiteAdvertised` answers false — the pair stays on suite 1 for good.
    expect(await say(A, "move")).toEqual({ suite: 2, text: "2:move" });
    expect(await activeSuite(A)).toBe(2);
    // Not confirmed yet: no floor moves before the responder's proof.
    expect(await floorOf(A)).toBe(1);

    // Bob answers on the suite-2 session: Alice checks the proof and her floor rises.
    expect(await say(B, "ok")).toEqual({ suite: 2, text: "2:ok" });
    expect(await floorOf(A)).toBe(2);
    // Alice turns: Bob sees it and his floor rises too.
    expect(await say(A, "good")).toEqual({ suite: 2, text: "2:good" });
    expect(await floorOf(B)).toBe(2);
  });

  it("compares the advertisement at most once a day", async () => {
    await mixedPairOnSuite1();
    // The established session was compared once already, on its first send.
    expect(servedAsks).toBe(1);
    serverNow += SUITE_CHECK_INTERVAL_MS;
    const asked = servedAsks;
    await say(A, "one");
    await say(A, "two");
    // MUTATION: the interval not read — every send asks the gateway again.
    expect(servedAsks - asked).toBe(1);
    serverNow += SUITE_CHECK_INTERVAL_MS;
    await say(A, "three");
    expect(servedAsks - asked).toBe(2);
  });

  it("an unverifiable advertisement replaces nothing", async () => {
    await mixedPairOnSuite1();
    bobUpdates();
    serverNow += SUITE_CHECK_INTERVAL_MS;
    servedFor = peer => {
      const read = readServedBundle(peer.userId, peer.deviceId, {
        ...peer.bundle(false),
        // A set the device never signed: the gateway's own edit.
        session_suites: 0b11,
        device_sig: "AAAA",
      });
      if (!read.ok) throw new Error(read.reason);
      return { kind: "advertised", spkId: read.bundle.signedPrekey.spkId, bundle: read.bundle };
    };
    expect(await say(A, "still")).toEqual({ suite: 1, text: "1:still" });
  });
});

/** The mark of the last COMPARE of `on`'s peer's advertisement. */
const suitesCheckedAt = async (on: Device) => {
  const peer = peerOf(on).p;
  return (await on.floors.marksOf({ userId: peer.userId, deviceId: peer.deviceId }, "fresh"))
    .suitesCheckedAt;
};

describe("the mark is a compare, never an ask", () => {
  it("a failed read writes no mark, and the next send asks again and moves", async () => {
    await mixedPairOnSuite1();
    bobUpdates();
    serverNow += SUITE_CHECK_INTERVAL_MS;
    const marked = await suitesCheckedAt(A);
    const real = servedFor;
    servedFor = () => ({ kind: "unknown", detail: "the gateway did not answer" });
    // MUTATION: the mark written before the answer is looked at — one failed read a day
    // holds the pair on suite 1 for ever.
    expect(await say(A, "failed read")).toEqual({ suite: 1, text: "1:failed read" });
    expect(await suitesCheckedAt(A)).toBe(marked);
    servedFor = real;
    const asked = servedAsks;
    expect(await say(A, "answered")).toEqual({ suite: 2, text: "2:answered" });
    expect(servedAsks - asked).toBe(1);
  });

  it("an advertisement that does not verify writes no mark", async () => {
    await mixedPairOnSuite1();
    bobUpdates();
    serverNow += SUITE_CHECK_INTERVAL_MS;
    const marked = await suitesCheckedAt(A);
    servedFor = peer => {
      const read = readServedBundle(peer.userId, peer.deviceId, {
        ...peer.bundle(false),
        session_suites: 0b11,
        device_sig: "AAAA",
      });
      if (!read.ok) throw new Error(read.reason);
      return { kind: "advertised", spkId: read.bundle.signedPrekey.spkId, bundle: read.bundle };
    };
    expect(await say(A, "forged")).toEqual({ suite: 1, text: "1:forged" });
    expect(await suitesCheckedAt(A)).toBe(marked);
  });

  it("an id without its bundle compares nothing and writes no mark", async () => {
    await mixedPairOnSuite1();
    bobUpdates();
    serverNow += SUITE_CHECK_INTERVAL_MS;
    const marked = await suitesCheckedAt(A);
    servedFor = peer => ({ kind: "served", spkId: peer.signedPrekey.spkId });
    expect(await say(A, "id only")).toEqual({ suite: 1, text: "1:id only" });
    expect(await suitesCheckedAt(A)).toBe(marked);
  });

  it("a verified advertisement offering nothing higher is a compare: marked", async () => {
    await mixedPairOnSuite1();
    serverNow += SUITE_CHECK_INTERVAL_MS;
    expect(await say(A, "same")).toEqual({ suite: 1, text: "1:same" });
    expect(await suitesCheckedAt(A)).toBe(serverNow);
  });
});

describe("a session of a suite this build no longer accepts is receive-only", () => {
  it("a stored suite-1 session is replaced on the next send, whatever the advertisement read said", async () => {
    await mixedPairOnSuite1();
    // Both builds updated in place past the cut: {2} alone, the suite-1 session kept.
    A.accepts = 0b10;
    advertise(A, 0b10);
    B.accepts = 0b10;
    advertise(B, 0b10);
    // The read answers nothing (S-1's probe): only the accepted set can move the pair.
    servedFor = () => ({ kind: "unknown", detail: "the gateway did not answer" });
    expect(await floorOf(A)).toBe(1);
    // MUTATION (`sessionSuiteAccepted` not asked): sealed on suite 1 for as long as the
    // session lives.
    expect(await say(A, "after the cut")).toEqual({ suite: 2, text: "2:after the cut" });
    expect(await activeSuite(A)).toBe(2);
    // The old session is kept to read what is still in flight on it.
    const refs = await A.store.sessionsForPeer(BOB, "fresh");
    expect(refs.length).toBe(2);
  });

  it("with no common suite the device is refused by name, and nothing is sealed on suite 1", async () => {
    await mixedPairOnSuite1();
    A.accepts = 0b10;
    advertise(A, 0b10);
    const { result } = await send(A, "nowhere");
    expect(result.envelopes.size).toBe(0);
    expect(result.refused).toEqual([
      expect.objectContaining({ deviceId: BOB_DEVICE, reason: "no-common-suite" }),
    ]);
  });
});

describe("after the floor is 2 (no downgrade)", () => {
  async function onSuite2() {
    await mixedPairOnSuite1();
    bobUpdates();
    serverNow += SUITE_CHECK_INTERVAL_MS;
    await say(A, "move");
    await say(B, "ok");
    await say(A, "good");
    expect(await floorOf(A)).toBe(2);
    expect(await floorOf(B)).toBe(2);
  }

  it("a served suite-1-only prekey gets nothing sent: suite-below-floor, by name", async () => {
    await onSuite2();
    // The suite-2 session is gone (evicted), and a gateway serves an old prekey.
    await A.fixture.db.runInTransaction(tx => A.store.retire(BOB, BOB_DEVICE, tx));
    advertise(B, 0b01);
    const { result } = await send(A, "downgrade?");
    expect(result.envelopes.size).toBe(0);
    expect(result.refused).toEqual([
      expect.objectContaining({ deviceId: BOB_DEVICE, reason: "suite-below-floor" }),
    ]);
  });

  it("a suite-1 session with that device is receive-only: the send takes a new handshake", async () => {
    await onSuite2();
    // A suite-1 session made active again (the peer wrote on the old one).
    const refs = await A.store.sessionsForPeer(BOB, "fresh");
    const states = await Promise.all(
      refs.map(r => A.store.loadSession(BOB, BOB_DEVICE, r.sessionId, "fresh")),
    );
    const old = refs.find((_, i) => states[i]!.state.suite === 1)!;
    await A.fixture.db.runInTransaction(tx => A.store.activate(BOB, BOB_DEVICE, old.sessionId, tx));
    expect(await activeSuite(A)).toBe(1);
    // MUTATION: the floor not compared with the session's suite — sent on suite 1.
    const { result } = await send(A, "never on 1");
    expect(result.sessions).toEqual([
      expect.objectContaining({
        state: expect.objectContaining({ suite: 2 }),
        // A new handshake that takes over, the old suite-1 session kept to read with.
        expected: { replaces: expect.any(Number) },
      }),
    ]);
  });

  it("a suite-1 handshake from that device is refused by the responder, by name", async () => {
    await onSuite2();
    // Alice's build rolled back to {1}; her suite-2 session was evicted.
    A.accepts = 0b01;
    await A.fixture.db.runInTransaction(tx => A.store.retire(BOB, BOB_DEVICE, tx));
    // A has floor 2 too — it would refuse itself; lower it on A's side only to reach Bob.
    A.fixture.raw.prepare(`DELETE FROM peer_device_suite_floor`).run();
    advertise(B, 0b01);
    const { result } = await send(A, "on 1");
    const envelope = result.envelopes.get(BOB_DEVICE)!;
    const opened = await read(B, envelope);
    // MUTATION: the responder's floor passed as 1 — the downgrade is answered.
    expect(opened).toMatchObject({
      ok: false,
      reason: "bad-envelope",
      detail: "handshake suite-below-floor",
    });
  });
});

describe("the responder judges against the prekey the handshake names", () => {
  it("a suite-2 handshake over a prekey advertising {1,2} opens though the build now accepts {2}", async () => {
    A.accepts = 0b11;
    advertise(A, 0b11);
    advertise(B, 0b11);
    const { result } = await send(A, "first");
    // Bob's build changed after the prekey was drawn: its accepted set is not the prekey's.
    B.accepts = 0b10;
    const opened = await read(B, result.envelopes.get(BOB_DEVICE)!);
    // MUTATION: `responderSuites: ACCEPTED_SESSION_SUITE_BITS` — the transcript binds
    // another set and the derived root does not open the message.
    expect(opened).toMatchObject({ ok: true, suite: 2 });
  });

  it("a prekey stored with no set is refused by name (prekey-retired)", async () => {
    A.accepts = 0b11;
    advertise(A, 0b11);
    advertise(B, 0b11);
    const { result } = await send(A, "first");
    const findOne = B.prekeys.findOne;
    B.prekeys.openableSignedPrekey = async (_d: string, spkId: string) => {
      const row = await findOne(BOB_DEVICE, "spk", spkId);
      return { kind: "open", row: { ...row!, session_suites: null } };
    };
    const opened = await read(B, result.envelopes.get(BOB_DEVICE)!);
    expect(opened).toMatchObject({
      ok: false,
      reason: "prekey-retired",
      detail: expect.stringContaining("NO_SESSION_SUITES"),
    });
  });
});

/** A braid as a named failure leaves it (`pqBraid.fail`): nothing of the exchange kept. */
function failedBraid<
  B extends { failed: unknown; owner: unknown; encapsulator: unknown; unmixed: unknown },
>(braid: B, failure: "pq-ek-invalid" | "pq-c1-mismatch"): B {
  return { ...braid, failed: failure, owner: null, encapsulator: null, unmixed: null };
}

describe("the replacement seam: a failed braid is replaced on the next send", () => {
  async function failedSuite2Session() {
    A.accepts = 0b11;
    advertise(A, 0b11);
    advertise(B, 0b11);
    B.accepts = 0b11;
    await say(A, "a");
    await say(B, "b");
    // The open that met a named failure committed it in the stored state.
    const loaded = await A.store.loadVersioned(BOB, BOB_DEVICE, "fresh");
    const state = loaded!.state!;
    if (!isSessionS2(state)) throw new Error("expected a suite-2 session");
    await A.fixture.db.runInTransaction(tx =>
      A.store.sealInto(tx, {
        peerUserId: BOB,
        peerDeviceId: BOB_DEVICE,
        state: { ...state, braid: failedBraid(state.braid, "pq-ek-invalid") },
        nowIso: NOW_ISO,
        write: { kind: "send", expected: { version: loaded!.version } },
      }),
    );
    return state.sessionId;
  }

  it("once a day per peer device, the cap recorded in the replacement's own transaction", async () => {
    const failed = await failedSuite2Session();
    await send(A, "replaces");
    const after = await A.store.loadVersioned(BOB, BOB_DEVICE, "fresh");
    // MUTATION: the hook not read — a failed braid is never replaced.
    expect(after!.state!.sessionId).not.toBe(failed);
    expect(await A.floors.pqReplacedAt({ userId: BOB, deviceId: BOB_DEVICE }, "fresh")).toBe(
      serverNow,
    );
  });

  it("is not replaced again the same day, and is the day after", async () => {
    await failedSuite2Session();
    await send(A, "replaces");
    const first = (await A.store.loadVersioned(BOB, BOB_DEVICE, "fresh"))!.state!;
    // The new session fails too (a broken peer): the cap holds it for the day.
    await A.fixture.db.runInTransaction(async tx => {
      const loaded = await A.store.loadVersioned(BOB, BOB_DEVICE, tx);
      const s = loaded!.state!;
      if (!isSessionS2(s)) throw new Error("expected suite 2");
      await A.store.sealInto(tx, {
        peerUserId: BOB,
        peerDeviceId: BOB_DEVICE,
        state: { ...s, braid: failedBraid(s.braid, "pq-c1-mismatch") },
        nowIso: NOW_ISO,
        write: { kind: "send", expected: { version: loaded!.version } },
      });
    });
    await send(A, "capped");
    expect((await A.store.loadVersioned(BOB, BOB_DEVICE, "fresh"))!.state!.sessionId).toBe(
      first.sessionId,
    );
    serverNow += PQ_REPLACEMENT_SPACING_MS;
    await send(A, "next day");
    expect((await A.store.loadVersioned(BOB, BOB_DEVICE, "fresh"))!.state!.sessionId).not.toBe(
      first.sessionId,
    );
  });

  it("a seal outside any transaction replaces it too, the cap written by the commit that stores the new session", async () => {
    const failed = await failedSuite2Session();
    // The seal reads outside any transaction (`sealToDevices`) and writes nothing.
    accepted.bits = A.accepts;
    const { result } = await send(A, "hand-over", "fresh");
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0].pqReplacement?.verdict.trigger).toEqual({
      kind: "failed",
      failure: "pq-ek-invalid",
    });
    // MUTATION: `commitSessions` not recording the forwarded replacement — the session is
    // replaced and the cap is never written, so the next send replaces it again.
    expect((await A.store.loadVersioned(BOB, BOB_DEVICE, "fresh"))!.state!.sessionId).not.toBe(
      failed,
    );
    expect(await A.floors.pqReplacedAt({ userId: BOB, deviceId: BOB_DEVICE }, "fresh")).toBe(
      serverNow,
    );
  });

  it("a hand-over's commit that rolls back writes neither the new session nor the cap", async () => {
    const failed = await failedSuite2Session();
    accepted.bits = A.accepts;
    const sealed = await encryptOnlyFresh(A, "rolled back");
    expect(sealed.sessions[0].pqReplacement).toBeDefined();
    await expect(
      A.fixture.db.runInTransaction(async tx => {
        await committer(A).commitSessions(tx, sealed.sessions, NOW_ISO);
        throw new Error("the upload failed");
      }),
    ).rejects.toThrow("the upload failed");
    // MUTATION: the cap written outside the commit's transaction (as the seal ran) — it
    // survives a rollback that kept the old session, and the replacement is lost for a day.
    expect((await A.store.loadVersioned(BOB, BOB_DEVICE, "fresh"))!.state!.sessionId).toBe(failed);
    expect(await A.floors.pqReplacedAt({ userId: BOB, deviceId: BOB_DEVICE }, "fresh")).toBeNull();
  });

  it("two seals at once toward the failed session fetch ONE bundle, and one replaces", async () => {
    const failed = await failedSuite2Session();
    accepted.bits = A.accepts;
    const [one, two] = await Promise.all([
      send(A, "first", "seal-only"),
      send(A, "second", "seal-only"),
    ]);
    // MUTATION (the reserve's occupied slot read as empty): both fetch — two of the peer's
    // one-time prekeys for one replacement.
    expect(one.rpc.invoke.mock.calls.length + two.rpc.invoke.mock.calls.length).toBe(1);
    const replacing = [one, two].filter(r => r.result.sessions[0].pqReplacement);
    expect(replacing).toHaveLength(1);
    // The other sealed on the session it holds, classically, as a failed braid still does.
    const other = [one, two].find(r => !r.result.sessions[0].pqReplacement)!;
    expect(other.result.sessions[0].state.sessionId).toBe(failed);
  });

  it("a commit that rolls back leaves its handshake reserved: the next seal replaces with it, fetching nothing", async () => {
    const failed = await failedSuite2Session();
    accepted.bits = A.accepts;
    const first = await send(A, "rolled back", "seal-only");
    expect(first.rpc.invoke).toHaveBeenCalledTimes(1);
    await expect(
      A.fixture.db.runInTransaction(async tx => {
        await committer(A).commitSessions(tx, first.result.sessions, NOW_ISO);
        throw new Error("the upload failed");
      }),
    ).rejects.toThrow("the upload failed");
    expect((await A.store.loadVersioned(BOB, BOB_DEVICE, "fresh"))!.state!.sessionId).toBe(failed);
    // MUTATION (no reserve): the retry fetches a second bundle — a second one-time prekey.
    const again = await send(A, "again");
    expect(again.rpc.invoke).not.toHaveBeenCalled();
    expect(again.result.sessions[0].pqReplacement).toBeDefined();
    expect((await A.store.loadVersioned(BOB, BOB_DEVICE, "fresh"))!.state!.sessionId).not.toBe(
      failed,
    );
    expect(await A.floors.pqReplacedAt({ userId: BOB, deviceId: BOB_DEVICE }, "fresh")).toBe(
      serverNow,
    );
    // Bob opens it: the reserved handshake is a real one, never sent before. (His
    // one-time prekey of the fixture was spent by the first session: published again.)
    B.prekeys = prekeyStore(B.p, B.wrapKey);
    const opened = await read(B, again.result.envelopes.get(BOB_DEVICE)!);
    expect(opened).toMatchObject({ ok: true, suite: 2 });
  });

  it("a seal dropped before its commit holds nothing for ever: the next seal uses its handshake", async () => {
    await failedSuite2Session();
    accepted.bits = A.accepts;
    await send(A, "dropped", "seal-only");
    const next = await send(A, "next");
    expect(next.rpc.invoke).not.toHaveBeenCalled();
    expect(next.result.sessions[0].pqReplacement).toBeDefined();
    // Committed: the reserve is empty, and a later failure of the new session fetches its own.
    serverNow += PQ_REPLACEMENT_SPACING_MS;
    await A.fixture.db.runInTransaction(async tx => {
      const loaded = await A.store.loadVersioned(BOB, BOB_DEVICE, tx);
      const s = loaded!.state!;
      if (!isSessionS2(s)) throw new Error("expected suite 2");
      await A.store.sealInto(tx, {
        peerUserId: BOB,
        peerDeviceId: BOB_DEVICE,
        state: { ...s, braid: failedBraid(s.braid, "pq-c1-mismatch") },
        nowIso: NOW_ISO,
        write: { kind: "send", expected: { version: loaded!.version } },
      });
    });
    const later = await send(A, "later");
    expect(later.rpc.invoke).toHaveBeenCalledTimes(1);
  });

  it("a hand-over the same day as a replacement leaves the new session as it is", async () => {
    await failedSuite2Session();
    await send(A, "hand-over", "fresh");
    const first = (await A.store.loadVersioned(BOB, BOB_DEVICE, "fresh"))!.state!;
    await A.fixture.db.runInTransaction(async tx => {
      const loaded = await A.store.loadVersioned(BOB, BOB_DEVICE, tx);
      const s = loaded!.state!;
      if (!isSessionS2(s)) throw new Error("expected suite 2");
      await A.store.sealInto(tx, {
        peerUserId: BOB,
        peerDeviceId: BOB_DEVICE,
        state: { ...s, braid: failedBraid(s.braid, "pq-c1-mismatch") },
        nowIso: NOW_ISO,
        write: { kind: "send", expected: { version: loaded!.version } },
      });
    });
    const { result } = await send(A, "capped", "fresh");
    expect(result.sessions[0].pqReplacement).toBeUndefined();
    expect((await A.store.loadVersioned(BOB, BOB_DEVICE, "fresh"))!.state!.sessionId).toBe(
      first.sessionId,
    );
  });
});
