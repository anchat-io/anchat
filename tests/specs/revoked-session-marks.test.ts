/**
 * A message written on a session whose device its account removed is refused by that name,
 * never left waiting for a session.
 *
 * Account i13c had two devices. The Seeker held a pairwise session with the Pixel's device
 * and was closed; the Pixel sent it a message on that session (a ratchet envelope: no
 * handshake, so nothing names the device); the iPhone then removed the Pixel from the roster.
 * When the Seeker opened, `peerTrust.refresh` accepted the new roster and dropped the session
 * (`droppedSessions: 1`) BEFORE the mailbox was read, and the deposit then waited
 * `awaiting-session` — "none of N sessions recognised it" — until it expired. Not shown, which
 * is right, under the wrong name: "sent by a device its account removed" and "waiting for a
 * session that may still come" are two facts.
 *
 * The drop keeps the session's RECEIVING header keys and nothing else
 * (`revoked_session_marks`, local 0335): they recognise that session's envelopes and cannot
 * open one. Every path that opens a direct envelope (the live pull, the history page, the
 * waiting deposit's retry) goes through `openDirectEnvelope`, so they all reach the same
 * verdict: `sender-device-revoked`, final, the handshake path's.
 *
 * MUTATION (verified): the mark not asked in `openRatchet` (or the INSERT into
 * `revoked_session_marks` taken out of `deleteForPeerExcept`) — the first case reads
 * `no-session` / `awaiting-session` again.
 */
import * as SecureStore from "expo-secure-store";

import {
  rpcPrekeyBundle,
  type ServedSignedPrekey,
} from "@/core/use-cases/session/establishSession";
import { encryptDirectMessage } from "@/core/use-cases/messages/encryptDirectMessage";
import type { InitiatorVerdict } from "@/core/use-cases/messages/decryptDirectMessage";
import { directOpenState } from "@/core/use-cases/messages/openVerdict";
import { encodeCredential } from "@/data/crypto/v2/credentialWire";
import { decodeHandshakeEnvelope } from "@/data/crypto/v2/directEnvelope";
import { RatchetSessionStore } from "@/data/crypto/v2/ratchetSessionStore";
import {
  RatchetSessionRepository,
  REVOKED_SESSION_MARK_LIFE_MS,
} from "@/data/repositories/RatchetSessionRepository";
import { SuiteFloorRepository } from "@/data/repositories/SuiteFloorRepository";
import type { ReceiveTarget } from "@/data/crypto/v2/sessionBatch";
import { getWrapKey } from "@/data/crypto/v2/secretStore";
import { deriveInstallSalt } from "@/data/crypto/v2/installSalt";
import { __resetSendHighwaterCache } from "@/data/crypto/v2/sendHighwater";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { freshRatchetKeysS2 } from "@/infrastructure/crypto/freshKeys";
import type { Tx } from "@/infrastructure/db";

import {
  decryptDirectMessage,
  directPayloadV5,
  parseDirectPayload,
} from "../helpers/directPayload";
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

const NOW_ISO = "2026-09-20T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const SERVER_TIME = { nowMs: () => NOW_MS };
const utf8 = (text: string) => new TextEncoder().encode(text);
const servedSignedPrekeyId = async (): Promise<ServedSignedPrekey> => ({
  kind: "served",
  spkId: "spk-1",
});

beforeAll(() => runRngHealthCheck());

