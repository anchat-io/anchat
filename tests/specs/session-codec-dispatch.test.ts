/**
 * The store reads both suites.
 *
 * Once, a version-6 row (a suite-2 session) went through suite 1's reader alone:
 * "unreadable", treated as absent, and the next send replaced it with a suite-1
 * handshake. The dispatch on the state's version (`parseAnySession`) and the one
 * interface over both ratchets (`sessionOps`) are what keep it a session: it is read,
 * swept, sealed on and opened, and never called unreadable.
 *
 * RULE FOR THIS FILE: every assertion traces to the suite-2 state's rules or to session pruning, and each MUTATION line
 * names what its removal breaks.
 */
import nacl from "tweetnacl";
import * as SecureStore from "expo-secure-store";

import {
  encryptDirectMessage,
  type EncryptDirectMessageDeps,
} from "@/core/use-cases/messages/encryptDirectMessage";
import {
  openDirectEnvelope,
  type DecryptDirectMessageDeps,
} from "@/core/use-cases/messages/decryptDirectMessage";
import { SuiteMismatchError } from "@/data/crypto/v2/cipherSuite";
import {
  decodeRatchetEnvelope,
  encodeRatchetEnvelope,
  envelopeKind,
  ENVELOPE_RATCHET,
} from "@/data/crypto/v2/directEnvelope";
import { initialHeaderKeys, sealHeader } from "@/data/crypto/v2/ratchetHeader";
import { sessionFromHandshake } from "@/data/crypto/v2/ratchetSession";
import { RatchetSessionStore } from "@/data/crypto/v2/ratchetSessionStore";
import {
  parseAnySession,
  parseSession,
  serializeAnySession,
  serializeSessionS2,
} from "@/data/crypto/v2/ratchetSessionWire";
import { getWrapKey, openSessionState, sealSessionState } from "@/data/crypto/v2/secretStore";
import { __resetSendHighwaterCache } from "@/data/crypto/v2/sendHighwater";
import {
  decryptSession,
  freshKeysFor,
  isSessionS2,
  recognisesSessionHeader,
  sessionFromAnyHandshake,
} from "@/data/crypto/v2/sessionOps";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { RatchetSessionRepository } from "@/data/repositories/RatchetSessionRepository";
import { SuiteFloorRepository } from "@/data/repositories/SuiteFloorRepository";
import type { SignedRoster } from "@/data/crypto/v2/roster";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { asSuite2, readS2, sayS2, suite2Draw, suite2Pair } from "../helpers/suite2Session";
import { MALFORMED_LAYOUTS, resealed } from "../helpers/malformedHeader";

beforeAll(() => runRngHealthCheck());

const ROOT_ID = "root-under-test";
const PEER = "peer-user";
const DEVICE = "bob-device";
const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;
const enc = new TextEncoder();
const dec = new TextDecoder();

function suite1Session() {
  const x25519Secret = nacl.randomBytes(32);
  const mlkemSeed = nacl.randomBytes(64);
  const rootKey = nacl.randomBytes(32);
  const hk = initialHeaderKeys(rootKey);
  return sessionFromHandshake({
    suite: 1,
    rootKey,
    ourKeys: {
      x25519Secret,
      x25519Public: nacl.scalarMult.base(x25519Secret),
      mlkemSeed,
      mlkemPublic: MlKem.keygenFromSeed(mlkemSeed).publicKey,
    },
    peerKeys: null,
    sendHeaderKey: hk.responderToInitiator,
    receiveHeaderKey: hk.initiatorToResponder,
    senderDeviceId: "bob-device",
    installSalt: nacl.randomBytes(16),
  });
}

describe("the codec dispatches on the state's version", () => {
  it("reads version 5 as suite 1 and version 6 as suite 2, each back to the same bytes", () => {
    const one = suite1Session();
    const blob5 = serializeAnySession(one);
    expect(isSessionS2(parseAnySession(blob5))).toBe(false);
    expect(serializeAnySession(parseAnySession(blob5))).toBe(blob5);

    const { alice } = suite2Pair();
    const blob6 = serializeAnySession(alice);
    // Written by suite 2's own writer: the union adds no shape of its own.
    expect(blob6).toBe(serializeSessionS2(alice));
    const read = parseAnySession(blob6);
    // MUTATION: version 6 handed to `parseSession` — a SuiteMismatchError, an unreadable row.
    expect(isSessionS2(read)).toBe(true);
    expect(read.sessionId).toBe(alice.sessionId);
    expect(serializeAnySession(read)).toBe(blob6);
  });

  it("refuses a version neither suite knows by its number, never with a guessed shape", () => {
    const blob7 = JSON.stringify({
      ...JSON.parse(serializeAnySession(suite2Pair().alice)),
      version: 7,
    });
    expect(() => parseAnySession(blob7)).toThrow(/unsupported state version 7/);
    expect(() => parseAnySession("not json")).toThrow(/not valid JSON/);
    // Each suite's own reader still refuses the other's version by name.
    expect(() => parseSession(serializeAnySession(suite2Pair().alice))).toThrow(SuiteMismatchError);
  });
});

