/**
 * A direct message, end to end, through the v2 stack.
 *
 * Every piece below has its own unit tests. This is the first time they run as
 * one thing: Alice fetches a bundle she has never seen, verifies it against a
 * roster, derives a root, builds a session, encrypts, seals a bootstrap
 * envelope — and Bob, holding only his own private halves and a database,
 * arrives at the same plaintext and a session of his own.
 *
 * It is also the test that would have caught every integration mistake the
 * unit tests structurally cannot: a responder whose first ratchet key is not
 * the key the sender encapsulated to, header keys derived on the wrong side,
 * an envelope kind read from the wrong byte, a session stored under one device
 * id and looked up under another. Those only appear when both halves run.
 *
 * Every build accepts {2} after the cut, so the sessions here are suite 2. The sizes
 * of suite 1's envelopes (still a known session suite) are measured under a MIXED
 * REGISTRY (`buildAccepts`: `ACCEPTED_SESSION_SUITE_BITS` read through a getter, put back to
 * the production set before each case).
 */
jest.mock("@/data/crypto/v2/cipherSuite", () => {
  const actual = jest.requireActual("@/data/crypto/v2/cipherSuite");
  const accepted = { bits: actual.ACCEPTED_SESSION_SUITE_BITS as number };
  return {
    ...actual,
    __esModule: true,
    __accepted: accepted,
    __production: actual.ACCEPTED_SESSION_SUITE_BITS,
    get ACCEPTED_SESSION_SUITE_BITS() {
      return accepted.bits;
    },
    get ACCEPTED_SESSION_SUITES() {
      return actual.sessionSuitesOf(accepted.bits);
    },
  };
});

import { heldSendLanes } from "@/data/crypto/v2/sessionSendLane";
import * as cipherSuite from "@/data/crypto/v2/cipherSuite";
import { rpcPrekeyBundle } from "@/core/use-cases/session/establishSession";
import {
  decryptDirectMessage,
  directPayloadV5,
  parseDirectPayload,
} from "../helpers/directPayload";
import * as SecureStore from "expo-secure-store";