describe("a message on a session dropped with its device", () => {
  let alice: Party;
  let bob: Party;
  let fixture: LocalDbFixture;
  let aliceFixture: LocalDbFixture;
  let bobStore: RatchetSessionStore;
  let aliceStore: RatchetSessionStore;
  let bobWrapKey: Uint8Array;
  /** The roster this device holds names the sender's device as revoked (`roster_revoked_ids`). */
  let revoked: boolean;
  const keys = freshKeys();

  /**
   * As production's `makeSendingDeviceJudge`: the device an envelope came from is judged by the
   * roster held when it is opened. `refreshPeerTrust` records the revoked ids in the very
   * transaction that drops the sessions, so after the drop the device is `device-revoked`.
   */
  async function judgeSender(userId: string, deviceId: string): Promise<InitiatorVerdict> {
    if (revoked && userId === ALICE && deviceId === ALICE_DEVICE) {
      return { ok: false, verdict: "refused", reason: "device-revoked" };
    }
    return judgeDevice(userId, deviceId);
  }

  beforeEach(async () => {
    (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
    __resetSendHighwaterCache();
    revoked = false;
    alice = party(ALICE, ALICE_DEVICE, 0x10);
    bob = party(BOB, BOB_DEVICE, 0x40);
    fixture = await makeLocalDb();
    aliceFixture = await makeLocalDb();
    bobWrapKey = await getWrapKey("bob-root");
    bobStore = new RatchetSessionStore(
      new RatchetSessionRepository(fixture.db as never),
      "bob-root",
      new SuiteFloorRepository(fixture.db as never),
    );
    aliceStore = new RatchetSessionStore(
      new RatchetSessionRepository(aliceFixture.db as never),
      "alice-root",
      new SuiteFloorRepository(aliceFixture.db as never),
    );
  });

  afterEach(async () => {
    await fixture.close();
    await aliceFixture.close();
  });

  /** Alice's device writes to Bob's; what it stepped is saved as a send saves it. */
  async function aliceSends(text: string): Promise<string> {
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
        sessions: aliceStore,
        selfDeviceId: ALICE_DEVICE,
        selfIdentity: { secret: alice.identity.secretKey, public: alice.identity.publicKey },
        selfCredential: async () => encodeCredential(alice.signedCredential),
        installSalt: deriveInstallSalt(await getWrapKey("alice-root")),
        freshRatchetKeys: keys.ratchet,
        freshRatchetKeysS2,
        freshEphemeralKeys: keys.ephemeral,
        freshOuterSealKeys: keys.outer,
        serverTime: SERVER_TIME,
        servedSignedPrekeyId,
        domain: "msg",
      },
    );
    const pending: { raise(): Promise<void> }[] = [];
    await aliceFixture.db.runInTransaction(async (tx: Tx) => {
      for (const s of result.sessions as unknown as {
        peerUserId: string;
        peerDeviceId: string;
        state: never;
        expected?: "absent" | { version: number };
      }[]) {
        pending.push(
          await aliceStore.sealInto(tx, {
            peerUserId: s.peerUserId,
            peerDeviceId: s.peerDeviceId,
            state: s.state,
            nowIso: NOW_ISO,
            write: { kind: "send", expected: (s.expected ?? "absent") as never },
          }),
        );
      }
    });
    for (const p of pending) await p.raise();
    return directPayloadV5({ envelopes: result.envelopes });
  }

  /** Bob's device opens a payload and, when it opened, saves the session as a receive does. */
  async function bobReads(payload: string, nowMs = NOW_MS) {
    const opened = await decryptDirectMessage(
      { payload, senderUserId: ALICE, nowMs, via: "fresh" },
      {
        sessions: bobStore,
        prekeySecrets: prekeyStore(bob, bobWrapKey),
        selfDeviceId: BOB_DEVICE,
        wrapKey: bobWrapKey,
        installSalt: deriveInstallSalt(bobWrapKey),
        domain: "msg",
        authenticateInitiator: judge,
        judgeSendingDevice: judgeSender,
      },
    );
    if (opened.ok) {
      const s = opened.session as unknown as {
        peerUserId: string;
        peerDeviceId: string;
        state: never;
        target: ReceiveTarget;
        handshakes?: { spkId: string; sessionId: string; handshakeId: string | null }[];
      };
      const pending: { raise(): Promise<void> }[] = [];
      await fixture.db.runInTransaction(async (tx: Tx) => {
        const sessionId = (s.state as { sessionId: string }).sessionId;
        pending.push(
          await bobStore.sealInto(tx, {
            peerUserId: s.peerUserId,
            peerDeviceId: s.peerDeviceId,
            state: s.state,
            nowIso: NOW_ISO,
            write:
              s.target.kind === "handshake"
                ? { kind: "handshake", activate: true }
                : { kind: "receive", sessionId, version: s.target.version, activate: true },
            handshakes: s.handshakes ?? [],
          }),
        );
      });
      for (const p of pending) await p.raise();
    }
    return opened;
  }

  /** The next message on the session Bob already holds, as a plain ratchet envelope. */
  function onTheSession(payload: string): string {
    const envelopes = parseDirectPayload(payload).envelopes;
    const mine = envelopes.get(BOB_DEVICE)!;
    // Until Alice reads a reply the handshake rides each message; the message seen on
    // a phone rode none. What is left is the ratchet envelope on the held session.
    envelopes.set(BOB_DEVICE, decodeHandshakeEnvelope(mine).ratchetEnvelope);
    return directPayloadV5({ envelopes });
  }

  /** What `refreshPeerTrust` does when the accepted roster no longer lists Alice's device. */
  async function rosterDropsAlicesDevice(): Promise<number> {
    const dropped = await fixture.db.runInTransaction((tx: Tx) =>
      bobStore.deleteForPeerExcept(ALICE, [], tx),
    );
    revoked = true;
    return dropped;
  }

  it("session held → the roster drops the device → the deposit on that session is sender-device-revoked", async () => {
    expect(await bobReads(await aliceSends("first"))).toMatchObject({ ok: true });
    // Written while the session stood, read after the roster's drop: the order seen on a phone.
    const second = onTheSession(await aliceSends("written before the removal"));

    expect(await rosterDropsAlicesDevice()).toBe(1);
    expect(await bobStore.sessionsForPeer(ALICE, "fresh")).toEqual([]);

    const refused = await bobReads(second);
    expect(refused).toMatchObject({ ok: false, reason: "sender-device-revoked" });
    if (refused.ok) throw new Error("expected a refusal");
    expect(refused.detail).toContain(ALICE_DEVICE);
    // A verdict, never a wait: the pipeline refuses and acknowledges it (`directOpenState`).
    expect(directOpenState(refused.reason)).toBe("sender-device-revoked");
  });

  it("keeps header keys alone: the mark holds no session state, and nothing opens again", async () => {
    expect(await bobReads(await aliceSends("first"))).toMatchObject({ ok: true });
    const second = onTheSession(await aliceSends("second"));
    await rosterDropsAlicesDevice();

    const marks = await fixture.db.getAllFresh<Record<string, unknown>>(
      `SELECT * FROM revoked_session_marks`,
    );
    expect(marks).toHaveLength(1);
    expect(Object.keys(marks[0]).sort()).toEqual(
      ["dropped_at", "peer_device_id", "peer_user_id", "sealed_header_keys", "session_id"].sort(),
    );
    // The same refusal on every read: the retry of a waiting deposit, a second delivery.
    expect(await bobReads(second)).toMatchObject({ ok: false, reason: "sender-device-revoked" });
    expect(await bobReads(second)).toMatchObject({ ok: false, reason: "sender-device-revoked" });
    expect(await bobStore.sessionsForPeer(ALICE, "fresh")).toEqual([]);
  });

  it("recognises nothing of another session: an envelope no mark knows is still no-session", async () => {
    expect(await bobReads(await aliceSends("first"))).toMatchObject({ ok: true });
    await rosterDropsAlicesDevice();
    // Another session altogether (a fresh store on Alice's side: a new root, a new handshake),
    // its handshake stripped: the mark is the dropped session's and is not this one's.
    await aliceFixture.close();
    aliceFixture = await makeLocalDb();
    aliceStore = new RatchetSessionStore(
      new RatchetSessionRepository(aliceFixture.db as never),
      "alice-root-2",
      new SuiteFloorRepository(aliceFixture.db as never),
    );
    await aliceSends("a new session's first");
    const unknown = onTheSession(await aliceSends("a new session's second"));
    expect(await bobReads(unknown)).toMatchObject({
      ok: false,
      reason: "no-session",
      detail: "no session with that account",
    });
  });

  it("lives as long as the deposit retention after the drop, and no longer", async () => {
    expect(await bobReads(await aliceSends("first"))).toMatchObject({ ok: true });
    const second = onTheSession(await aliceSends("second"));
    await rosterDropsAlicesDevice();
    const droppedAt = Date.now();
    expect(await bobReads(second, droppedAt + REVOKED_SESSION_MARK_LIFE_MS - 60_000)).toMatchObject(
      { ok: false, reason: "sender-device-revoked" },
    );
    expect(await bobReads(second, droppedAt + REVOKED_SESSION_MARK_LIFE_MS + 60_000)).toMatchObject(
      { ok: false, reason: "no-session" },
    );
  });
});