describe("one interface over both ratchets (sessionOps)", () => {
  it("draws the keys of the session's own suite", () => {
    let drawn1 = 0;
    const draw = {
      suite1: () => {
        drawn1 += 1;
        return {
          x25519Secret: new Uint8Array(32),
          x25519Public: new Uint8Array(32),
          mlkemSeed: new Uint8Array(64),
          mlkemPublic: new Uint8Array(1184),
        };
      },
      suite2: suite2Draw.suite2,
    };
    const pairS2 = freshKeysFor(suite2Pair().alice, draw);
    // MUTATION: suite 1's draw for a suite-2 session — an ML-KEM keygen on every turn.
    expect(Object.keys(pairS2).sort()).toEqual(["x25519Public", "x25519Secret"]);
    expect(drawn1).toBe(0);
    freshKeysFor(suite1Session(), draw);
    expect(drawn1).toBe(1);
  });

  it("maps suite 2's result onto the one the use cases read, `authenticated` kept", () => {
    const { alice, bob } = suite2Pair();
    const first = sayS2(alice, "hello", NOW);
    expect(recognisesSessionHeader(bob, first.message)).toBe("ours");
    const opened = decryptSession(bob, first.message, NOW);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.senderDeviceId).toBe("alice-device");
    expect(dec.decode(opened.plaintext)).toBe("hello");
    expect(Array.isArray(opened.braid)).toBe(true);

    // The same message again: a refusal of suite 2's, its `authenticated` carried over.
    const again = decryptSession(opened.state, first.message, NOW);
    expect(again).toMatchObject({ ok: false, authenticated: false });

    // Another session's header: not ours, by either suite's answer.
    const other = suite2Pair();
    expect(recognisesSessionHeader(other.bob, first.message)).toBe("not-ours");
    expect(recognisesSessionHeader(suite1Session(), first.message)).toBe("not-ours");
  });

  it("passes suite 1's three answers through as they are", () => {
    const one = suite1Session();
    const header = (key: Uint8Array) =>
      sealHeader(
        {
          suite: 1,
          ratchetPublic: nacl.randomBytes(32),
          mlkemRatchetPublic: new Uint8Array(1184),
          kemCiphertext: new Uint8Array(1088),
          previousChainLength: 0,
          messageNumber: 0,
          senderDeviceId: "alice-device",
        },
        key,
      );
    const body = new Uint8Array(40);
    const ours = header(one.nextReceiveHeaderKey);
    expect(recognisesSessionHeader(one, { header: ours, body })).toBe("ours");
    // Another suite-1 session's header: no key of this one opens it.
    // MUTATION: `recognisesHeader(...) ? "ours" : "not-ours"` — the string "not-ours" is
    //   truthy, and every header reads "ours".
    expect(recognisesSessionHeader(one, { header: header(nacl.randomBytes(32)), body })).toBe(
      "not-ours",
    );
    const [, edit] = MALFORMED_LAYOUTS[2];
    expect(
      recognisesSessionHeader(one, {
        header: resealed(ours, one.nextReceiveHeaderKey, edit),
        body,
      }),
    ).toBe("ours-malformed");
  });

  it("makes a session of the handshake's suite", () => {
    const rootKey = nacl.randomBytes(32);
    const hk = initialHeaderKeys(rootKey);
    const s = sessionFromAnyHandshake({
      suite: 2,
      role: "responder",
      rootKey,
      ourKeys: suite2Draw.suite2(),
      peerRatchetPublic: null,
      sendHeaderKey: hk.responderToInitiator,
      receiveHeaderKey: hk.initiatorToResponder,
      senderDeviceId: "d",
      installSalt: nacl.randomBytes(16),
    });
    expect(isSessionS2(s)).toBe(true);
  });
});