import {
  encryptDirectMessage,
  SPK_CHECK_INTERVAL_MS,
  UNANSWERED_SESSION_MAX_AGE_MS,
  UNREADABLE_REPLACE_INTERVAL_MS,
} from "@/core/use-cases/messages/encryptDirectMessage";
import { openDirectEnvelope } from "@/core/use-cases/messages/decryptDirectMessage";
import type { SignedRoster } from "@/data/crypto/v2/roster";
import type { SignedPrekeyOpening } from "@/data/repositories/DevicePrekeySecretRepository";
import { signDeviceCredential, type SignedDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import { encodeCredential } from "@/data/crypto/v2/credentialWire";
import { verifyDeviceCredential } from "@/data/crypto/v2/prekeyBundle";
import {
  decodeConfirmEnvelope,
  decodeHandshakeEnvelope,
  decodeRatchetEnvelope,
  encodeConfirmEnvelope,
  encodeHandshakeEnvelope,
  encodeRatchetEnvelope,
  ENVELOPE_CONFIRM,
  ENVELOPE_HANDSHAKE,
  ENVELOPE_RATCHET,
} from "@/data/crypto/v2/directEnvelope";
import { RatchetSessionStore } from "@/data/crypto/v2/ratchetSessionStore";
import { RatchetSessionRepository } from "@/data/repositories/RatchetSessionRepository";
import { SuiteFloorRepository } from "@/data/repositories/SuiteFloorRepository";
import type { RowExpectation } from "@/data/repositories/ConcurrentStateWrite";
import { SessionBatch, type ReceiveTarget } from "@/data/crypto/v2/sessionBatch";
import { getWrapKey, sealSessionState } from "@/data/crypto/v2/secretStore";
import type { ServedSignedPrekey } from "@/core/use-cases/session/establishSession";
import { deriveInstallSalt } from "@/data/crypto/v2/installSalt";
import { decodeMessageBody, encodeMessageBody } from "@/data/crypto/v2/messageBody";
import { __resetSendHighwaterCache } from "@/data/crypto/v2/sendHighwater";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { freshRatchetKeysS2 } from "@/infrastructure/crypto/freshKeys";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { prepareSessionConfirm } from "@/core/use-cases/session/sessionConfirm";
import {
  LABEL_SENDER_KEY_DISTRIBUTION,
  LABEL_SESSION_CONFIRM,
  sealLabelled,
} from "@/data/crypto/v2/boundPlaintext";
import { SEALED_HEADER_BYTES } from "@/data/crypto/v2/ratchetHeader";
import { encodeDistribution } from "@/data/crypto/v2/senderKeyDistribution";
import { sealConfirmation } from "@/data/crypto/v2/pqxdh";
import {
  LARGEST_ENVELOPE,
  MAX_CONTROL_ENVELOPE_BASE64,
  WIRE_AEAD_OVERHEAD_BYTES,
  WIRE_CONTROL_BYTES,
  WIRE_ENVELOPE_FRAMING_BYTES,
  WIRE_SEALED_CONFIRMATION_BYTES,
  WIRE_SEALED_HANDSHAKE_BYTES,
  WIRE_SEALED_HEADER_BYTES,
} from "@/data/crypto/v2/wireSizes.gen";
import { archiveKeyId } from "@/data/crypto/v2/archiveKey";
import { answerArchiveWants } from "@/core/use-cases/archive/answerArchiveWants";
import type { Tx } from "@/infrastructure/db";

import { directOpenState } from "@/core/use-cases/messages/openVerdict";
import { retryClassOf } from "@/core/use-cases/messages/retryClass";
import { shutFlagsFor } from "@/presentation/hooks/shutFlags";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { MALFORMED_LAYOUTS, resealed } from "../helpers/malformedHeader";
import { next } from "../helpers/rosterChain";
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

const NOW_ISO = "2026-09-20T12:00:00.000Z";
/** The ratchet carries bytes; these tests speak in text. */
const utf8 = (text: string) => new TextEncoder().encode(text);
/** The same instant as `NOW_ISO` — one clock, not two that disagree by a year. */
const NOW_MS = Date.parse(NOW_ISO);
/** Server time for judging lapse: inside every fixture's window. */
const SERVER_TIME: { nowMs: () => number } = { nowMs: () => Date.parse(NOW_ISO) };
/** The signed prekey the server serves for Bob's device — the one his bundle names. */
let servedSpkId = "spk-1";
/** Set to make the check answer something other than the served key. */
let servedOutcome: ServedSignedPrekey | null = null;
const servedSignedPrekeyId = async (): Promise<ServedSignedPrekey> =>
  servedOutcome ?? { kind: "served", spkId: servedSpkId };

beforeAll(() => runRngHealthCheck());

/** The devices a store holds any session with — active or retained. */
async function devicesOf(store: RatchetSessionStore, peerUserId: string): Promise<string[]> {
  const refs = await store.sessionsForPeer(peerUserId, "fresh");
  return [...new Set(refs.map(r => r.deviceId))];
}

/** One device: its database, its session store, its sealed prekeys. */
async function device(p: Party, rootId: string) {
  const fixture: LocalDbFixture = await makeLocalDb();
  const wrapKey = await getWrapKey(rootId);
  const store = new RatchetSessionStore(
    new RatchetSessionRepository(fixture.db as never),
    rootId,
    new SuiteFloorRepository(fixture.db as never),
  );
  return {
    fixture,
    wrapKey,
    store,
    installSalt: deriveInstallSalt(wrapKey),
    prekeys: prekeyStore(p, wrapKey),
    /**
     * Persist what a send or a receive produced, the way a use case must: a
     * send steps the active session as it loaded it; a receive saves the
     * session that opened it (or the one its handshake made) and answers on it
     * from then on.
     */
    async persist(
      sessions: {
        peerUserId: string;
        peerDeviceId: string;
        state: never;
        expected?: RowExpectation;
        target?: ReceiveTarget;
        handshakes?: { spkId: string; sessionId: string; handshakeId: string | null }[];
      }[],
    ) {
      const pending: { raise(): Promise<void> }[] = [];
      await fixture.db.runInTransaction(async (tx: Tx) => {
        for (const s of sessions) {
          const sessionId = (s.state as { sessionId: string }).sessionId;
          pending.push(
            await store.sealInto(tx, {
              peerUserId: s.peerUserId,
              peerDeviceId: s.peerDeviceId,
              state: s.state,
              nowIso: NOW_ISO,
              write: s.target
                ? s.target.kind === "handshake"
                  ? { kind: "handshake", activate: true }
                  : { kind: "receive", sessionId, version: s.target.version, activate: true }
                : { kind: "send", expected: s.expected ?? "absent" },
              // As production: a received handshake is recorded with its session.
              handshakes: s.handshakes ?? [],
            }),
          );
        }
      });
      for (const p2 of pending) await p2.raise();
    },
  };
}

const registry = cipherSuite as unknown as {
  __accepted: { bits: number };
  __production: number;
};

describe("a direct message from one device to another", () => {
  let alice: Party;
  let bob: Party;
  let aliceDevice: Awaited<ReturnType<typeof device>>;
  let bobDevice: Awaited<ReturnType<typeof device>>;
  const keys = freshKeys();

  beforeEach(async () => {
    registry.__accepted.bits = registry.__production;
    (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
    // The anchors outlive the database on purpose, so a suite that
    // hands each test a fresh database has to retire them too — otherwise the
    // previous test's high-water stands above the new session's zero and the
    // rollback guard fires on a session that never sent anything.
    __resetSendHighwaterCache();
    alice = party(ALICE, ALICE_DEVICE, 0x10);
    bob = party(BOB, BOB_DEVICE, 0x40);
    aliceDevice = await device(alice, "alice-root");
    bobDevice = await device(bob, "bob-root");
  });

  afterEach(async () => {
    await aliceDevice.fixture.close();
    await bobDevice.fixture.close();
  });

  /** Alice's side of a send: fan out, then commit what it produced. */
  async function aliceSends(
    text: string | Uint8Array | ((suite: number) => Uint8Array),
    withOneTimePrekey = true,
    atMs = NOW_MS,
    replaceSessionsWith?: ReadonlySet<string>,
  ) {
    const rpc = { invoke: jest.fn().mockResolvedValue(bob.bundle(withOneTimePrekey)) };
    const result = await encryptDirectMessage(
      {
        plaintext: typeof text === "string" ? utf8(text) : text,
        targets: [
          {
            userId: BOB,
            deviceId: BOB_DEVICE,
            accountPublicKey: bob.account.publicKey,
            roster: bob.roster(),
          },
        ],
        nowIso: new Date(atMs).toISOString(),
        nowMs: atMs,
        replaceSessionsWith,
      },
      {
        prekeyBundle: rpcPrekeyBundle(rpc),
        sessionsVia: "fresh",
        sessions: aliceDevice.store,
        selfDeviceId: ALICE_DEVICE,
        selfIdentity: {
          secret: alice.identity.secretKey,
          public: alice.identity.publicKey,
        },
        selfCredential: async () => encodeCredential(alice.signedCredential),
        installSalt: aliceDevice.installSalt,
        freshRatchetKeys: keys.ratchet,
        freshRatchetKeysS2,
        freshEphemeralKeys: keys.ephemeral,
        freshOuterSealKeys: keys.outer,
        serverTime: SERVER_TIME,
        servedSignedPrekeyId,
        domain: "msg",
      },
    );
    await aliceDevice.persist(result.sessions as never);
    // A send every device refused has no payload (the encoder refuses one
    // addressed to nobody); the result still says why.
    const payload =
      result.envelopes.size > 0 ? directPayloadV5({ envelopes: result.envelopes }) : "";
    return { result, rpc, payload };
  }

  async function bobReads(payload: string) {
    const result = await decryptDirectMessage(
      { payload, senderUserId: ALICE, nowMs: NOW_MS, via: "fresh" },
      {
        sessions: bobDevice.store,
        prekeySecrets: bobDevice.prekeys,
        selfDeviceId: BOB_DEVICE,
        wrapKey: bobDevice.wrapKey,
        installSalt: bobDevice.installSalt,
        domain: "msg",
        authenticateInitiator: judge,
        judgeSendingDevice: judgeDevice,
      },
    );
    if (result.ok) {
      await bobDevice.persist([result.session] as never);
      if (result.consumedOneTimePrekeyId) {
        bobDevice.prekeys.consume(result.consumedOneTimePrekeyId);
      }
    }
    return result;
  }

  async function bobReplies(text: string) {
    const rpc = { invoke: jest.fn() };
    const result = await encryptDirectMessage(
      {
        plaintext: utf8(text),
        targets: [
          {
            userId: ALICE,
            deviceId: ALICE_DEVICE,
            accountPublicKey: alice.account.publicKey,
            roster: alice.roster(),
          },
        ],
        nowIso: NOW_ISO,
        nowMs: NOW_MS,
      },
      {
        prekeyBundle: rpcPrekeyBundle(rpc),
        sessionsVia: "fresh",
        sessions: bobDevice.store,
        selfDeviceId: BOB_DEVICE,
        selfIdentity: { secret: bob.identity.secretKey, public: bob.identity.publicKey },
        selfCredential: async () => encodeCredential(bob.signedCredential),
        installSalt: bobDevice.installSalt,
        freshRatchetKeys: keys.ratchet,
        freshRatchetKeysS2,
        freshEphemeralKeys: keys.ephemeral,
        freshOuterSealKeys: keys.outer,
        serverTime: SERVER_TIME,
        servedSignedPrekeyId,
        domain: "msg",
      },
    );
    await bobDevice.persist(result.sessions as never);
    return { result, rpc, payload: directPayloadV5({ envelopes: result.envelopes }) };
  }

  async function aliceReads(payload: string) {
    const result = await decryptDirectMessage(
      { payload, senderUserId: BOB, nowMs: NOW_MS, via: "fresh" },
      {
        sessions: aliceDevice.store,
        prekeySecrets: aliceDevice.prekeys,
        selfDeviceId: ALICE_DEVICE,
        wrapKey: aliceDevice.wrapKey,
        installSalt: aliceDevice.installSalt,
        domain: "msg",
        authenticateInitiator: judge,
        judgeSendingDevice: judgeDevice,
      },
    );
    if (result.ok) await aliceDevice.persist([result.session] as never);
    return result;
  }

  /**
   * THE FACTS THE LIMITS ARE DERIVED FROM, HELD TO REAL ENVELOPES
   * (`src/data/crypto/v2/wireSizes.json`, `scripts/wire-sizes-codegen.mjs`).
   *
   * The mailbox's bound (`device-mail-send`) and the number of envelopes a
   * fan-out call carries (`senderkey.distribute`, `archivekey.distribute`) are
   * arithmetic over the sizes of the pieces of the largest envelope: a handshake
   * in front of a ratchet message at the control size. Those pieces are measured
   * here on a real first message to a device with no session, and the ids that
   * the fixtures keep short are brought to the lengths production gives them: a
   * device id up to 64 characters (`oh.IsDeviceID`), a prekey id `spk-`/`opk-` and
   * 32 hex digits (`newPrekeyId`). Each of those appears exactly once in the
   * sealed handshake, so the difference is added byte for byte.
   */
  describe("the sizes the limits are derived from", () => {
    const U32_MAX = 4_294_967_295;
    const MAX_DEVICE_ID = 64;
    const PREKEY_ID = "spk-".length + 32;

    /**
     * The largest control envelope, a first message to a device with no session, under
     * `suite`: suite 2 as every build selects it; suite 1 under a mixed registry (a build
     * of {1, 2} meeting a prekey that advertises {1}), its facts still the limits'.
     */
    async function largestControlEnvelope(suite: 1 | 2) {
      if (suite === 1) {
        registry.__accepted.bits = 0b11;
        bob.signedPrekey.sessionSuites = 0b01;
      }
      const worst = (sealedIn: number) =>
        sealLabelled(
          LABEL_SENDER_KEY_DISTRIBUTION,
          encodeDistribution({
            groupId: ALICE,
            epoch: U32_MAX,
            senderUserId: ALICE,
            senderDeviceId: "d".repeat(MAX_DEVICE_ID),
            chainKey: new Uint8Array(32).fill(1),
            signingPublicKey: new Uint8Array(32).fill(2),
            messageNumber: U32_MAX,
            groupStateHash: new Uint8Array(32).fill(3),
          }),
          sealedIn,
        );
      expect(worst(suite).length).toBe(WIRE_CONTROL_BYTES[suite]);
      const sent = await aliceSends(worst);
      expect(sent.result.sessions[0].state.suite).toBe(suite);
      const envelope = [...sent.result.envelopes.values()][0];
      expect(envelope[0]).toBe(ENVELOPE_HANDSHAKE);
      return { envelope, ...decodeHandshakeEnvelope(envelope) };
    }

    /** What production's longer ids add to the fixture's shorter ones. */
    const idGrowth =
      MAX_DEVICE_ID -
      ALICE_DEVICE.length +
      (PREKEY_ID - "spk-1".length) +
      (PREKEY_ID - "opk-1".length);

    it.each([1, 2] as const)(
      "a ratchet message is the framing, the sealed header, the control size and the AEAD's tag (suite %i)",
      async suite => {
        const { ratchetEnvelope } = await largestControlEnvelope(suite);
        // MUTATION: a fact that is not the real size — the bound derived from it
        // refuses envelopes that exist, or lets through calls the database refuses.
        expect(ratchetEnvelope.length).toBe(
          WIRE_ENVELOPE_FRAMING_BYTES +
            WIRE_SEALED_HEADER_BYTES[suite] +
            WIRE_CONTROL_BYTES[suite] +
            WIRE_AEAD_OVERHEAD_BYTES,
        );
      },
    );

    it("suite 1's sealed header fact is the ratchet header's own size", () => {
      expect(WIRE_SEALED_HEADER_BYTES[1]).toBe(SEALED_HEADER_BYTES);
    });

    it.each([1, 2] as const)(
      "the sealed handshake is the size the facts say, at production's id lengths (suite %i)",
      async suite => {
        const { sealedHandshake } = await largestControlEnvelope(suite);
        expect(sealedHandshake.length + idGrowth).toBe(WIRE_SEALED_HANDSHAKE_BYTES[suite]);
      },
    );

    it("the sealed confirmation is the size the facts say", () => {
      expect(sealConfirmation(new Uint8Array(32), new Uint8Array(32)).length).toBe(
        WIRE_SEALED_CONFIRMATION_BYTES,
      );
    });

    it("the largest envelope of any suite (suite 1's), as base64, is what the mailbox counts", async () => {
      const { envelope } = await largestControlEnvelope(1);
      const grown = envelope.length + idGrowth;
      expect(grown).toBe(LARGEST_ENVELOPE);
      expect(4 * Math.ceil(grown / 3)).toBe(MAX_CONTROL_ENVELOPE_BASE64);
    });

    it("suite 2's largest envelope is within that bound", async () => {
      const { envelope } = await largestControlEnvelope(2);
      expect(envelope.length + idGrowth).toBe(
        WIRE_ENVELOPE_FRAMING_BYTES +
          WIRE_SEALED_HANDSHAKE_BYTES[2] +
          WIRE_ENVELOPE_FRAMING_BYTES +
          WIRE_SEALED_HEADER_BYTES[2] +
          WIRE_CONTROL_BYTES[2] +
          WIRE_AEAD_OVERHEAD_BYTES,
      );
      expect(envelope.length + idGrowth).toBeLessThan(LARGEST_ENVELOPE);
    });

    it("a session confirmation envelope is smaller than the largest", () => {
      const confirm =
        WIRE_ENVELOPE_FRAMING_BYTES +
        WIRE_SEALED_CONFIRMATION_BYTES +
        (WIRE_ENVELOPE_FRAMING_BYTES +
          WIRE_SEALED_HEADER_BYTES[1] +
          WIRE_CONTROL_BYTES[1] +
          WIRE_AEAD_OVERHEAD_BYTES);
      expect(confirm).toBeLessThan(LARGEST_ENVELOPE);
    });
  });

  it("reaches a device whose renewal our copy of the roster predates — the same keys, no second look", async () => {
    // Our copy of Bob's roster lists his device under the window before a
    // renewal; the served credential is the renewed one. The keys are the
    // same, so it is the same device.
    // MUTATION: matching on the credential hash refuses it as a mismatch.
    const fresh = bob.roster();
    const stale = {
      ...fresh,
      devices: fresh.devices.map(d =>
        d.deviceId === BOB_DEVICE
          ? {
              ...d,
              credHash: new Uint8Array(32).fill(0x5e),
              credExpiresAt: "2026-11-30T00:00:00.000Z",
            }
          : d,
      ),
    };
    const rpc = { invoke: jest.fn().mockResolvedValue(bob.bundle(true)) };
    const result = await encryptDirectMessage(
      {
        plaintext: utf8("renewed since"),
        targets: [
          {
            userId: BOB,
            deviceId: BOB_DEVICE,
            accountPublicKey: bob.account.publicKey,
            roster: stale,
          },
        ],
        nowIso: NOW_ISO,
        nowMs: NOW_MS,
      },
      {
        prekeyBundle: rpcPrekeyBundle(rpc),
        sessionsVia: "fresh",
        sessions: aliceDevice.store,
        selfDeviceId: ALICE_DEVICE,
        selfIdentity: { secret: alice.identity.secretKey, public: alice.identity.publicKey },
        selfCredential: async () => encodeCredential(alice.signedCredential),
        installSalt: aliceDevice.installSalt,
        freshRatchetKeys: keys.ratchet,
        freshRatchetKeysS2,
        freshEphemeralKeys: keys.ephemeral,
        freshOuterSealKeys: keys.outer,
        serverTime: SERVER_TIME,
        servedSignedPrekeyId,
        domain: "msg",
      },
    );
    expect(rpc.invoke).toHaveBeenCalledTimes(1);
    expect(result.refused).toEqual([]);
    expect([...result.envelopes.keys()]).toEqual([BOB_DEVICE]);
  });

  it("refuses for good a bundle under other keys than the roster lists", async () => {
    // Other keys under Bob's device id: another device, whatever a refresh
    // says — no renewal produces it.
    const fresh = bob.roster();
    const stale = {
      ...fresh,
      devices: fresh.devices.map(d =>
        d.deviceId === BOB_DEVICE ? { ...d, keysHash: new Uint8Array(32).fill(0x5e) } : d,
      ),
    };
    const rpc = { invoke: jest.fn().mockResolvedValue(bob.bundle(true)) };
    const result = await encryptDirectMessage(
      {
        plaintext: utf8("other keys"),
        targets: [
          {
            userId: BOB,
            deviceId: BOB_DEVICE,
            accountPublicKey: bob.account.publicKey,
            roster: stale,
          },
        ],
        nowIso: NOW_ISO,
        nowMs: NOW_MS,
      },
      {
        prekeyBundle: rpcPrekeyBundle(rpc),
        sessionsVia: "fresh",
        sessions: aliceDevice.store,
        selfDeviceId: ALICE_DEVICE,
        selfIdentity: { secret: alice.identity.secretKey, public: alice.identity.publicKey },
        selfCredential: async () => encodeCredential(alice.signedCredential),
        installSalt: aliceDevice.installSalt,
        freshRatchetKeys: keys.ratchet,
        freshRatchetKeysS2,
        freshEphemeralKeys: keys.ephemeral,
        freshOuterSealKeys: keys.outer,
        serverTime: SERVER_TIME,
        servedSignedPrekeyId,
        domain: "msg",
      },
    );
    expect(rpc.invoke).toHaveBeenCalledTimes(1);
    expect(result.refused).toMatchObject([{ deviceId: BOB_DEVICE, reason: "credential-mismatch" }]);
  });

  it("arrives, on a first contact that had no session at all", async () => {
    const { payload } = await aliceSends("hello, this is the first one");

    const read = await bobReads(payload);
    expect(read).toMatchObject({ ok: true, plaintext: utf8("hello, this is the first one") });
    if (!read.ok) return;

    // The recipient knows WHICH device wrote it, cryptographically.
    expect(read.senderDeviceId).toBe(ALICE_DEVICE);
    // The handshake's one-time prekey is spent, and the caller is told so.
    expect(read.consumedOneTimePrekeyId).toBe("opk-1");
  });

  it("hands the plaintext the suite of each session it is sealed in, and the open names it", async () => {
    // The labelled plaintext of an envelope names its session's suite: the use case
    // asks the sealer for it per session — the new handshake's selected suite, then
    // the stored session's.
    const asked: number[] = [];
    const say = (text: string) => (suite: number) => {
      asked.push(suite);
      return utf8(`${text}@${suite}`);
    };
    const first = await bobReads((await aliceSends(say("one"))).payload);
    const second = await bobReads((await aliceSends(say("two"))).payload);
    // MUTATION: the resolver called with a constant — a suite-2 session's plaintext names 1.
    expect(asked).toEqual([2, 2]);
    // MUTATION: the open not naming its session's suite — the reader has nothing to compare.
    expect(first).toMatchObject({ ok: true, suite: 2, plaintext: utf8("one@2") });
    expect(second).toMatchObject({ ok: true, suite: 2, plaintext: utf8("two@2") });
  });

  it("proves it reached the same root on its first message back", async () => {
    await bobReads((await aliceSends("one")).payload);

    const reply = await bobReplies("two");
    // The confirmation rides on the replies until Alice is seen to have read
    // one — "three" below comes on the chain she turned to after reading it.
    const first = parseDirectPayload(reply.payload).envelopes.get(ALICE_DEVICE)!;
    expect(first[0]).toBe(ENVELOPE_CONFIRM);
    expect(await aliceReads(reply.payload)).toMatchObject({ ok: true, plaintext: utf8("two") });

    await bobReads((await aliceSends("three")).payload);
    const second = await bobReplies("four");
    expect(parseDirectPayload(second.payload).envelopes.get(ALICE_DEVICE)![0]).toBe(
      ENVELOPE_RATCHET,
    );
    expect(await aliceReads(second.payload)).toMatchObject({ ok: true, plaintext: utf8("four") });
  });

  it("keeps both sessions when the two devices start one each at the same moment", async () => {
    // Seen on phones: a restored phone and its sibling each sealed
    // to the other before either had read the other's handshake. Each then
    // took in the other's handshake — which REPLACED its own session — so each
    // held only the session the other started while the other kept writing
    // under the one just thrown away: "none of 1 sessions recognised it", on
    // every message, for good.
    const bobStarts = async (text: string) => {
      const result = await encryptDirectMessage(
        {
          plaintext: utf8(text),
          targets: [
            {
              userId: ALICE,
              deviceId: ALICE_DEVICE,
              accountPublicKey: alice.account.publicKey,
              roster: alice.roster(),
            },
          ],
          nowIso: NOW_ISO,
          nowMs: NOW_MS,
        },
        {
          prekeyBundle: rpcPrekeyBundle({ invoke: jest.fn().mockResolvedValue(alice.bundle()) }),
          sessionsVia: "fresh",
          sessions: bobDevice.store,
          selfDeviceId: BOB_DEVICE,
          selfIdentity: { secret: bob.identity.secretKey, public: bob.identity.publicKey },
          selfCredential: async () => encodeCredential(bob.signedCredential),
          installSalt: bobDevice.installSalt,
          servedSignedPrekeyId,
          freshRatchetKeys: keys.ratchet,
          freshRatchetKeysS2,
          freshEphemeralKeys: keys.ephemeral,
          freshOuterSealKeys: keys.outer,
          serverTime: SERVER_TIME,
          domain: "msg",
        },
      );
      await bobDevice.persist(result.sessions as never);
      return directPayloadV5({ envelopes: result.envelopes });
    };

    // Both start before either reads.
    const started = await aliceSends("a1");
    const a1 = started.payload;
    const aliceStarted = (started.result.sessions[0].state as { sessionId: string }).sessionId;
    const b1 = await bobStarts("b1");

    // Each takes in the other's handshake.
    expect(await bobReads(a1)).toMatchObject({ ok: true, plaintext: utf8("a1") });
    // Bob answers on the session Alice started — in flight while Alice is
    // still to read his own handshake.
    const b2 = (await bobReplies("b2")).payload;
    expect(await aliceReads(b1)).toMatchObject({ ok: true, plaintext: utf8("b1") });
    // Alice answers on the session Bob started, which Bob no longer sends on.
    const a2 = (await aliceSends("a2")).payload;

    // Everything opens, in both directions, whatever session it was sealed on.
    expect(await aliceReads(b2)).toMatchObject({ ok: true, plaintext: utf8("b2") });
    // b2 came in on the session Alice started — retained since Bob's handshake
    // arrived — and a message on a retained session makes it the one Alice
    // answers on again: the session the peer last wrote on.
    const aliceActive = await aliceDevice.store.loadVersioned(BOB, BOB_DEVICE, "fresh");
    expect(aliceActive!.state!.sessionId).toBe(aliceStarted);
    expect(await bobReads(a2)).toMatchObject({ ok: true, plaintext: utf8("a2") });

    // And the conversation goes on from there.
    const b3 = (await bobReplies("b3")).payload;
    expect(await aliceReads(b3)).toMatchObject({ ok: true, plaintext: utf8("b3") });
    const a3 = (await aliceSends("a3")).payload;
    expect(await bobReads(a3)).toMatchObject({ ok: true, plaintext: utf8("a3") });

    // One device each, several sessions with it — none lost.
    expect(await devicesOf(bobDevice.store, ALICE)).toEqual([ALICE_DEVICE]);
    expect((await bobDevice.store.sessionsForPeer(ALICE, "fresh")).length).toBe(2);
  });

  it("answers a first message for a session it already holds as a replay, without failing the batch", async () => {
    const { payload } = await aliceSends("one", false);
    expect(await bobReads(payload)).toMatchObject({ ok: true, plaintext: utf8("one") });

    // Delivered again: routed by its handshake to the session it made, where its message key is already spent.
    expect(await bobReads(payload)).toMatchObject({
      ok: false,
      reason: "ratchet-refused",
      detail: "replayed",
    });

    // A session stored before handshakes had ids (0112) and before answers
    // were recorded (0064): nothing routes it and no record names it, but the
    // session is there. Left to the save, the repeat failed on the row already
    // held and aborted the sync batch on every retry.
    await bobDevice.fixture.db.execute(`UPDATE ratchet_sessions SET handshake_id = NULL`);
    await bobDevice.fixture.db.execute(`DELETE FROM answered_handshakes`);
    expect(await bobReads(payload)).toMatchObject({
      ok: false,
      reason: "handshake-replayed",
    });
  });

  it("still owes the proof after reading a second message first", async () => {
    // The device case my first test could not reach: the responder READS
    // before it answers. Its confirmation seal is held for its own outgoing
    // proof, so a receive must not clear it — or the reply goes out
    // unconfirmed and the initiator correctly refuses a session that is fine.
    await bobReads((await aliceSends("one")).payload);
    await bobReads((await aliceSends("two")).payload);

    const reply = await bobReplies("now I answer");
    expect(parseDirectPayload(reply.payload).envelopes.get(ALICE_DEVICE)![0]).toBe(
      ENVELOPE_CONFIRM,
    );
    expect(await aliceReads(reply.payload)).toMatchObject({
      ok: true,
      plaintext: utf8("now I answer"),
    });
  });

  it("keeps proving until the initiator has read a reply, so a lost one costs nothing", async () => {
    // The callee's first frame was published while the
    // caller's socket was down. Paid on that frame alone, the proof was lost
    // with it, the next frame arrived without one, and the caller dropped the
    // session — the call could never connect.
    await bobReads((await aliceSends("one")).payload);
    const lost = await bobReplies("two — never arrives in time");
    const next = await bobReplies("three");

    expect(parseDirectPayload(next.payload).envelopes.get(ALICE_DEVICE)![0]).toBe(ENVELOPE_CONFIRM);
    expect(await aliceReads(next.payload)).toMatchObject({ ok: true, plaintext: utf8("three") });
    // The late one still opens: its proof is simply no longer needed.
    expect(await aliceReads(lost.payload)).toMatchObject({
      ok: true,
      plaintext: utf8("two — never arrives in time"),
    });
  });

  it("is not settled by a message the initiator sent before reading a reply", async () => {
    await bobReads((await aliceSends("one")).payload);
    await bobReplies("two"); // not read by Alice yet
    // Still on Alice's first chain: it says nothing about whether she read Bob.
    await bobReads((await aliceSends("one again")).payload);

    const reply = await bobReplies("three");
    expect(parseDirectPayload(reply.payload).envelopes.get(ALICE_DEVICE)![0]).toBe(
      ENVELOPE_CONFIRM,
    );
    expect(await aliceReads(reply.payload)).toMatchObject({ ok: true, plaintext: utf8("three") });
  });

  it("refuses a first reply that arrives without the proof", async () => {
    await bobReads((await aliceSends("one")).payload);
    const reply = await bobReplies("two");

    // An attacker strips the confirmation and forwards the ratchet message it
    // was wrapped around. Without the check that would simply decrypt.
    const envelopes = parseDirectPayload(reply.payload).envelopes;
    const stripped = decodeConfirmEnvelope(envelopes.get(ALICE_DEVICE)!).ratchetEnvelope;
    envelopes.set(ALICE_DEVICE, stripped);

    expect(await aliceReads(directPayloadV5({ envelopes }))).toMatchObject({
      ok: false,
      reason: "key-confirmation-failed",
    });
  });

  it("refuses a confirmation that does not match the root it derived", async () => {
    await bobReads((await aliceSends("one")).payload);
    const reply = await bobReplies("two");

    const envelopes = parseDirectPayload(reply.payload).envelopes;
    const parts = decodeConfirmEnvelope(envelopes.get(ALICE_DEVICE)!);
    const forged = Uint8Array.from(parts.sealedConfirmation);
    forged[forged.length - 1] ^= 0x01;
    envelopes.set(ALICE_DEVICE, encodeConfirmEnvelope(forged, parts.ratchetEnvelope));

    expect(await aliceReads(directPayloadV5({ envelopes }))).toMatchObject({
      ok: false,
      reason: "key-confirmation-failed",
    });
  });

  it("goes back and forth once the session exists", async () => {
    await bobReads((await aliceSends("one")).payload);

    const reply = await bobReplies("two");
    // Bob already has a session, so no bundle is fetched for the reply.
    expect(reply.rpc.invoke).not.toHaveBeenCalled();
    expect(await aliceReads(reply.payload)).toMatchObject({ ok: true, plaintext: utf8("two") });

    const third = await aliceSends("three");
    // Nor does Alice fetch again: the session she stored is the one she uses.
    expect(third.rpc.invoke).not.toHaveBeenCalled();
    expect(await bobReads(third.payload)).toMatchObject({ ok: true, plaintext: utf8("three") });
  });

  it("says which devices it sealed to by handshake and which on a session it held", async () => {
    // A hand-over's sealing took 5–12 s in the iOS
    // background, and nothing told a handshake (a prekey fetch over the
    // network) from a step on a session already held.
    const first = await aliceSends("one");
    expect(first.result.timing).toMatchObject({ handshakes: 1, ratchets: 0 });
    await bobReads(first.payload);

    const second = await aliceSends("two");
    expect(second.result.timing).toMatchObject({ handshakes: 0, ratchets: 1 });
    expect(second.result.timing.handshake_ms).toBe(0);
  });

  it("opens a message once even when it is delivered twice", async () => {
    const { payload } = await aliceSends("delivered on two topics");

    const first = await bobReads(payload);
    expect(first).toMatchObject({ ok: true, plaintext: utf8("delivered on two topics") });
    if (!first.ok) return;
    // The first delivery spent the one-time prekey — that deletion IS the
    // forward-secrecy boundary, so the second delivery cannot repeat the
    // handshake and must never be asked to.
    expect(first.consumedOneTimePrekeyId).toBe("opk-1");
    bobDevice.prekeys.consume(first.consumedOneTimePrekeyId!);

    // `message-create` writes the same payload to the conversation topic and
    // to every participant's feed, so the apply handler sees it twice. What it
    // must NOT do is drive the ratchet again. The handshake routes it to the
    // session it made — no prekey is looked up — and there its
    // message key is spent.
    expect(await bobReads(payload)).toMatchObject({
      ok: false,
      reason: "ratchet-refused",
      detail: "replayed",
    });

    // And the session the first delivery built is untouched and still usable.
    const reply = await bobReplies("still working");
    expect(await aliceReads(reply.payload)).toMatchObject({
      ok: true,
      plaintext: utf8("still working"),
    });
  });

  describe("the handshake rides every message until it is answered", () => {
    it("opens a later message when the first never arrived", async () => {
      // The first message — the one that spends the one-time prekey — is lost.
      await aliceSends("lost on the way");
      const second = await aliceSends("this one arrives");
      expect(parseDirectPayload(second.payload).envelopes.get(BOB_DEVICE)![0]).toBe(
        ENVELOPE_HANDSHAKE,
      );
      // MUTATION: the handshake on the first message alone — "no-session"
      // for this and everything after it, for good.
      expect(await bobReads(second.payload)).toMatchObject({
        ok: true,
        plaintext: utf8("this one arrives"),
      });
    });

    it("opens a second message on the session the first made, its one-time prekey spent", async () => {
      const first = await aliceSends("one");
      const second = await aliceSends("two");
      const opened = await bobReads(first.payload);
      if (!opened.ok) throw new Error(`first did not open: ${opened.reason}`);
      bobDevice.prekeys.consume(opened.consumedOneTimePrekeyId!);

      // MUTATION: no routing by handshake id — the second runs the handshake
      // again and finds the prekey gone.
      expect(await bobReads(second.payload)).toMatchObject({ ok: true, plaintext: utf8("two") });
      // One session, not two.
      expect((await bobDevice.store.sessionsForPeer(ALICE, "fresh")).length).toBe(1);
    });

    it("opens two messages of one handshake in one batch, as one session", async () => {
      const first = await aliceSends("one");
      const second = await aliceSends("two");
      const batch = new SessionBatch(bobDevice.store);
      const deps = {
        sessions: batch,
        prekeySecrets: bobDevice.prekeys,
        selfDeviceId: BOB_DEVICE,
        wrapKey: bobDevice.wrapKey,
        installSalt: bobDevice.installSalt,
        domain: "msg" as const,
        authenticateInitiator: judge,
        judgeSendingDevice: judgeDevice,
      };
      const origin = { senderUserId: ALICE, nowMs: NOW_MS, via: "fresh" as const };
      const a = await decryptDirectMessage({ payload: first.payload, ...origin }, deps);
      if (!a.ok) throw new Error(`first: ${a.reason}`);
      batch.record(a.session);
      bobDevice.prekeys.consume(a.consumedOneTimePrekeyId!);
      // MUTATION: the batch not consulted by handshake id — the second runs
      // the handshake again before the first is stored.
      const b = await decryptDirectMessage({ payload: second.payload, ...origin }, deps);
      expect(b).toMatchObject({ ok: true, plaintext: utf8("two") });
      if (!b.ok) return;
      expect(b.session.handshakes).toEqual([]);
      batch.record(b.session);
      const raise = await bobDevice.fixture.db.runInTransaction(tx =>
        batch.commit(tx, bobDevice.store, NOW_ISO),
      );
      await raise();
      expect((await bobDevice.store.sessionsForPeer(ALICE, "fresh")).length).toBe(1);
    });

    it("stops carrying it once the responder's proof is read", async () => {
      await bobReads((await aliceSends("one")).payload);
      await aliceReads((await bobReplies("answered")).payload);
      // MUTATION: the pending handshake not cleared with the proof — kept in
      // the stored session for its whole life, ready to be carried again.
      const settled = await aliceDevice.store.loadVersioned(BOB, BOB_DEVICE, "fresh");
      expect(settled!.state!.pendingHandshake).toBeNull();
      expect(settled!.state!.expectConfirmation).toBeNull();
      const after = await aliceSends("no handshake now");
      expect(parseDirectPayload(after.payload).envelopes.get(BOB_DEVICE)![0]).toBe(
        ENVELOPE_RATCHET,
      );
      expect(await bobReads(after.payload)).toMatchObject({
        ok: true,
        plaintext: utf8("no handshake now"),
      });
    });

    it("names an evicted session apart from a replay", async () => {
      const first = await aliceSends("one");
      await bobReads(first.payload);
      // The retained-session bounds let it go: retired, then idle past the keep.
      const repo = new RatchetSessionRepository(bobDevice.fixture.db as never);
      await bobDevice.fixture.db.runInTransaction(async tx => {
        await bobDevice.store.retire(ALICE, ALICE_DEVICE, tx);
        await repo.pruneRetainedIdle("2999-01-01T00:00:00.000Z", tx);
      });
      const later = await aliceSends("two");
      // MUTATION: eviction not recorded — an honest message called a replay.
      expect(await bobReads(later.payload)).toMatchObject({ ok: false, reason: "session-evicted" });
    });

    it("never calls a session deleted for another reason evicted", async () => {
      await bobReads((await aliceSends("one")).payload);
      const sessions = await bobDevice.store.sessionsForPeer(ALICE, "fresh");
      // Dropped on purpose (a failed proof, a removed device, a forgotten
      // contact): a retry request must never ask that sender to send again.
      await bobDevice.fixture.db.runInTransaction(tx =>
        bobDevice.store.forget(ALICE, sessions[0].deviceId, sessions[0].sessionId, tx),
      );
      // MUTATION: every delete marked evicted.
      expect(await bobReads((await aliceSends("two")).payload)).toMatchObject({
        ok: false,
        reason: "handshake-replayed",
      });
    });

    it("replaces an active session it cannot read, rather than failing every send", async () => {
      await aliceSends("one");
      // Alice's own session with Bob, unreadable (a
      // fractional time in its state).
      const unreadable = sealSessionState(
        JSON.stringify({ version: 99 }),
        await getWrapKey("alice-root"),
      );
      // Written two hours ago: a row an older build left, not this build's own.
      await aliceDevice.fixture.db.execute(
        `UPDATE ratchet_sessions SET sealed_state = ?, updated_at = ?`,
        [unreadable, new Date(NOW_MS - 2 * UNREADABLE_REPLACE_INTERVAL_MS).toISOString()],
      );
      // MUTATION: the unreadable row read as no session — saved as "absent"
      // against a row that is there, a concurrent write on every attempt.
      const { result } = await aliceSends("two");
      expect(result.refused).toEqual([]);
      expect(result.sessions[0].expected).toEqual({ replaces: expect.any(Number) });
      const active = await aliceDevice.store.loadVersioned(BOB, BOB_DEVICE, "fresh");
      expect(active!.state).not.toBeNull();
    });

    it("replaces an unreadable session this build just wrote at most once an hour", async () => {
      await aliceSends("one");
      const unreadable = sealSessionState(
        JSON.stringify({ version: 99 }),
        await getWrapKey("alice-root"),
      );
      // Written now, by this build, and already unreadable: a serializer bug.
      await aliceDevice.fixture.db.execute(`UPDATE ratchet_sessions SET sealed_state = ?`, [
        unreadable,
      ]);
      // MUTATION: no hold — every send re-handshakes and spends one of Bob's
      // one-time prekeys.
      const held = await aliceSends("two");
      expect(held.result.refused).toEqual([
        { userId: BOB, deviceId: BOB_DEVICE, reason: "session-unreadable" },
      ]);
      expect(held.rpc.invoke).not.toHaveBeenCalled();

      // An hour later on this device's clock — the one the row was written on.
      // MUTATION: aged on the server's clock — a phone whose clock is behind
      // the server's never holds at all.
      const later = await aliceSends("later", true, NOW_MS + UNREADABLE_REPLACE_INTERVAL_MS);
      expect(later.result.refused).toEqual([]);
      expect(later.result.sessions[0].expected).toEqual({ replaces: expect.any(Number) });
    });

    it("names a routed session it cannot read apart from a replay", async () => {
      await bobReads((await aliceSends("one")).payload);
      const unreadable = sealSessionState(
        JSON.stringify({ version: 99 }),
        await getWrapKey("bob-root"),
      );
      await bobDevice.fixture.db.execute(`UPDATE ratchet_sessions SET sealed_state = ?`, [
        unreadable,
      ]);
      // MUTATION: fall through — the answer record calls it a replay, and a
      // key share would be acknowledged away for it.
      expect(await bobReads((await aliceSends("two")).payload)).toMatchObject({
        ok: false,
        reason: "session-unreadable",
      });
    });

    it("refuses a lapsed device found by the signed-prekey check, for that device alone", async () => {
      await aliceSends("one");
      const realNow = SERVER_TIME.nowMs;
      const realServed = servedOutcome;
      servedOutcome = { kind: "expired" };
      SERVER_TIME.nowMs = () => realNow() + SPK_CHECK_INTERVAL_MS + 1;
      try {
        const { result } = await aliceSends("later");
        // MUTATION: the check's failure fails the whole message.
        expect(result.refused).toEqual([
          { userId: BOB, deviceId: BOB_DEVICE, reason: "credential-expired" },
        ]);
      } finally {
        SERVER_TIME.nowMs = realNow;
        servedOutcome = realServed;
      }
    });

    it("keeps carrying when the signed-prekey check cannot tell", async () => {
      await aliceSends("one");
      const before = await aliceDevice.store.loadVersioned(BOB, BOB_DEVICE, "fresh");
      const realNow = SERVER_TIME.nowMs;
      servedOutcome = { kind: "unknown", detail: "network down" };
      SERVER_TIME.nowMs = () => realNow() + SPK_CHECK_INTERVAL_MS + 1;
      try {
        const later = await aliceSends("later");
        expect(parseDirectPayload(later.payload).envelopes.get(BOB_DEVICE)![0]).toBe(
          ENVELOPE_HANDSHAKE,
        );
      } finally {
        SERVER_TIME.nowMs = realNow;
        servedOutcome = null;
      }
      const after = await aliceDevice.store.loadVersioned(BOB, BOB_DEVICE, "fresh");
      expect(after!.state!.sessionId).toBe(before!.state!.sessionId);
    });

    describe("the responder confirms by itself", () => {
      /** Bob's owed confirm, sealed as the flusher would: the row's payload captured. */
      async function bobConfirms(sessionId?: string, presenceShared = true) {
        const sessions = await bobDevice.store.sessionsForPeer(ALICE, "fresh");
        const stored: Record<string, unknown>[] = [];
        const prepared = await prepareSessionConfirm(
          {
            mailId: "mail-1",
            request: {
              peerUserId: ALICE,
              peerDeviceId: ALICE_DEVICE,
              sessionId: sessionId ?? sessions[0].sessionId,
            },
          },
          async (_tx, sealed) => void stored.push(sealed),
          {
            sessions: bobDevice.store,
            selfUserId: "bob-account",
            presenceShared: async () => presenceShared,
            db: bobDevice.fixture.db,
            freshRatchetKeys: keys.ratchet,
            freshRatchetKeysS2,
            deviceNowMs: () => NOW_MS,
          },
        );
        return { prepared, stored };
      }
      const asPayload = (envelope: string) =>
        directPayloadV5({ envelopes: new Map([[ALICE_DEVICE, fromBase64(envelope)]]) });

      it("settles the initiator's session with a content-free message", async () => {
        await bobReads((await aliceSends("one")).payload);
        const { prepared, stored } = await bobConfirms();
        if (prepared.kind !== "sealed") throw new Error(`moot: ${prepared.reason}`);
        // Stored in the row in the transaction that stepped the session: a
        // retry sends these bytes, never a second message.
        expect(stored).toEqual([{ ...prepared.wire, session_id: expect.any(String) }]);

        // Content-free, and labelled as a confirm: nothing else may read it.
        expect(await aliceReads(asPayload(prepared.wire.envelope))).toMatchObject({
          ok: true,
          plaintext: sealLabelled(LABEL_SESSION_CONFIRM, "", 2),
        });
        // MUTATION: the confirm without the proof — Alice keeps carrying.
        const after = await aliceSends("no handshake now");
        expect(parseDirectPayload(after.payload).envelopes.get(BOB_DEVICE)![0]).toBe(
          ENVELOPE_RATCHET,
        );
        expect(await bobReads(after.payload)).toMatchObject({
          ok: true,
          plaintext: utf8("no handshake now"),
        });
      });

      it("is moot where presence does not go", async () => {
        await bobReads((await aliceSends("one")).payload);
        // MUTATION: no rule — Alice learns Bob's device is running.
        expect((await bobConfirms(undefined, false)).prepared).toEqual({
          kind: "moot",
          reason: "presence-not-shared",
        });
      });

      it("is moot once this device has sent on the session", async () => {
        await bobReads((await aliceSends("one")).payload);
        await bobReplies("a real reply, which carried the proof");
        // MUTATION: no check — a second, needless message.
        expect((await bobConfirms()).prepared).toEqual({ kind: "moot", reason: "already-sent" });
      });

      it("is moot when the session is no longer the one this device sends on", async () => {
        await bobReads((await aliceSends("one")).payload);
        const sessions = await bobDevice.store.sessionsForPeer(ALICE, "fresh");
        await bobDevice.fixture.db.runInTransaction(tx =>
          bobDevice.store.forget(ALICE, sessions[0].deviceId, sessions[0].sessionId, tx),
        );
        expect((await bobConfirms(sessions[0].sessionId)).prepared).toEqual({
          kind: "moot",
          reason: "session-gone",
        });
      });
    });

    it("replaces a session left unanswered for 30 days, keeping the old one to read", async () => {
      await aliceSends("one");
      const before = await aliceDevice.store.loadVersioned(BOB, BOB_DEVICE, "fresh");
      const realNow = SERVER_TIME.nowMs;
      SERVER_TIME.nowMs = () => realNow() + UNANSWERED_SESSION_MAX_AGE_MS + 1;
      try {
        await aliceSends("thirty days later");
      } finally {
        SERVER_TIME.nowMs = realNow;
      }
      const after = await aliceDevice.store.loadVersioned(BOB, BOB_DEVICE, "fresh");
      // MUTATION: no age limit — the same unanswered handshake for ever.
      expect(after!.state!.sessionId).not.toBe(before!.state!.sessionId);
      // The old one is kept to read with.
      expect(
        (await aliceDevice.store.sessionsForPeer(BOB, "fresh")).map(r => r.sessionId),
      ).toContain(before!.state!.sessionId);
    });

    it("replaces an unanswered session when the server serves another signed prekey", async () => {
      await aliceSends("one");
      const before = await aliceDevice.store.loadVersioned(BOB, BOB_DEVICE, "fresh");
      const realNow = SERVER_TIME.nowMs;
      servedSpkId = "spk-rotated";
      SERVER_TIME.nowMs = () => realNow() + SPK_CHECK_INTERVAL_MS + 1;
      try {
        await aliceSends("after bob rotated");
      } finally {
        SERVER_TIME.nowMs = realNow;
        servedSpkId = "spk-1";
      }
      const after = await aliceDevice.store.loadVersioned(BOB, BOB_DEVICE, "fresh");
      // MUTATION: the served signed prekey never compared.
      expect(after!.state!.sessionId).not.toBe(before!.state!.sessionId);
    });
  });

  describe("the session suite", () => {
    it("says which suite's session opened it (what the body's own suite is compared with)", async () => {
      const { result, payload } = await aliceSends("first");
      expect(result.sessions[0].state.suite).toBe(2);
      expect(await bobReads(payload)).toMatchObject({ ok: true, suite: 2 });
    });

    it("a replay's refusal says it is not the peer's authenticated word", async () => {
      const { payload } = await aliceSends("twice");
      const first = await bobReads(payload);
      if (first.ok && first.consumedOneTimePrekeyId) {
        bobDevice.prekeys.consume(first.consumedOneTimePrekeyId);
      }
      // MUTATION: `authenticated` not carried — the pipeline logs every session refusal
      // as unknown, and a forged one could be counted as the peer's.
      expect(await bobReads(payload)).toMatchObject({
        ok: false,
        reason: "ratchet-refused",
        detail: "replayed",
        authenticated: false,
      });
    });

    it("a handshake refused for its suite is named; a fault that is not the envelope's throws", async () => {
      const pqxdh = jest.requireActual("@/data/crypto/v2/pqxdh");
      const { payload } = await aliceSends("first");
      const spy = jest.spyOn(pqxdh, "respondToHandshake").mockImplementationOnce(() => {
        throw new Error("a fault of this device, not of the envelope");
      });
      try {
        // MUTATION: every throw filed as `bad-envelope` — a local bug acknowledges a
        // message away as tamper.
        await expect(bobReads(payload)).rejects.toThrow("a fault of this device");
        spy.mockImplementationOnce(() => {
          throw new pqxdh.HandshakeSuiteRefusedError({
            ok: false,
            reason: "suite-below-floor",
            detail: "test",
          });
        });
        expect(await bobReads(payload)).toMatchObject({
          ok: false,
          reason: "bad-envelope",
          detail: "handshake suite-below-floor",
        });
      } finally {
        spy.mockRestore();
      }
    });
  });

  it("keeps working across a restart on both sides", async () => {
    await bobReads((await aliceSends("before")).payload);

    // Nothing in memory survives; both sides reload from their own database.
    aliceDevice.store = new RatchetSessionStore(
      new RatchetSessionRepository(aliceDevice.fixture.db as never),
      "alice-root",
      new SuiteFloorRepository(aliceDevice.fixture.db as never),
    );
    bobDevice.store = new RatchetSessionStore(
      new RatchetSessionRepository(bobDevice.fixture.db as never),
      "bob-root",
      new SuiteFloorRepository(bobDevice.fixture.db as never),
    );

    const reply = await bobReplies("after the restart");
    expect(await aliceReads(reply.payload)).toMatchObject({
      ok: true,
      plaintext: utf8("after the restart"),
    });
  });

  it("names every recipient device in the fan-out", async () => {
    const { result, payload } = await aliceSends("addressed");
    expect([...result.envelopes.keys()]).toEqual([BOB_DEVICE]);
    expect([...parseDirectPayload(payload).envelopes.keys()]).toEqual([BOB_DEVICE]);
    expect(result.refused).toEqual([]);
    expect(result.oneTimePrekeyExhausted).toEqual([]);
  });

  it("carries an attachment's file key inside the encrypted body", async () => {
    const fileKey = "a".repeat(64);
    const thumbKey = "b".repeat(64);
    const sent = await encryptDirectMessage(
      {
        plaintext: utf8(
          encodeMessageBody({
            text: "here is a photo",
            attachmentKeys: { "att-1": { key: fileKey, thumbnailKey: thumbKey } },
          }),
        ),
        targets: [
          {
            userId: BOB,
            deviceId: BOB_DEVICE,
            accountPublicKey: bob.account.publicKey,
            roster: bob.roster(),
          },
        ],
        nowIso: NOW_ISO,
        nowMs: NOW_MS,
      },
      {
        prekeyBundle: rpcPrekeyBundle({ invoke: jest.fn().mockResolvedValue(bob.bundle()) }),
        sessionsVia: "fresh",
        sessions: aliceDevice.store,
        selfDeviceId: ALICE_DEVICE,
        selfIdentity: { secret: alice.identity.secretKey, public: alice.identity.publicKey },
        selfCredential: async () => encodeCredential(alice.signedCredential),
        installSalt: aliceDevice.installSalt,
        freshRatchetKeys: keys.ratchet,
        freshRatchetKeysS2,
        freshEphemeralKeys: keys.ephemeral,
        freshOuterSealKeys: keys.outer,
        serverTime: SERVER_TIME,
        servedSignedPrekeyId,
        domain: "msg",
      },
    );
    await aliceDevice.persist(sent.sessions as never);

    const payload = directPayloadV5({ envelopes: sent.envelopes });
    // The fan-out is what the SERVER sees. The key must not be findable in it.
    expect(payload).not.toContain(fileKey);
    expect(payload).not.toContain(thumbKey);

    const read = await bobReads(payload);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const body = decodeMessageBody(new TextDecoder().decode(read.plaintext));
    expect(body.text).toBe("here is a photo");
    expect(body.attachmentKeys).toEqual({ "att-1": { key: fileKey, thumbnailKey: thumbKey } });
  });

  it("refuses a replayed first message that used no one-time prekey, and keeps the session", async () => {
    // Nothing spent guards this one: it rests on the signed prekey, which is
    // still here, so a replay re-derives the same root and would put Bob's
    // session back to its start — reopening everything since.
    const { payload: first } = await aliceSends("hello", false);
    expect(await bobReads(first)).toMatchObject({ ok: true, plaintext: utf8("hello") });
    const { payload: second } = await aliceSends("and then this");
    expect(await bobReads(second)).toMatchObject({ ok: true, plaintext: utf8("and then this") });

    // Routed by its handshake to the session it made — never run
    // again — where its message key is spent.
    // MUTATION: the replay runs the handshake again and resets the session.
    expect(await bobReads(first)).toMatchObject({
      ok: false,
      reason: "ratchet-refused",
      detail: "replayed",
    });
    // The session was not reset: the second message is still spent.
    expect(await bobReads(second)).toMatchObject({
      ok: false,
      reason: "ratchet-refused",
      detail: "replayed",
    });
  });

  it("reports a bundle served without a one-time prekey as degraded", async () => {
    const rpc = { invoke: jest.fn().mockResolvedValue(bob.bundle(false)) };
    const result = await encryptDirectMessage(
      {
        plaintext: utf8("no forward secrecy on this one"),
        targets: [
          {
            userId: BOB,
            deviceId: BOB_DEVICE,
            accountPublicKey: bob.account.publicKey,
            roster: bob.roster(),
          },
        ],
        nowIso: NOW_ISO,
        nowMs: NOW_MS,
      },
      {
        prekeyBundle: rpcPrekeyBundle(rpc),
        sessionsVia: "fresh",
        sessions: aliceDevice.store,
        selfDeviceId: ALICE_DEVICE,
        selfIdentity: { secret: alice.identity.secretKey, public: alice.identity.publicKey },
        selfCredential: async () => encodeCredential(alice.signedCredential),
        installSalt: aliceDevice.installSalt,
        freshRatchetKeys: keys.ratchet,
        freshRatchetKeysS2,
        freshEphemeralKeys: keys.ephemeral,
        freshOuterSealKeys: keys.outer,
        serverTime: SERVER_TIME,
        servedSignedPrekeyId,
        domain: "msg",
      },
    );
    expect(result.oneTimePrekeyExhausted).toEqual([BOB_DEVICE]);
    expect(result.envelopes.size).toBe(1);
  });

  it("starts a NEW session when a retry says the old one is broken, and the peer opens it", async () => {
    const first = await aliceSends("one");
    expect((await bobReads(first.payload)).ok).toBe(true);
    const answer = await bobReplies("ack");
    expect((await aliceReads(answer.payload)).ok).toBe(true);
    const before = (first.result.sessions[0].state as { sessionId: string }).sessionId;

    // The server serves the next one-time prekey; this fixture's only one is
    // spent, so the new handshake goes on the signed prekey alone.
    const again = await aliceSends("again", false, NOW_MS, new Set([BOB_DEVICE]));
    const after = (again.result.sessions[0].state as { sessionId: string }).sessionId;
    // MUTATION: the set ignored — the resend rides the session the requester
    // said it cannot read, and it never opens.
    expect(after).not.toBe(before);
    const read = await bobReads(again.payload);
    expect(read.ok ? new TextDecoder().decode(read.plaintext) : read.reason).toBe("again");
  });
});

describe("what a receiving device must refuse", () => {
  let alice: Party;
  let bob: Party;
  let aliceDevice: Awaited<ReturnType<typeof device>>;
  let bobDevice: Awaited<ReturnType<typeof device>>;
  const keys = freshKeys();

  beforeEach(async () => {
    registry.__accepted.bits = registry.__production;
    (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
    // The anchors outlive the database on purpose, so a suite that
    // hands each test a fresh database has to retire them too — otherwise the
    // previous test's high-water stands above the new session's zero and the
    // rollback guard fires on a session that never sent anything.
    __resetSendHighwaterCache();
    alice = party(ALICE, ALICE_DEVICE, 0x10);
    bob = party(BOB, BOB_DEVICE, 0x40);
    aliceDevice = await device(alice, "alice-root");
    bobDevice = await device(bob, "bob-root");
  });

  afterEach(async () => {
    await aliceDevice.fixture.close();
    await bobDevice.fixture.close();
  });

  async function send(text: string) {
    const result = await encryptDirectMessage(
      {
        plaintext: utf8(text),
        targets: [
          {
            userId: BOB,
            deviceId: BOB_DEVICE,
            accountPublicKey: bob.account.publicKey,
            roster: bob.roster(),
          },
        ],
        nowIso: NOW_ISO,
        nowMs: NOW_MS,
      },
      {
        prekeyBundle: rpcPrekeyBundle({ invoke: jest.fn().mockResolvedValue(bob.bundle()) }),
        sessionsVia: "fresh",
        sessions: aliceDevice.store,
        selfDeviceId: ALICE_DEVICE,
        selfIdentity: { secret: alice.identity.secretKey, public: alice.identity.publicKey },
        selfCredential: async () => encodeCredential(alice.signedCredential),
        installSalt: aliceDevice.installSalt,
        freshRatchetKeys: keys.ratchet,
        freshRatchetKeysS2,
        freshEphemeralKeys: keys.ephemeral,
        freshOuterSealKeys: keys.outer,
        serverTime: SERVER_TIME,
        servedSignedPrekeyId,
        domain: "msg",
      },
    );
    // Persisting is what makes the SECOND send a ratchet envelope rather than
    // another handshake — without it this helper would only ever produce
    // bootstraps and the tests below would prove nothing.
    await aliceDevice.persist(result.sessions as never);
    return directPayloadV5({ envelopes: result.envelopes });
  }

  function read(payload: string, selfDeviceId = BOB_DEVICE) {
    return decryptDirectMessage(
      { payload, senderUserId: ALICE, nowMs: NOW_MS, via: "fresh" },
      {
        sessions: bobDevice.store,
        prekeySecrets: bobDevice.prekeys,
        selfDeviceId,
        wrapKey: bobDevice.wrapKey,
        installSalt: bobDevice.installSalt,
        domain: "msg",
        authenticateInitiator: judge,
        judgeSendingDevice: judgeDevice,
      },
    );
  }

  it("says so when the fan-out carries no envelope for it", async () => {
    const payload = await send("for the other phone");
    expect(await read(payload, "android-some-other-device")).toMatchObject({
      ok: false,
      reason: "not-addressed-to-this-device",
    });
  });

  it("refuses an envelope whose body was altered, and stores nothing", async () => {
    const payload = await send("tampered");
    const parsed = parseDirectPayload(payload);
    const envelope = parsed.envelopes.get(BOB_DEVICE)!;
    envelope[envelope.length - 1] ^= 0x01;

    const result = await read(directPayloadV5({ envelopes: parsed.envelopes }));
    expect(result).toMatchObject({ ok: false, reason: "bad-envelope" });
    // No session was created by the failed attempt.
    expect(await devicesOf(bobDevice.store, ALICE)).toEqual([]);
  });

  it("refuses a handshake naming a one-time prekey it has already spent", async () => {
    const payload = await send("first");
    const first = await read(payload);
    expect(first.ok).toBe(true);
    if (first.ok && first.consumedOneTimePrekeyId) {
      bobDevice.prekeys.consume(first.consumedOneTimePrekeyId);
    }

    // The same envelope again, after the key it used is gone: a replayed first
    // contact cannot be answered, and must not be answered without the leg it
    // claimed.
    expect(await read(payload)).toMatchObject({ ok: false, reason: "prekey-gone" });
  });

  // A signed prekey this device still holds but whose
  // successor was accepted more than the grace ago is refused under its own
  // name, apart from `prekey-gone`.
  it("refuses a handshake naming a signed prekey retired past its grace, as prekey-retired", async () => {
    const payload = await send("first");
    const held = bobDevice.prekeys;
    const retiredAt = "2026-10-01T00:00:00.000Z";
    const original = held.openableSignedPrekey;
    held.openableSignedPrekey = async (): Promise<SignedPrekeyOpening> => ({
      kind: "retired",
      retiredAt,
    });

    // MUTATION: the old lookup opens it from the row — a retired pair keeps
    // answering handshakes for as long as the purge has not run.
    const result = await read(payload);
    held.openableSignedPrekey = original;

    expect(result).toMatchObject({ ok: false, reason: "prekey-retired" });
    expect((result as { detail?: string }).detail).toContain(retiredAt);
    // Nothing was derived or stored, and the key was not spent.
    expect(await devicesOf(bobDevice.store, ALICE)).toEqual([]);
    expect(await read(payload)).toMatchObject({ ok: true });
  });

  it("a first message whose ratchet header opens and does not parse is bad-envelope; nothing stored, no prekey spent (suite 1)", async () => {
    // Suite 1's header layout, under a mixed registry (a build of {1, 2} meeting a prekey that
    // advertises {1}): every build selects suite 2 after the cut, and suite 1 is still a
    // known session suite whose header parser must refuse by name.
    registry.__accepted.bits = 0b11;
    bob.signedPrekey.sessionSuites = 0b01;
    const payload = await send("first");
    // The key Alice's first message header was sealed under, read from her stored session.
    const aliceState = await aliceDevice.store.load(BOB, BOB_DEVICE, "fresh");
    const headerKey = aliceState!.send!.headerKey;
    const parsed = parseDirectPayload(payload);
    const { sealedHandshake, ratchetEnvelope } = decodeHandshakeEnvelope(
      parsed.envelopes.get(BOB_DEVICE)!,
    );
    const framed = decodeRatchetEnvelope(ratchetEnvelope);
    for (const [name, edit] of MALFORMED_LAYOUTS) {
      const envelopes = new Map(parsed.envelopes);
      envelopes.set(
        BOB_DEVICE,
        encodeHandshakeEnvelope(
          sealedHandshake,
          encodeRatchetEnvelope({
            header: resealed(framed.header, headerKey, edit),
            body: framed.body,
          }),
        ),
      );
      // MUTATION: the parser's throw let out — the open throws, and a deposit carrying it stops
      //   the mailbox page at every pull.
      const result = await read(directPayloadV5({ envelopes }));
      expect([name, result]).toEqual([
        name,
        {
          ok: false,
          reason: "bad-envelope",
          detail: "under the derived root: header-malformed",
        },
      ]);
    }
    // Nothing derived was stored, and the one-time prekey the handshake names is not spent: the
    // honest envelope still opens with it.
    expect(await devicesOf(bobDevice.store, ALICE)).toEqual([]);
    expect(await read(payload)).toMatchObject({ ok: true, consumedOneTimePrekeyId: "opk-1" });
  });

  it("refuses a ratchet envelope for a session it does not have", async () => {
    // Alice sends twice without Bob ever reading the first. The second carries
    // the handshake; with it stripped, what is left is a plain
    // ratchet envelope, and Bob has no session to open it with.
    await send("first");
    const second = await send("second");
    const envelopes = parseDirectPayload(second).envelopes;
    envelopes.set(BOB_DEVICE, decodeHandshakeEnvelope(envelopes.get(BOB_DEVICE)!).ratchetEnvelope);
    expect(await read(directPayloadV5({ envelopes }))).toMatchObject({
      ok: false,
      reason: "no-session",
    });
  });

  it("a device with NO session for its sender reaches the retry request, drawn as its own wait", async () => {
    // The shape a sign-out and sign-in was reported to leave: Bob's device
    // holds zero sessions with Alice's account while Alice keeps writing on one
    // that Bob's device never had (or lost). The chain from the reader's
    // refusal to what the screen says and what the sender is asked is held
    // here with the REAL reader, so renaming a reason in one place cannot
    // quietly cut it: a refusal this chain does not carry is a skeleton forever.
    await send("first");
    const second = await send("second");
    const envelopes = parseDirectPayload(second).envelopes;
    envelopes.set(BOB_DEVICE, decodeHandshakeEnvelope(envelopes.get(BOB_DEVICE)!).ratchetEnvelope);
    const refused = await read(directPayloadV5({ envelopes }));
    if (refused.ok) throw new Error("expected a refusal");
    // The reader names the empty store apart from "none of N recognised it".
    expect(refused).toMatchObject({ reason: "no-session", detail: "no session with that account" });

    // What is recorded, and what is drawn from it.
    // MUTATION: `no-session` folded into "refused" — 🔒 Unable to decrypt, and
    // nothing reopens or asks for it.
    const state = directOpenState(refused.reason);
    expect(state).toBe("awaiting-session");
    expect(shutFlagsFor(false, state)).toEqual({ decrypt_awaiting_session: true });

    // And the sender is asked once nothing on its way could open it: a session
    // class request, not at once (a handshake may still be on its way).
    // MUTATION: `no-session` out of the class map — never asked.
    expect(retryClassOf(refused.reason, refused.detail ?? null)).toEqual({
      retryClass: "session",
      atOnce: false,
    });
  });

  it("does not open a payload that is not a v2 fan-out", async () => {
    expect(await read('{"type":"direct","v":2,"wraps":{}}')).toMatchObject({
      ok: false,
      reason: "malformed",
    });
  });

  // ── WHO SENT THIS ─────────────────────────────────
  //
  // A responder once derived a session from whatever identity key a
  // handshake named and attributed it to the transport's `sender_id`. Each test
  // below is a way the gateway — which writes `sender_id` and relays every byte
  // — could have spoken as Alice, and each must leave Bob with nothing: no
  // session, and the one-time prekey still his.

  /** A first message sealed with whatever identity and credential the caller says. */
  async function sendAs(opts: {
    identity: { secretKey: Uint8Array; publicKey: Uint8Array };
    credential: SignedDeviceCredential;
    selfDeviceId?: string;
  }) {
    const result = await encryptDirectMessage(
      {
        plaintext: utf8("it is me, Alice"),
        targets: [
          {
            userId: BOB,
            deviceId: BOB_DEVICE,
            accountPublicKey: bob.account.publicKey,
            roster: bob.roster(),
          },
        ],
        nowIso: NOW_ISO,
        nowMs: NOW_MS,
      },
      {
        prekeyBundle: rpcPrekeyBundle({ invoke: jest.fn().mockResolvedValue(bob.bundle()) }),
        sessionsVia: "fresh",
        sessions: aliceDevice.store,
        selfDeviceId: opts.selfDeviceId ?? ALICE_DEVICE,
        selfIdentity: { secret: opts.identity.secretKey, public: opts.identity.publicKey },
        selfCredential: async () => encodeCredential(opts.credential),
        installSalt: aliceDevice.installSalt,
        freshRatchetKeys: keys.ratchet,
        freshRatchetKeysS2,
        freshEphemeralKeys: keys.ephemeral,
        freshOuterSealKeys: keys.outer,
        serverTime: SERVER_TIME,
        servedSignedPrekeyId,
        domain: "msg",
      },
    );
    return directPayloadV5({ envelopes: result.envelopes });
  }

  async function expectNothingStored() {
    expect(await devicesOf(bobDevice.store, ALICE)).toEqual([]);
    expect(await bobDevice.prekeys.findOne(BOB_DEVICE, "opk", "opk-1")).not.toBeNull();
  }

  /** A device of ALICE's account that her roster does not list. */
  function aliceSecondPhone() {
    const keysOf = party(ALICE, "ios-alice-2", 0x70);
    const credential = signDeviceCredential(
      { ...keysOf.credential },
      { publicKey: alice.account.publicKey, secretKey: alice.account.secretKey },
    );
    return { identity: keysOf.identity, credential, device: keysOf.chainDevice };
  }

  it("refuses a first message from a device the sender's account never signed for", async () => {
    const mallory = party(ALICE, "ios-mallory", 0x60); // Alice's name, not her key
    const payload = await sendAs({
      identity: mallory.identity,
      credential: mallory.signedCredential,
      selfDeviceId: "ios-mallory",
    });

    expect(await read(payload)).toMatchObject({
      ok: false,
      reason: "initiator-refused",
      detail: expect.stringContaining("bad-credential-signature"),
    });
    await expectNothingStored();
  });

  it("refuses Alice's genuine credential on a handshake made with another key", async () => {
    // Replaying a credential proves nothing: the handshake's identity key is
    // what the session root is bound to, and it must be the credential's.
    const mallory = party(ALICE, ALICE_DEVICE, 0x60);
    const payload = await sendAs({
      identity: mallory.identity,
      credential: alice.signedCredential,
    });

    expect(await read(payload)).toMatchObject({
      ok: false,
      reason: "initiator-refused",
      detail: expect.stringContaining("identity key"),
    });
    await expectNothingStored();
  });

  it("refuses a first message the transport attributes to someone its credential does not name", async () => {
    const payload = await sendAs({ identity: alice.identity, credential: alice.signedCredential });

    const result = await decryptDirectMessage(
      { payload, senderUserId: BOB, nowMs: NOW_MS, via: "fresh" },
      {
        sessions: bobDevice.store,
        prekeySecrets: bobDevice.prekeys,
        selfDeviceId: BOB_DEVICE,
        wrapKey: bobDevice.wrapKey,
        installSalt: bobDevice.installSalt,
        domain: "msg",
        authenticateInitiator: judge,
        judgeSendingDevice: judgeDevice,
      },
    );
    expect(result).toMatchObject({ ok: false, reason: "initiator-refused" });
  });

  it("waits for a device newer than the roster it holds, then opens it once the roster says so", async () => {
    const second = aliceSecondPhone();
    const payload = await sendAs({ ...second, selfDeviceId: "ios-alice-2" });

    // Genuine, and not yet placeable: not refused, not accepted.
    expect(await read(payload)).toMatchObject({ ok: false, reason: "initiator-unverified" });
    await expectNothingStored();

    // The refresh the verdict asked for: Alice's roster now lists the phone.
    const rosterWithBoth = next(alice.chainAccount, alice.roster(), {
      add: [second.device],
      by: alice.chainDevice,
    });
    const opened = await decryptDirectMessage(
      { payload, senderUserId: ALICE, nowMs: NOW_MS, via: "fresh" },
      {
        sessions: bobDevice.store,
        prekeySecrets: bobDevice.prekeys,
        selfDeviceId: BOB_DEVICE,
        wrapKey: bobDevice.wrapKey,
        installSalt: bobDevice.installSalt,
        domain: "msg",
        judgeSendingDevice: judgeDevice,
        authenticateInitiator: async credential => {
          const v = verifyDeviceCredential(
            credential,
            alice.account.publicKey,
            rosterWithBoth,
            SERVER_TIME.nowMs(),
          );
          return v.ok ? { ok: true } : { ok: false, verdict: "refused", reason: v.reason };
        },
      },
    );
    expect(opened).toMatchObject({ ok: true, senderDeviceId: "ios-alice-2" });
  });

  it("refuses a device the sender's roster has revoked, even with a genuine credential", async () => {
    const second = aliceSecondPhone();
    const payload = await sendAs({ ...second, selfDeviceId: "ios-alice-2" });
    const withSecond = next(alice.chainAccount, alice.roster(), {
      add: [second.device],
      by: alice.chainDevice,
    });
    const revoking = next(alice.chainAccount, withSecond, {
      remove: ["ios-alice-2"],
      by: alice.chainDevice,
    });

    const result = await decryptDirectMessage(
      { payload, senderUserId: ALICE, nowMs: NOW_MS, via: "fresh" },
      {
        sessions: bobDevice.store,
        prekeySecrets: bobDevice.prekeys,
        selfDeviceId: BOB_DEVICE,
        wrapKey: bobDevice.wrapKey,
        installSalt: bobDevice.installSalt,
        domain: "msg",
        judgeSendingDevice: judgeDevice,
        authenticateInitiator: async credential => {
          const v = verifyDeviceCredential(
            credential,
            alice.account.publicKey,
            revoking,
            SERVER_TIME.nowMs(),
          );
          return v.ok ? { ok: true } : { ok: false, verdict: "refused", reason: v.reason };
        },
      },
    );
    // Its own refusal, apart from a forged or altered handshake.
    expect(result).toMatchObject({
      ok: false,
      reason: "sender-device-revoked",
      detail: expect.stringContaining("device-revoked"),
    });
    await expectNothingStored();
  });
});

/**
 * The archive-key delivery path, which is the SAME pairwise machinery used a
 * different way — and the difference is where it broke.
 *
 * A group message fan-out produces one payload holding every device's envelope,
 * and the receiver picks its own out of it. An archive key share produces the
 * same envelopes and then stores them SEPARATELY, one row per device, opened
 * later on their own with `openDirectEnvelope`. `pullSenderKeys` does this too,
 * so the shape is proven — but nothing tested it end to end, and a device
 * reported `ratchet-refused:bad-body` for five rounds while I guessed.
 *
 * RULE FOR THIS FILE: every assertion traces to that failure.
 */
describe("an archive key share, sealed and opened on its own", () => {
  let alice: Party;
  let bob: Party;
  let aliceDevice: Awaited<ReturnType<typeof device>>;
  let bobDevice: Awaited<ReturnType<typeof device>>;
  const keys = freshKeys();

  beforeEach(async () => {
    (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
    __resetSendHighwaterCache();
    alice = party(ALICE, ALICE_DEVICE, 0x10);
    bob = party(BOB, BOB_DEVICE, 0x40);
    aliceDevice = await device(alice, "alice-root");
    bobDevice = await device(bob, "bob-root");
  });

  afterEach(async () => {
    await aliceDevice.fixture.close();
    await bobDevice.fixture.close();
  });

  /** What `answerArchiveWants` does: seal to one device, keep the envelope. */
  async function aliceSeals(plaintext: string) {
    const rpc = { invoke: jest.fn().mockResolvedValue(bob.bundle()) };
    const result = await encryptDirectMessage(
      {
        plaintext: utf8(plaintext),
        targets: [
          {
            userId: BOB,
            deviceId: BOB_DEVICE,
            accountPublicKey: bob.account.publicKey,
            roster: bob.roster(),
          },
        ],
        nowIso: NOW_ISO,
        nowMs: NOW_MS,
      },
      {
        prekeyBundle: rpcPrekeyBundle(rpc),
        sessionsVia: "fresh",
        sessions: aliceDevice.store,
        selfDeviceId: ALICE_DEVICE,
        selfIdentity: { secret: alice.identity.secretKey, public: alice.identity.publicKey },
        selfCredential: async () => encodeCredential(alice.signedCredential),
        installSalt: aliceDevice.installSalt,
        freshRatchetKeys: keys.ratchet,
        freshRatchetKeysS2,
        freshEphemeralKeys: keys.ephemeral,
        freshOuterSealKeys: keys.outer,
        serverTime: SERVER_TIME,
        servedSignedPrekeyId,
        domain: "msg",
      },
    );
    // The row the server would hold: base64 of that one device's envelope.
    const stored = toBase64(result.envelopes.get(BOB_DEVICE)!);
    return { result, stored };
  }

  /** What the archive reconcile does: open one stored envelope on its own. */
  function bobOpens(stored: string) {
    return openDirectEnvelope(
      Uint8Array.from(Buffer.from(stored, "base64")),
      { senderUserId: ALICE, nowMs: NOW_MS, via: "fresh" },
      {
        sessions: bobDevice.store,
        prekeySecrets: bobDevice.prekeys,
        selfDeviceId: BOB_DEVICE,
        wrapKey: bobDevice.wrapKey,
        installSalt: bobDevice.installSalt,
        domain: "msg",
        authenticateInitiator: judge,
        judgeSendingDevice: judgeDevice,
      },
    );
  }

  it("round-trips one share through storage", async () => {
    const { result, stored } = await aliceSeals("the-key-share");
    await aliceDevice.persist(result.sessions as never);

    const opened = await bobOpens(stored);
    expect(opened.ok).toBe(true);
    if (opened.ok) expect(opened.plaintext).toEqual(utf8("the-key-share"));
  });

  it("answers a device that asked for two keys, and it opens both", async () => {
    // A restored phone asked for several of a public group's
    // keys at once. Each key was sealed from the session as STORED, so the
    // second was refused at save — and the whole answer again on every
    // reconcile, so the phone waited behind "Loading messages" for good.
    const keyA = new Uint8Array(32).fill(0x61);
    const keyB = new Uint8Array(32).fill(0x62);
    const ids = new Map([
      [toBase64(archiveKeyId(keyA)), keyA],
      [toBase64(archiveKeyId(keyB)), keyB],
    ]);
    const answered = await answerArchiveWants(
      {
        conversationId: "g-public",
        wants: [...ids.keys()].map(keyId => ({
          conversationId: "g-public",
          keyId,
          requesterDeviceId: BOB_DEVICE,
          requesterUserId: BOB,
        })),
        chain: { kind: "verified", members: [{ userId: ALICE }, { userId: BOB }] } as never,
      },
      {
        selfUserId: ALICE,
        selfDeviceId: ALICE_DEVICE,
        nowMs: () => Date.parse("2026-09-26T00:00:00.000Z"),
        keyFor: async keyId => ({ key: ids.get(keyId)!, groupStateHash: null }),
        sealTo: async (targets, plaintext) => {
          const result = await encryptDirectMessage(
            { plaintext, targets, nowIso: NOW_ISO, nowMs: NOW_MS },
            {
              prekeyBundle: rpcPrekeyBundle({ invoke: jest.fn().mockResolvedValue(bob.bundle()) }),
              sessionsVia: "fresh",
              sessions: aliceDevice.store,
              selfDeviceId: ALICE_DEVICE,
              selfIdentity: { secret: alice.identity.secretKey, public: alice.identity.publicKey },
              selfCredential: async () => encodeCredential(alice.signedCredential),
              installSalt: aliceDevice.installSalt,
              servedSignedPrekeyId,
              freshRatchetKeys: keys.ratchet,
              freshRatchetKeysS2,
              freshEphemeralKeys: keys.ephemeral,
              freshOuterSealKeys: keys.outer,
              serverTime: SERVER_TIME,
              domain: "msg",
            },
          );
          return result;
        },
        inSendLanes: heldSendLanes,
        commitSealed: sessions => aliceDevice.persist(sessions as never),
        upload: async () => {},
        trustFor: async () => ({
          userId: BOB,
          accountPublicKey: bob.account.publicKey,
          roster: bob.roster(),
        }),
        newShareId: (() => {
          let n = 0;
          return () => `share-${++n}`;
        })(),
      },
    );
    expect(answered.distributions).toHaveLength(2);

    // Bob opens them in the order they were sealed, as a pull would.
    for (const distribution of answered.distributions) {
      const opened = await bobOpens(distribution.entries[0].sealedShare);
      expect(opened).toMatchObject({ ok: true });
      if (opened.ok) await bobDevice.persist([opened.session] as never);
    }
  });

  it("opens the second of two seals even when only the second is kept", async () => {
    // THE FAILURE THAT WAS PINNED HERE, AND WHY IT IS GONE.
    //
    // The first seal creates the pairwise session; the second, with that
    // session in place, used to produce an ordinary RATCHET envelope. Keep only
    // the second — which is what a store that holds one row per (key, device)
    // does — and the recipient was handed a ratchet message for a session it
    // was never introduced to: `no-session`, forever, which is what a device
    // reported for five rounds.
    //
    // Now every message carries the handshake until the responder answers, so
    // the second introduces the session as the first would have. Sealing once
    // is still the rule (`reconcileArchive` resolves the membership chain
    // first): this is the repair for a lost first message, not a licence to
    // seal twice.
    const first = await aliceSeals("share-one");
    await aliceDevice.persist(first.result.sessions as never);
    const second = await aliceSeals("share-two");
    await aliceDevice.persist(second.result.sessions as never);

    // MUTATION: the handshake on the first seal alone — `no-session` again.
    const opened = await bobOpens(second.stored);
    expect(opened).toMatchObject({ ok: true });
  });

  it("opens both seals when both are kept and read in order", async () => {
    // THE FIX, STATED AS THE INVERSE OF THE TEST ABOVE. Nothing about the
    // envelopes changed — the first is still a handshake and the second still a
    // ratchet message. What changed is that the store keeps BOTH (one row per
    // envelope, migration 0054) and the reader opens them oldest first, which
    // is the only way an ordered stream can be read.
    const first = await aliceSeals("share-one");
    await aliceDevice.persist(first.result.sessions as never);
    const second = await aliceSeals("share-two");
    await aliceDevice.persist(second.result.sessions as never);

    const openedFirst = await bobOpens(first.stored);
    expect(openedFirst.ok).toBe(true);
    if (openedFirst.ok) expect(openedFirst.plaintext).toEqual(utf8("share-one"));
    // The session the handshake established has to be committed before the next
    // envelope is read — exactly as `reconcileArchive` commits what the pull
    // advanced. Without it the ratchet message still has nothing to land on.
    if (openedFirst.ok) await bobDevice.persist([openedFirst.session] as never);

    const openedSecond = await bobOpens(second.stored);
    expect(openedSecond.ok).toBe(true);
    if (openedSecond.ok) expect(openedSecond.plaintext).toEqual(utf8("share-two"));
  });

  // THE THIRD CASE, AND WHAT IT TURNED OUT TO BE.
  //
  // Re-opening one stored share a second time was NOT refused as a replay, and
  // I wrote here that I could not tell whether that was an artefact of this
  // fixture. It was not an artefact: the archive reader collected the session
  // an envelope advanced and dropped the one-time prekey it consumed, so the
  // key that should have been spent stayed on the device and the handshake
  // stayed openable. `pullSenderKeys` had always deleted it; two readers of the
  // same envelope kind owed the same thing and only one paid.
  //
  // Still not asserted HERE, because this fixture does not model the prekey
  // store's deletion; the fix lives in `reconcileArchive`, which deletes the
  // consumed id in the transaction that saves the session. The lesson is
  // the one worth keeping: an unexplained observation in a test comment is a
  // bug that has not been read yet.
});

/**
 * Two devices of one account, an ordinary case.
 *
 * A ratchet envelope does not say which of an account's devices wrote it, so
 * the receiver tries its sessions with that account in turn. The key-confirmation check
 * used to run on whichever came first: with a session to Alice's first phone
 * still waiting for its confirmation, a message from her second phone failed
 * THAT session's check — and the healthy session was deleted.
 */
describe("two sessions with one account", () => {
  const keys = freshKeys();
  let alice: Party;
  let aliceTwo: Party;
  let bob: Party;
  let aliceTwoCredential: SignedDeviceCredential;
  let bothPhones: SignedRoster;

  beforeEach(() => {
    (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
    __resetSendHighwaterCache();
    alice = party(ALICE, ALICE_DEVICE, 0x10);
    aliceTwo = party(ALICE, "ios-alice-2", 0x70);
    bob = party(BOB, BOB_DEVICE, 0x40);
    aliceTwoCredential = signDeviceCredential(aliceTwo.credential, {
      publicKey: alice.account.publicKey,
      secretKey: alice.account.secretKey,
    });
    bothPhones = next(alice.chainAccount, alice.roster(), {
      add: [aliceTwo.chainDevice],
      by: alice.chainDevice,
    });
  });

  /** Bob's judgement of Alice, knowing both of her phones. */
  const bobJudges = {
    authenticateInitiator: async (credential: SignedDeviceCredential) => {
      const v = verifyDeviceCredential(
        credential,
        alice.account.publicKey,
        bothPhones,
        SERVER_TIME.nowMs(),
      );
      return v.ok
        ? ({ ok: true } as const)
        : ({ ok: false, verdict: "refused", reason: v.reason } as const);
    },
    judgeSendingDevice: async (_u: string, deviceId: string) =>
      bothPhones.devices.some(d => d.deviceId === deviceId)
        ? ({ ok: true } as const)
        : ({ ok: false, verdict: "refused", reason: "unlisted" } as const),
  };

  async function sendFrom(
    sender: Awaited<ReturnType<typeof device>>,
    who: { identity: Party["identity"]; credential: SignedDeviceCredential; deviceId: string },
    text: string,
  ) {
    const result = await encryptDirectMessage(
      {
        plaintext: utf8(text),
        targets: [
          {
            userId: BOB,
            deviceId: BOB_DEVICE,
            accountPublicKey: bob.account.publicKey,
            roster: bob.roster(),
          },
        ],
        nowIso: NOW_ISO,
        nowMs: NOW_MS,
      },
      {
        prekeyBundle: rpcPrekeyBundle({ invoke: jest.fn().mockResolvedValue(bob.bundle()) }),
        sessionsVia: "fresh",
        sessions: sender.store,
        selfDeviceId: who.deviceId,
        selfIdentity: { secret: who.identity.secretKey, public: who.identity.publicKey },
        selfCredential: async () => encodeCredential(who.credential),
        installSalt: sender.installSalt,
        freshRatchetKeys: keys.ratchet,
        freshRatchetKeysS2,
        freshEphemeralKeys: keys.ephemeral,
        freshOuterSealKeys: keys.outer,
        serverTime: SERVER_TIME,
        servedSignedPrekeyId,
        domain: "msg",
      },
    );
    await sender.persist(result.sessions as never);
    return directPayloadV5({ envelopes: result.envelopes });
  }

  async function bobOpens(bobDevice: Awaited<ReturnType<typeof device>>, payload: string) {
    const result = await decryptDirectMessage(
      { payload, senderUserId: ALICE, nowMs: NOW_MS, via: "fresh" },
      {
        sessions: bobDevice.store,
        prekeySecrets: bobDevice.prekeys,
        selfDeviceId: BOB_DEVICE,
        wrapKey: bobDevice.wrapKey,
        installSalt: bobDevice.installSalt,
        domain: "msg",
        ...bobJudges,
      },
    );
    if (result.ok) {
      await bobDevice.persist([result.session] as never);
      if (result.consumedOneTimePrekeyId) bobDevice.prekeys.consume(result.consumedOneTimePrekeyId);
    }
    return result;
  }

  it("opens the second phone's message without blaming the first phone's waiting session", async () => {
    const bobDevice = await device(bob, "bob-root");
    const twoDevice = await device(aliceTwo, "alice2-root");
    const two = {
      identity: aliceTwo.identity,
      credential: aliceTwoCredential,
      deviceId: "ios-alice-2",
    };

    // Alice's second phone makes first contact.
    expect(
      await bobOpens(bobDevice, await sendFrom(twoDevice, two, "hello from the tablet")),
    ).toMatchObject({ ok: true });

    // Bob starts a session with her FIRST phone — it now waits for her proof.
    const toFirst = await encryptDirectMessage(
      {
        plaintext: utf8("hi phone one"),
        targets: [
          {
            userId: ALICE,
            deviceId: ALICE_DEVICE,
            accountPublicKey: alice.account.publicKey,
            roster: bothPhones,
          },
        ],
        nowIso: NOW_ISO,
        nowMs: NOW_MS,
      },
      {
        prekeyBundle: rpcPrekeyBundle({ invoke: jest.fn().mockResolvedValue(alice.bundle()) }),
        sessionsVia: "fresh",
        sessions: bobDevice.store,
        selfDeviceId: BOB_DEVICE,
        selfIdentity: { secret: bob.identity.secretKey, public: bob.identity.publicKey },
        selfCredential: async () => encodeCredential(bob.signedCredential),
        installSalt: bobDevice.installSalt,
        freshRatchetKeys: keys.ratchet,
        freshRatchetKeysS2,
        freshEphemeralKeys: keys.ephemeral,
        freshOuterSealKeys: keys.outer,
        serverTime: SERVER_TIME,
        servedSignedPrekeyId,
        domain: "msg",
      },
    );
    await bobDevice.persist(toFirst.sessions as never);
    expect((await devicesOf(bobDevice.store, ALICE)).sort()).toEqual(
      [ALICE_DEVICE, "ios-alice-2"].sort(),
    );

    // The tablet writes again — a ratchet message, no confirmation in it.
    const second = await bobOpens(bobDevice, await sendFrom(twoDevice, two, "and again"));

    expect(second).toMatchObject({ ok: true, senderDeviceId: "ios-alice-2" });
    // And the first phone's session is still there, waiting for its own proof.
    expect((await devicesOf(bobDevice.store, ALICE)).sort()).toEqual(
      [ALICE_DEVICE, "ios-alice-2"].sort(),
    );
  });

  it("keeps a waiting session when a device it has not judged yet writes again, and opens both later", async () => {
    // One bug seen from two sides. The
    // tablet's first message cannot be judged yet (Bob's copy of Alice's roster
    // predates it), so no session is saved. Its SECOND message rides the session
    // that first one creates. It used to be "refused" for good — and, with Bob's
    // only session being the one waiting on Alice's first phone, it was blamed
    // on that session's key confirmation, and the session was deleted.
    const bobDevice = await device(bob, "bob-root");
    const twoDevice = await device(aliceTwo, "alice2-root");
    const two = {
      identity: aliceTwo.identity,
      credential: aliceTwoCredential,
      deviceId: "ios-alice-2",
    };
    let tabletListed = false;
    const opensAs = (payload: string) =>
      decryptDirectMessage(
        { payload, senderUserId: ALICE, nowMs: NOW_MS, via: "fresh" },
        {
          sessions: bobDevice.store,
          prekeySecrets: bobDevice.prekeys,
          selfDeviceId: BOB_DEVICE,
          wrapKey: bobDevice.wrapKey,
          installSalt: bobDevice.installSalt,
          domain: "msg",
          ...bobJudges,
          authenticateInitiator: async (credential: SignedDeviceCredential) =>
            tabletListed
              ? bobJudges.authenticateInitiator(credential)
              : ({ ok: false, verdict: "unverified", reason: "not in roster v2" } as const),
        },
      );

    // Bob's only session with Alice: his, to her first phone, waiting for her proof.
    const toFirst = await encryptDirectMessage(
      {
        plaintext: utf8("hi phone one"),
        targets: [
          {
            userId: ALICE,
            deviceId: ALICE_DEVICE,
            accountPublicKey: alice.account.publicKey,
            roster: bothPhones,
          },
        ],
        nowIso: NOW_ISO,
        nowMs: NOW_MS,
      },
      {
        prekeyBundle: rpcPrekeyBundle({ invoke: jest.fn().mockResolvedValue(alice.bundle()) }),
        sessionsVia: "fresh",
        sessions: bobDevice.store,
        selfDeviceId: BOB_DEVICE,
        selfIdentity: { secret: bob.identity.secretKey, public: bob.identity.publicKey },
        selfCredential: async () => encodeCredential(bob.signedCredential),
        installSalt: bobDevice.installSalt,
        freshRatchetKeys: keys.ratchet,
        freshRatchetKeysS2,
        freshEphemeralKeys: keys.ephemeral,
        freshOuterSealKeys: keys.outer,
        serverTime: SERVER_TIME,
        servedSignedPrekeyId,
        domain: "msg",
      },
    );
    await bobDevice.persist(toFirst.sessions as never);

    const m1 = await sendFrom(twoDevice, two, "hello from the tablet");
    const m2 = await sendFrom(twoDevice, two, "and again");

    expect(await opensAs(m1)).toMatchObject({ ok: false, reason: "initiator-unverified" });
    // The second carries the same handshake: it waits for the same
    // judgement, under the same name, rather than for a session.
    const waiting = await opensAs(m2);
    expect(waiting).toMatchObject({ ok: false, reason: "initiator-unverified" });
    // Not blamed on the session that happened to be there.
    expect(waiting).not.toHaveProperty("forgetSession");
    expect(await devicesOf(bobDevice.store, ALICE)).toEqual([ALICE_DEVICE]);

    // The roster refresh lists the tablet; the waiting rows are opened in order.
    tabletListed = true;
    const first = await opensAs(m1);
    expect(first).toMatchObject({ ok: true, senderDeviceId: "ios-alice-2" });
    if (first.ok) {
      expect(first.session.handshakes).toHaveLength(1);
      await bobDevice.persist([first.session] as never);
      if (first.consumedOneTimePrekeyId) bobDevice.prekeys.consume(first.consumedOneTimePrekeyId);
    }
    const then = await opensAs(m2);
    expect(then).toMatchObject({ ok: true, plaintext: utf8("and again") });
    if (then.ok) expect(then.session.handshakes).toEqual([]);
  });

  it("refuses a message on a session whose device the account no longer lists", async () => {
    const bobDevice = await device(bob, "bob-root");
    const twoDevice = await device(aliceTwo, "alice2-root");
    const two = {
      identity: aliceTwo.identity,
      credential: aliceTwoCredential,
      deviceId: "ios-alice-2",
    };
    await bobOpens(bobDevice, await sendFrom(twoDevice, two, "first"));

    // Alice removes the tablet; Bob's session with it outlived the removal.
    bothPhones = next(alice.chainAccount, bothPhones, {
      remove: ["ios-alice-2"],
      by: alice.chainDevice,
    });

    expect(await bobOpens(bobDevice, await sendFrom(twoDevice, two, "still here?"))).toMatchObject({
      ok: false,
      reason: "initiator-refused",
    });
  });
});
