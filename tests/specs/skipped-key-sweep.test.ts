/**
 * The age bound on skipped message keys reaches EVERY session and chain
 * (threat T4).
 *
 * A receiver keeps the keys of the messages its chain walked past, each an unused
 * key on disk, and `SKIP_TTL` (30 days) bounds how long. That bound used to be
 * applied only when a session was next OPENED, so an idle pairwise session or a
 * quiet sender chain kept its expired keys for ever. These specs hold the pass that
 * reaches them, on REAL SQLite and real sealing:
 *
 *   - an idle session loses its expired keys and keeps its fresh ones, and what is
 *     left still opens the message a fresh key was kept for;
 *   - a session used just now is not written at all;
 *   - a row that changed between the read and the write is left exactly as the
 *     other writer made it;
 *   - a peer that vanished leaves nothing to sweep and nothing made;
 *   - age is the SERVER's, measured within the day, never the phone's;
 *   - a pass where nothing expired reads no session fresh and opens no transaction,
 *     and one where something did reads and writes only that session.
 */
import * as SecureStore from "expo-secure-store";

import { initialHeaderKeys } from "@/data/crypto/v2/ratchetHeader";
import { type RatchetKeyPair } from "@/data/crypto/v2/ratchetRoot";
import {
  decrypt,
  encrypt,
  sessionFromHandshake,
  type RatchetSessionState,
} from "@/data/crypto/v2/ratchetSession";
import { RatchetSessionStore } from "@/data/crypto/v2/ratchetSessionStore";
import { isSessionS2 } from "@/data/crypto/v2/ratchetSessionWire";
import { SenderKeyStore } from "@/data/crypto/v2/senderKeyStore";
import {
  decryptGroupMessage,
  encryptGroupMessage,
  senderKeyPublicHalf,
  type OwnSenderKey,
  type PeerSenderKey,
} from "@/data/crypto/v2/senderKey";
import { SKIP_TTL_MS } from "@/data/crypto/v2/skippedKeys";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { RatchetSessionRepository } from "@/data/repositories/RatchetSessionRepository";
import { SuiteFloorRepository } from "@/data/repositories/SuiteFloorRepository";
import { SenderKeyRepository } from "@/data/repositories/SenderKeyRepository";
import { sweepSkippedKeys } from "@/core/use-cases/crypto/sweepSkippedKeys";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import { x25519PublicKey, randomBytes } from "@/data/crypto/core";
import type { Tx } from "@/infrastructure/db";