describe("a version-6 row in the store", () => {
  let fixture: LocalDbFixture;
  let db: LocalDbFixture["db"];
  let repo: RatchetSessionRepository;
  let store: RatchetSessionStore;
  let unreadable: jest.SpyInstance;

  async function persist(
    state: Parameters<RatchetSessionStore["sealInto"]>[1]["state"],
    nowIso: string,
    deviceId = DEVICE,
  ) {
    let pending: { raise(): Promise<void> } | null = null;
    await db.runInTransaction(async (tx: Tx) => {
      pending = await store.sealInto(tx, {
        peerUserId: PEER,
        peerDeviceId: deviceId,
        state,
        nowIso,
        write: { kind: "send", expected: "absent" },
      });
    });
    await pending!.raise();
  }

  beforeEach(async () => {
    (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
    __resetSendHighwaterCache();
    fixture = await makeLocalDb();
    db = fixture.db;
    repo = new RatchetSessionRepository(db as never);
    store = new RatchetSessionStore(repo, ROOT_ID, new SuiteFloorRepository(db as never));
    unreadable = jest.spyOn(logger, "error");
  });
  afterEach(async () => {
    unreadable.mockRestore();
    await fixture.close();
  });

  const calledUnreadable = () =>
    unreadable.mock.calls.some(c => c[0] === "ratchetSession.unreadable_state");

  it("is read as the suite-2 session it is, by every read", async () => {
    const { alice } = suite2Pair();
    await persist(alice, new Date(NOW).toISOString());

    const row = await repo.find(PEER, DEVICE, "fresh");
    const opened = JSON.parse(openSessionState(row!.sealed_state, await getWrapKey(ROOT_ID)));
    expect(opened.version).toBe(6);

    const loaded = await store.loadVersioned(PEER, DEVICE, "fresh");
    // MUTATION: the dispatch removed — `state: null`, the row "unreadable".
    expect(loaded?.state).not.toBeNull();
    expect(asSuite2(loaded!.state).sessionId).toBe(alice.sessionId);
    expect(asSuite2(await store.load(PEER, DEVICE, "fresh")).braid).toBeDefined();
    const bySession = await store.loadSession(PEER, DEVICE, alice.sessionId, "fresh");
    expect(asSuite2(bySession?.state).sessionId).toBe(alice.sessionId);
    expect(calledUnreadable()).toBe(false);
  });

  it("is swept: a suite-2 session's expired skipped keys are dropped too", async () => {
    const { alice, bob } = suite2Pair();
    let a = alice;
    const messages = [];
    for (const t of ["0", "1", "2", "3"]) {
      const sent = sayS2(a, t, NOW - 40 * DAY);
      a = sent.state;
      messages.push(sent.message);
    }
    // Message 3 first: 0, 1 and 2 are kept as skipped keys, 40 days ago.
    const b = readS2(bob, messages[3], NOW - 40 * DAY).state;
    expect(b.skipped.length).toBe(3);
    await persist(b, new Date(NOW - 40 * DAY).toISOString());

    const verdict = await store.sweepExpiredSkipped(
      { peerUserId: PEER, peerDeviceId: DEVICE, sessionId: b.sessionId },
      NOW,
      db,
    );
    // MUTATION: the sweep reads suite 1 alone — `unreadable`, the keys kept for ever.
    expect(verdict).toEqual({ kind: "swept", dropped: 3 });
    const swept = asSuite2(await store.load(PEER, DEVICE, "fresh"));
    expect(swept.skipped).toEqual([]);
    // The braid and the chains came through the sweep: the session still reads.
    const next = sayS2(a, "after the sweep", NOW);
    expect(readS2(swept, next.message, NOW).text).toBe("after the sweep");
    expect(calledUnreadable()).toBe(false);
  });

  it("is sealed on by the next send, never replaced by a suite-1 handshake", async () => {
    const { alice, bob } = suite2Pair();
    // Written two hours before the send: were it unreadable, the send would not hold
    // it for the hour (`UNREADABLE_REPLACE_INTERVAL_MS`) but replace it at once.
    await persist(alice, new Date(NOW - 2 * 60 * 60 * 1000).toISOString());

    const handshakeStarted = () => {
      throw new Error("the send started a handshake over a stored session");
    };
    const deps: EncryptDirectMessageDeps = {
      prekeyBundle: { kind: "rpc", fetch: handshakeStarted } as never,
      sessions: store,
      sessionsVia: "fresh",
      domain: "msg",
      selfDeviceId: "alice-device",
      selfIdentity: { secret: new Uint8Array(32), public: new Uint8Array(32) },
      selfCredential: async () => handshakeStarted(),
      installSalt: new Uint8Array(16),
      freshRatchetKeys: () => handshakeStarted(),
      freshRatchetKeysS2: suite2Draw.suite2,
      freshEphemeralKeys: () => handshakeStarted(),
      freshOuterSealKeys: () => handshakeStarted(),
      serverTime: { nowMs: () => NOW },
      servedSignedPrekeyId: async () => handshakeStarted(),
    };
    const result = await encryptDirectMessage(
      {
        plaintext: enc.encode("on the stored session"),
        targets: [
          {
            userId: PEER,
            deviceId: DEVICE,
            accountPublicKey: new Uint8Array(32),
            roster: {} as SignedRoster,
          },
        ],
        nowIso: new Date(NOW).toISOString(),
        nowMs: NOW,
      },
      deps,
    );
    // MUTATION: the dispatch removed — the row reads as unreadable and this send
    // re-handshakes under suite 1 (`selfCredential` throws above).
    expect(result.refused).toEqual([]);
    expect(result.timing).toMatchObject({ handshakes: 0, ratchets: 1 });
    const envelope = result.envelopes.get(DEVICE)!;
    expect(envelopeKind(envelope)).toBe(ENVELOPE_RATCHET);
    const sent = asSuite2(result.sessions[0].state);
    expect(sent.totalSent).toBe(1);
    expect(result.sessions[0].expected).toEqual({ version: expect.any(Number) });

    // The peer opens it with its own suite-2 session.
    expect(readS2(bob, decodeRatchetEnvelope(envelope), NOW).text).toBe("on the stored session");

    // And the stepped state is stored as version 6 again, against the version read.
    await db.runInTransaction(async (tx: Tx) => {
      await store.sealInto(tx, {
        peerUserId: PEER,
        peerDeviceId: DEVICE,
        state: sent,
        nowIso: new Date(NOW).toISOString(),
        write: { kind: "send", expected: result.sessions[0].expected },
      });
    });
    expect(asSuite2(await store.load(PEER, DEVICE, "fresh")).totalSent).toBe(1);
    expect(calledUnreadable()).toBe(false);
  });

  it("opens what the peer sealed on it, through the receive path", async () => {
    const { alice, bob } = suite2Pair();
    // This device is the responder; the peer (the initiator) writes first.
    await persist(bob, new Date(NOW).toISOString(), "alice-device");
    const sent = sayS2(alice, "to the stored responder", NOW);

    const refuseDeps = () => {
      throw new Error("not reached on a ratchet envelope");
    };
    const deps = {
      sessions: store,
      authenticateInitiator: refuseDeps,
      judgeSendingDevice: async () => ({ ok: true }) as const,
      prekeySecrets: {} as never,
      selfDeviceId: DEVICE,
      wrapKey: await getWrapKey(ROOT_ID),
      installSalt: new Uint8Array(16),
      domain: "msg",
    } as unknown as DecryptDirectMessageDeps;
    const opened = await openDirectEnvelope(
      encodeRatchetEnvelope(sent.message),
      { senderUserId: PEER, nowMs: NOW, via: "fresh" },
      deps,
    );
    // MUTATION: the dispatch removed — `loadSession` answers null, `no-session`.
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(dec.decode(opened.plaintext)).toBe("to the stored responder");
    expect(isSessionS2(opened.session.state)).toBe(true);
    expect(opened.session.target).toMatchObject({ kind: "receive" });
    expect(calledUnreadable()).toBe(false);
  });

  it("still calls a row of a version neither suite knows unreadable", async () => {
    const { alice } = suite2Pair();
    await persist(alice, new Date(NOW).toISOString());
    const wrapKey = await getWrapKey(ROOT_ID);
    const blob = JSON.stringify({ ...JSON.parse(serializeAnySession(alice)), version: 7 });
    await db.execute(
      `UPDATE ratchet_sessions SET sealed_state = ? WHERE peer_user_id = ? AND peer_device_id = ?`,
      [sealSessionState(blob, wrapKey), PEER, DEVICE],
    );
    const loaded = await store.loadVersioned(PEER, DEVICE, "fresh");
    expect(loaded?.state).toBeNull();
    expect(calledUnreadable()).toBe(true);
  });
});