import { makeLanedTestDb, makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const DAY = 24 * 60 * 60 * 1000;
/** The server's now. Everything is dated relative to it. */
const NOW = 1_800_000_000_000;
const NOW_ISO = new Date(NOW).toISOString();
const ROOT_ID = "root-under-test";
const PEER = "peer-user";
const DEVICE = "peer-device-1";
const enc = new TextEncoder();

let seed = 0;
function ratchetKeys(): RatchetKeyPair {
  seed += 1;
  const x25519Secret = new Uint8Array(32).fill(seed % 250);
  x25519Secret[1] = seed >> 8;
  const mlkemSeed = new Uint8Array(64).fill(seed % 250);
  mlkemSeed[1] = seed >> 8;
  return {
    x25519Secret,
    x25519Public: x25519PublicKey(x25519Secret),
    mlkemSeed,
    mlkemPublic: MlKem.keygenFromSeed(mlkemSeed).publicKey,
  };
}

function pair() {
  const rootKey = randomBytes(32);
  const bobKeys = ratchetKeys();
  const aliceKeys = ratchetKeys();
  const hk = initialHeaderKeys(rootKey);
  const alice = sessionFromHandshake({
    suite: CURRENT_SUITE.id,
    rootKey,
    ourKeys: aliceKeys,
    peerKeys: { x25519Public: bobKeys.x25519Public, mlkemPublic: bobKeys.mlkemPublic },
    sendHeaderKey: hk.initiatorToResponder,
    receiveHeaderKey: hk.responderToInitiator,
    senderDeviceId: "alice-device",
    installSalt: randomBytes(16),
  });
  const bob = sessionFromHandshake({
    suite: CURRENT_SUITE.id,
    rootKey,
    ourKeys: bobKeys,
    peerKeys: null,
    sendHeaderKey: hk.responderToInitiator,
    receiveHeaderKey: hk.initiatorToResponder,
    senderDeviceId: "bob-device",
    installSalt: randomBytes(16),
  });
  return { alice, bob };
}

/** Alice says `n` things in a row; returns her state after and the messages. */
function sayMany(alice: RatchetSessionState, n: number) {
  let state = alice;
  const messages = [];
  for (let i = 0; i < n; i++) {
    const r = encrypt(state, enc.encode(`message ${i}`), ratchetKeys(), NOW);
    state = r.state;
    messages.push(r.message);
  }
  return { state, messages };
}

function open(
  bob: RatchetSessionState,
  message: { header: Uint8Array; body: Uint8Array },
  at: number,
) {
  const r = decrypt(bob, message, at);
  if (!r.ok) throw new Error(`decrypt failed: ${r.reason}`);
  return r.state;
}

/**
 * Bob, holding skipped keys of two ages: messages 0 and 1 were skipped
 * `oldDays` before NOW (message 2 arrived first), and 3, 4 and 5 `freshDays`
 * before NOW (message 6 arrived first). Messages 2 and 6 are read; 7 is not yet.
 */
function bobWithKeys(oldDays: number, freshDays: number) {
  const { alice, bob } = pair();
  const { messages } = sayMany(alice, 8);
  let state = open(bob, messages[2], NOW - oldDays * DAY);
  state = open(state, messages[6], NOW - freshDays * DAY);
  return { state, messages };
}

const noClock = { nowMs: () => NOW, measuredWithin: () => true };

describe("pairwise sessions", () => {
  let fixture: LocalDbFixture;
  let db: LocalDbFixture["db"];
  let repo: RatchetSessionRepository;
  let store: RatchetSessionStore;

  async function persist(state: RatchetSessionState, deviceId = DEVICE, active = true) {
    await db.runInTransaction(async (tx: Tx) => {
      await store.sealInto(tx, {
        peerUserId: PEER,
        peerDeviceId: deviceId,
        state,
        nowIso: "2026-01-01T00:00:00.000Z",
        write: active
          ? { kind: "send", expected: "absent" }
          : { kind: "handshake", activate: false },
      });
    });
  }

  const rowOf = (sessionId: string) => repo.findSession(PEER, DEVICE, sessionId, "fresh");
  const refOf = (sessionId: string, deviceId = DEVICE) => ({
    peerUserId: PEER,
    peerDeviceId: deviceId,
    sessionId,
  });

  beforeEach(async () => {
    (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
    fixture = await makeLocalDb();
    db = fixture.db;
    repo = new RatchetSessionRepository(db as never);
    store = new RatchetSessionStore(repo, ROOT_ID, new SuiteFloorRepository(db as never));
  });
  afterEach(async () => {
    await fixture.close();
  });

  it("an idle session loses the keys past SKIP_TTL, keeps the others, and still opens what they were kept for", async () => {
    const { state, messages } = bobWithKeys(31, 5);
    expect(state.skipped.map(k => k.messageNumber).sort()).toEqual([0, 1, 3, 4, 5]);
    await persist(state);
    const before = (await rowOf(state.sessionId))!;

    const verdict = await store.sweepExpiredSkipped(refOf(state.sessionId), NOW, db);
    expect(verdict).toEqual({ kind: "swept", dropped: 2 });

    // Only the buffer moved: the row's identity, activity, high-water mark and its
    // last-written stamp are as they were (a retained session's idle bound reads it).
    const after = (await rowOf(state.sessionId))!;
    expect(after.updated_at).toBe(before.updated_at);
    expect(after.send_highwater).toBe(before.send_highwater);
    expect(after.active).toBe(before.active);
    expect(after.session_id).toBe(before.session_id);
    expect(after.row_version).toBe(before.row_version + 1);

    const swept = (await store.load(PEER, DEVICE, "fresh"))!;
    if (isSessionS2(swept)) throw new Error("expected the suite-1 session written above");
    expect(swept.skipped.map(k => k.messageNumber).sort()).toEqual([3, 4, 5]);
    // The kept key still opens message 4; the dropped one is gone for good.
    const r4 = decrypt(swept, messages[4], NOW);
    expect(r4.ok).toBe(true);
    expect(decrypt(swept, messages[0], NOW).ok).toBe(false);
  });

  it("a session used just now is not written at all", async () => {
    const { state } = bobWithKeys(10, 2);
    await persist(state);
    const before = (await rowOf(state.sessionId))!;
    expect(await store.sweepExpiredSkipped(refOf(state.sessionId), NOW, db)).toEqual({
      kind: "clean",
    });
    const after = (await rowOf(state.sessionId))!;
    // MUTATION: a sweep that rewrote every row would move the version (and the sealed bytes).
    expect(after.row_version).toBe(before.row_version);
    expect(after.sealed_state).toBe(before.sealed_state);
  });

  it("reaches a retained session as well as the active one", async () => {
    const active = bobWithKeys(40, 40);
    const retained = bobWithKeys(33, 32);
    await persist(active.state, DEVICE, true);
    await persist(retained.state, DEVICE, false);
    const out = await sweepSkippedKeys({
      db,
      sessions: store,
      senderKeys: {
        listPeerChainKeys: async () => [],
        sweepExpiredSkipped: async () => ({ kind: "gone" }),
      },
      clock: noClock,
      self: async () => ({ userId: "me", deviceId: "mine" }),
    });
    expect(out).toMatchObject({ kind: "swept", sessions: { examined: 2, swept: 2, keys: 10 } });
    for (const s of [active.state, retained.state]) {
      const loaded = (await repo.findSession(PEER, DEVICE, s.sessionId, "fresh"))!;
      expect(loaded.row_version).toBeGreaterThan(0);
    }
  });

  it("leaves a row exactly as the other writer made it when it changed after it was read", async () => {
    const { state, messages } = bobWithKeys(31, 5);
    await persist(state);
    const ref = refOf(state.sessionId);

    // The other writer: a receive that opens message 1 (consuming that key) lands
    // between the sweep's read and its write.
    const stepped = open(state, messages[1], NOW);
    const racing = {
      runInTransaction: async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => {
        await db.runInTransaction(async (tx: Tx) => {
          await store.sealInto(tx, {
            peerUserId: PEER,
            peerDeviceId: DEVICE,
            state: stepped,
            nowIso: "2026-02-02T00:00:00.000Z",
            write: { kind: "receive", sessionId: state.sessionId, version: 0, activate: false },
          });
        });
        return db.runInTransaction(fn);
      },
    };
    const raced = (await rowOf(state.sessionId))!;
    const verdict = await store.sweepExpiredSkipped(ref, NOW, racing as never);
    // MUTATION: a write that did not present the version would put the older state
    // (with message 1's key back in it) over the receive's.
    expect(verdict).toEqual({ kind: "raced" });
    const after = (await rowOf(state.sessionId))!;
    expect(after.updated_at).toBe("2026-02-02T00:00:00.000Z");
    expect(after.row_version).toBe(raced.row_version + 1);
    const now = (await store.load(PEER, DEVICE, "fresh"))!;
    expect(now.skipped.some(k => k.messageNumber === 1)).toBe(false);
  });

  it("finds nothing to sweep, and makes nothing, for a peer that vanished", async () => {
    const { state } = bobWithKeys(31, 5);
    await persist(state);
    const ref = refOf(state.sessionId);
    // The vanish purge deletes every session with the peer's devices after
    // the list was read and before the row is.
    await db.runInTransaction(async (tx: Tx) => {
      await store.forget(PEER, DEVICE, state.sessionId, tx);
    });
    expect(await store.sweepExpiredSkipped(ref, NOW, db)).toEqual({ kind: "gone" });
    expect(await repo.listAllForSweep()).toEqual([]);
    expect(await rowOf(state.sessionId)).toBeNull();
  });

  describe("from one listing", () => {
    /** What the sweep asks of the write connection: fresh reads and transactions. */
    function countWriteTurns() {
      const fresh = jest.spyOn(db, "getFresh");
      const freshAll = jest.spyOn(db, "getAllFresh");
      const txs = jest.spyOn(db, "runInTransaction");
      return {
        fresh: () => fresh.mock.calls.length + freshAll.mock.calls.length,
        transactions: () => txs.mock.calls.length,
        restore: () => {
          fresh.mockRestore();
          freshAll.mockRestore();
          txs.mockRestore();
        },
      };
    }

    it("twenty sessions with nothing past the bound: no fresh read and no transaction", async () => {
      for (let i = 0; i < 20; i++) {
        await persist(bobWithKeys(10, 2).state, `peer-device-${i}`);
      }
      const turns = countWriteTurns();
      try {
        const out = await store.sweepAllExpiredSkipped(NOW, db);
        expect(out.verdicts).toHaveLength(20);
        expect(out.verdicts.every(v => v.kind === "clean")).toBe(true);
        expect(out.reread).toBe(0);
        // MUTATION: every session read again fresh, one by one, as before: 20 fresh reads.
        expect(turns.fresh()).toBe(0);
        expect(turns.transactions()).toBe(0);
      } finally {
        turns.restore();
      }
    });

    it("one session past the bound among twenty: only that one is read again and saved", async () => {
      for (let i = 0; i < 19; i++) {
        await persist(bobWithKeys(10, 2).state, `peer-device-${i}`);
      }
      const expired = bobWithKeys(31, 5);
      await persist(expired.state, "peer-device-old");
      const turns = countWriteTurns();
      try {
        const out = await store.sweepAllExpiredSkipped(NOW, db);
        expect(out.verdicts.filter(v => v.kind === "clean")).toHaveLength(19);
        expect(out.verdicts.filter(v => v.kind === "swept")).toEqual([
          { kind: "swept", dropped: 2 },
        ]);
        expect(out.reread).toBe(1);
        // MUTATION: the listing's own state saved without a fresh read — 0 here, and an
        // older state could be put back over a newer one.
        expect(turns.fresh()).toBe(1);
        expect(turns.transactions()).toBe(1);
      } finally {
        turns.restore();
      }
      const after = (await store.load(PEER, "peer-device-old", "fresh"))!;
      expect(after.skipped.map(k => k.messageNumber).sort()).toEqual([3, 4, 5]);
    });

    it("a save that raced a receive is left for the next pass", async () => {
      const { state, messages } = bobWithKeys(31, 5);
      await persist(state);
      const stepped = open(state, messages[1], NOW);
      const racing = {
        runInTransaction: async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => {
          await db.runInTransaction(async (tx: Tx) => {
            await store.sealInto(tx, {
              peerUserId: PEER,
              peerDeviceId: DEVICE,
              state: stepped,
              nowIso: "2026-02-02T00:00:00.000Z",
              write: { kind: "receive", sessionId: state.sessionId, version: 0, activate: false },
            });
          });
          return db.runInTransaction(fn);
        },
      };
      const out = await store.sweepAllExpiredSkipped(NOW, racing as never);
      expect(out.verdicts).toEqual([{ kind: "raced" }]);
      const now = (await store.load(PEER, DEVICE, "fresh"))!;
      expect(now.skipped.some(k => k.messageNumber === 1)).toBe(false);
      // The next pass judges the receive's state (whose own open already applied the bound).
      const next = await store.sweepAllExpiredSkipped(NOW, db);
      expect(next.verdicts).toEqual([{ kind: "clean" }]);
    });
  });

  describe("the pass", () => {
    const self = async () => ({ userId: "me", deviceId: "mine" });
    const noChains = {
      listPeerChainKeys: async () => [],
      sweepExpiredSkipped: async () => ({ kind: "gone" as const }),
    };

    it("judges age on the server's clock, not the phone's", async () => {
      const { state } = bobWithKeys(29, 5); // 29 days old by the server's NOW: inside the bound
      await persist(state);
      // The phone says it is a year later. The server says NOW.
      const realNow = Date.now;
      Date.now = () => NOW + 365 * DAY;
      try {
        const out = await sweepSkippedKeys({
          db,
          sessions: store,
          senderKeys: noChains,
          clock: noClock,
          self,
        });
        // MUTATION: judging by Date.now() would delete every key here.
        expect(out).toMatchObject({ kind: "swept", sessions: { examined: 1, swept: 0, keys: 0 } });
      } finally {
        Date.now = realNow;
      }
      expect((await store.load(PEER, DEVICE, "fresh"))!.skipped).toHaveLength(5);

      // Two days later by the SERVER, the 29-day-old keys are past the bound.
      const later = { nowMs: () => NOW + 2 * DAY, measuredWithin: () => true };
      const out = await sweepSkippedKeys({
        db,
        sessions: store,
        senderKeys: noChains,
        clock: later,
        self,
      });
      expect(out).toMatchObject({ kind: "swept", sessions: { swept: 1, keys: 2 } });
    });

    it("waits for a server time measured within the day instead of guessing", async () => {
      const { state } = bobWithKeys(40, 40);
      await persist(state);
      const out = await sweepSkippedKeys({
        db,
        sessions: store,
        senderKeys: noChains,
        clock: { nowMs: () => NOW, measuredWithin: () => false },
        self,
      });
      expect(out).toEqual({ kind: "deferred", why: "no-fresh-server-time" });
      expect((await store.load(PEER, DEVICE, "fresh"))!.skipped).toHaveLength(5);
    });

    it("does nothing before the device is provisioned", async () => {
      const out = await sweepSkippedKeys({
        db,
        sessions: store,
        senderKeys: noChains,
        clock: noClock,
        self: async () => null,
      });
      expect(out).toEqual({ kind: "not-provisioned" });
    });

    it("a key kept exactly SKIP_TTL is still the oldest message that can exist", async () => {
      const { state } = bobWithKeys(30, 30);
      await persist(state);
      const ref = refOf(state.sessionId);
      expect(await store.sweepExpiredSkipped(ref, NOW, db)).toEqual({ kind: "clean" });
      expect(SKIP_TTL_MS).toBe(30 * DAY);
      expect(await store.sweepExpiredSkipped(ref, NOW + 1, db)).toMatchObject({ kind: "swept" });
    });
  });
});

describe("pairwise sessions, listed on a read connection that lags", () => {
  it("a listing older than a receive that just landed never puts the older state back", async () => {
    (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
    const laned = await makeLanedTestDb({ separateReadConnection: true });
    try {
      const repo = new RatchetSessionRepository(laned.db as never);
      const store = new RatchetSessionStore(
        repo,
        ROOT_ID,
        new SuiteFloorRepository(laned.db as never),
      );
      const { state, messages } = bobWithKeys(31, 5);
      await laned.db.runInTransaction(async (tx: Tx) => {
        await store.sealInto(tx, {
          peerUserId: PEER,
          peerDeviceId: DEVICE,
          state,
          nowIso: "2026-01-01T00:00:00.000Z",
          write: { kind: "send", expected: "absent" },
        });
      });
      const release = laned.read!.holdSnapshot();
      try {
        // A receive opens message 7 after the read connection's view was taken; its own open
        // applies the age bound, so the state it writes holds no key past it.
        const stepped = open(state, messages[7], NOW);
        expect(stepped.skipped.map(k => k.messageNumber).sort()).toEqual([3, 4, 5]);
        await laned.db.runInTransaction(async (tx: Tx) => {
          await store.sealInto(tx, {
            peerUserId: PEER,
            peerDeviceId: DEVICE,
            state: stepped,
            nowIso: "2026-02-02T00:00:00.000Z",
            write: { kind: "receive", sessionId: state.sessionId, version: 0, activate: false },
          });
        });
        const written = (await repo.findSession(PEER, DEVICE, state.sessionId, "fresh"))!;
        // The listing still shows the older state, with its expired keys.
        expect(await repo.listAllForSweep()).toHaveLength(1);

        const out = await store.sweepAllExpiredSkipped(NOW, laned.db);
        // MUTATION: the verdict taken from the listing alone — it is judged on a state the
        // row no longer holds (and the row's own read is what any save is checked against).
        expect(out.verdicts).toEqual([{ kind: "clean" }]);
        const after = (await repo.findSession(PEER, DEVICE, state.sessionId, "fresh"))!;
        expect(after.row_version).toBe(written.row_version);
        expect(after.sealed_state).toBe(written.sealed_state);
      } finally {
        release();
      }
    } finally {
      await laned.close();
    }
  });
});

describe("peer sender chains", () => {
  let fixture: LocalDbFixture;
  let db: LocalDbFixture["db"];
  let repo: SenderKeyRepository;
  let store: SenderKeyStore;

  const GROUP = "group-1";
  const STATE = new Uint8Array(32).fill(0x5a);
  const own = (): OwnSenderKey => ({
    groupId: GROUP,
    senderUserId: "alice",
    senderDeviceId: "ios-alice",
    epoch: 1,
    chainKey: new Uint8Array(32).fill(7),
    signingSeed: new Uint8Array(32).fill(9),
    messageNumber: 0,
    groupStateHash: STATE,
    mintedAtMs: NOW - 60 * DAY,
  });
  const asPeer = (o: OwnSenderKey): PeerSenderKey => {
    const pub = senderKeyPublicHalf(o);
    return {
      groupId: o.groupId,
      senderUserId: o.senderUserId,
      senderDeviceId: o.senderDeviceId,
      epoch: pub.epoch,
      chainKey: pub.chainKey,
      signingPublicKey: pub.signingPublicKey,
      messageNumber: pub.messageNumber,
      skipped: [],
    };
  };

  /** A peer chain holding skipped keys of two ages (messages 0,1 old; 3,4 fresh). */
  function chainWithKeys(oldDays: number, freshDays: number) {
    let o = own();
    const sent = [];
    for (let i = 0; i < 6; i++) {
      const r = encryptGroupMessage(o, enc.encode(`m${i}`), STATE);
      o = r.state;
      sent.push(r.message);
    }
    let peer = asPeer(own());
    for (const [i, at] of [
      [2, NOW - oldDays * DAY],
      [5, NOW - freshDays * DAY],
    ] as const) {
      const r = decryptGroupMessage(peer, sent[i], at);
      if (!r.ok) throw new Error(r.reason);
      peer = r.state;
    }
    return { peer, sent };
  }

  async function persist(peer: PeerSenderKey, updatedAt = "2026-01-01T00:00:00.000Z") {
    await db.runInTransaction(async (tx: Tx) => {
      await store.save({ role: "peer", key: peer }, tx, updatedAt);
    });
  }
  const keyOf = (p: PeerSenderKey) => ({
    conversation_id: p.groupId,
    sender_user_id: p.senderUserId,
    sender_device_id: p.senderDeviceId,
    epoch: p.epoch,
  });

  beforeEach(async () => {
    (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
    fixture = await makeLocalDb();
    db = fixture.db;
    repo = new SenderKeyRepository(db as never);
    store = new SenderKeyStore(repo, ROOT_ID);
  });
  afterEach(async () => {
    await fixture.close();
  });

  it("an idle chain loses the keys past SKIP_TTL and keeps the others", async () => {
    const { peer, sent } = chainWithKeys(31, 5);
    expect(peer.skipped.map(k => k.messageNumber).sort()).toEqual([0, 1, 3, 4]);
    await persist(peer);
    const before = (await repo.find(GROUP, "alice", "ios-alice", 1, "fresh"))!;

    expect(await store.sweepExpiredSkipped(keyOf(peer), NOW, db)).toEqual({
      kind: "swept",
      dropped: 2,
    });

    const after = (await repo.find(GROUP, "alice", "ios-alice", 1, "fresh"))!;
    // `prunePeerEpochs` dates a chain's last open from this stamp.
    expect(after.updated_at).toBe(before.updated_at);
    const loaded = (await store.loadPeer(GROUP, "alice", "ios-alice", 1, "fresh"))!;
    expect(loaded.skipped.map(k => k.messageNumber).sort()).toEqual([3, 4]);
    expect(decryptGroupMessage(loaded, sent[3], NOW).ok).toBe(true);
    expect(decryptGroupMessage(loaded, sent[0], NOW).ok).toBe(false);
  });

  it("a chain used just now is not written", async () => {
    const { peer } = chainWithKeys(10, 2);
    await persist(peer);
    const before = (await repo.find(GROUP, "alice", "ios-alice", 1, "fresh"))!;
    expect(await store.sweepExpiredSkipped(keyOf(peer), NOW, db)).toEqual({ kind: "clean" });
    const after = (await repo.find(GROUP, "alice", "ios-alice", 1, "fresh"))!;
    expect(after.row_version).toBe(before.row_version);
  });

  it("leaves a chain exactly as the other writer made it when it changed after it was read", async () => {
    const { peer, sent } = chainWithKeys(31, 5);
    await persist(peer);
    const racing = {
      runInTransaction: async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => {
        // A receive of message 3 consumes that key between the read and the write.
        const r = decryptGroupMessage(peer, sent[3], NOW);
        if (!r.ok) throw new Error(r.reason);
        await db.runInTransaction(async (tx: Tx) => {
          await store.save({ role: "peer", key: r.state }, tx, "2026-02-02T00:00:00.000Z");
        });
        return db.runInTransaction(fn);
      },
    };
    expect(await store.sweepExpiredSkipped(keyOf(peer), NOW, racing as never)).toEqual({
      kind: "raced",
    });
    const after = (await repo.find(GROUP, "alice", "ios-alice", 1, "fresh"))!;
    expect(after.updated_at).toBe("2026-02-02T00:00:00.000Z");
    const loaded = (await store.loadPeer(GROUP, "alice", "ios-alice", 1, "fresh"))!;
    // The receive's state stands: message 3's key is spent, and the old keys it still held are the receive's to prune.
    expect(loaded.skipped.some(k => k.messageNumber === 3)).toBe(false);
  });

  it("finds nothing to sweep for a sender that vanished", async () => {
    const { peer } = chainWithKeys(31, 5);
    await persist(peer);
    const k = keyOf(peer);
    await db.runInTransaction(async tx => {
      await tx.execute(`DELETE FROM sender_keys WHERE conversation_id = ?`, [GROUP]);
    });
    expect(await store.sweepExpiredSkipped(k, NOW, db)).toEqual({ kind: "gone" });
    expect(await repo.find(GROUP, "alice", "ios-alice", 1, "fresh")).toBeNull();
  });

  it("the pass walks the chains of other devices and never our own", async () => {
    const { peer } = chainWithKeys(31, 5);
    await persist(peer);
    await db.runInTransaction(async (tx: Tx) => {
      await store.save(
        { role: "own", key: { ...own(), senderUserId: "me", senderDeviceId: "mine" } },
        tx,
        "2026-01-01T00:00:00.000Z",
      );
    });
    const out = await sweepSkippedKeys({
      db,
      sessions: { sweepAllExpiredSkipped: async () => ({ verdicts: [], reread: 0 }) },
      senderKeys: store,
      clock: noClock,
      self: async () => ({ userId: "me", deviceId: "mine" }),
    });
    expect(out).toMatchObject({ kind: "swept", chains: { examined: 1, swept: 1, keys: 2 } });
  });
});
