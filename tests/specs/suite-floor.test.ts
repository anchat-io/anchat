/**
 * The pair's session-suite floor, on real SQLite (migration 0291).
 *
 * The floor lives OUTSIDE the session blob, so a session that is pruned, evicted or
 * replaced cannot take it along; it rises in the transaction that commits a confirmed
 * session above suite 1 and never falls; it goes with the peer device's removal from its
 * roster. The replacement cap (`pq_replaced_at`) and the advertisement mark live beside it, and touch
 * it never. Every method takes the caller's `tx`, and a call from inside a transaction
 * settles (the rule: inside a transaction the only way to the database is `tx`).
 */
import nacl from "tweetnacl";
import * as SecureStore from "expo-secure-store";

import { initialHeaderKeys } from "@/data/crypto/v2/ratchetHeader";
import { sessionFromHandshake } from "@/data/crypto/v2/ratchetSession";
import { RatchetSessionStore, sessionConfirmed } from "@/data/crypto/v2/ratchetSessionStore";
import { RatchetSessionRepository } from "@/data/repositories/RatchetSessionRepository";
import { LOWEST_SUITE_FLOOR, SuiteFloorRepository } from "@/data/repositories/SuiteFloorRepository";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { __resetSendHighwaterCache } from "@/data/crypto/v2/sendHighwater";
import type { AnySessionState } from "@/data/crypto/v2/sessionOps";
import type { Tx } from "@/infrastructure/db";

import { makeLanedTestDb, makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { suite2Pair } from "../helpers/suite2Session";

beforeAll(() => runRngHealthCheck());

const ROOT_ID = "root-floor";
const NOW_ISO = "2026-11-20T10:00:00.000Z";
const BOB = { userId: "bob", deviceId: "b-phone" };

let fixture: LocalDbFixture;
let floors: SuiteFloorRepository;
let store: RatchetSessionStore;

beforeEach(async () => {
  (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
  __resetSendHighwaterCache();
  fixture = await makeLocalDb();
  floors = new SuiteFloorRepository(fixture.db as never);
  store = new RatchetSessionStore(
    new RatchetSessionRepository(fixture.db as never),
    ROOT_ID,
    floors,
  );
});
afterEach(async () => {
  await fixture.close();
});

const tx = <T>(fn: (t: Tx) => Promise<T>) => fixture.db.runInTransaction(fn);

const row = () =>
  fixture.raw
    .prepare(
      `SELECT floor, raised_at, pq_replaced_at, suites_checked_at FROM peer_device_suite_floor
        WHERE peer_user_id = ? AND peer_device_id = ?`,
    )
    .get(BOB.userId, BOB.deviceId) as
    | {
        floor: number;
        raised_at: string | null;
        pq_replaced_at: number | null;
        suites_checked_at: number | null;
      }
    | undefined;

/** A suite-1 session with no confirmation outstanding. */
function suite1Session(): AnySessionState {
  const rootKey = nacl.randomBytes(32);
  const hk = initialHeaderKeys(rootKey);
  const x = nacl.box.keyPair();
  const mlkemSeed = nacl.randomBytes(64);
  return sessionFromHandshake({
    suite: 1,
    rootKey,
    ourKeys: {
      x25519Secret: x.secretKey,
      x25519Public: x.publicKey,
      mlkemSeed,
      mlkemPublic: MlKem.keygenFromSeed(mlkemSeed).publicKey,
    },
    peerKeys: null,
    sendHeaderKey: hk.responderToInitiator,
    receiveHeaderKey: hk.initiatorToResponder,
    senderDeviceId: "me-phone",
    installSalt: nacl.randomBytes(16),
  });
}

const save = (state: AnySessionState, kind: "handshake" | "send" = "handshake") =>
  tx(t =>
    store.sealInto(t, {
      peerUserId: BOB.userId,
      peerDeviceId: BOB.deviceId,
      state,
      nowIso: NOW_ISO,
      write:
        kind === "handshake"
          ? { kind: "handshake", activate: true }
          : { kind: "send", expected: "absent" },
    }),
  );

describe("the floor itself", () => {
  it("is suite 1 for a device nothing raised, and reads no row as one", async () => {
    expect(await floors.floorOf(BOB, "fresh")).toBe(LOWEST_SUITE_FLOOR);
    expect(await floors.marksOf(BOB, "fresh")).toEqual({
      floor: 1,
      pqReplacedAt: null,
      suitesCheckedAt: null,
    });
    expect(row()).toBeUndefined();
  });

  it("rises, and is never lowered — raised_at stays the rise's", async () => {
    await tx(t => floors.raise(BOB, 2, NOW_ISO, t));
    // MUTATION: `WHERE floor < excluded.floor` dropped — this lowers the pair to 1.
    await tx(t => floors.raise(BOB, 1, "2026-11-21T00:00:00.000Z", t));
    await tx(t => floors.raise(BOB, 2, "2026-11-22T00:00:00.000Z", t));
    expect(row()).toMatchObject({ floor: 2, raised_at: NOW_ISO });
    expect(await floors.floorOf(BOB, "fresh")).toBe(2);
  });

  it("the cap and the check mark never touch the floor, nor the floor them", async () => {
    await tx(t => floors.recordPqReplacement(BOB, 1_000, t));
    await floors.markSuitesChecked(BOB, 2_000, "fresh");
    expect(row()).toMatchObject({ floor: 1, pq_replaced_at: 1_000, suites_checked_at: 2_000 });
    await tx(t => floors.raise(BOB, 2, NOW_ISO, t));
    expect(row()).toMatchObject({ floor: 2, pq_replaced_at: 1_000, suites_checked_at: 2_000 });
    expect(await floors.pqReplacedAt(BOB, "fresh")).toBe(1_000);
  });

  it("refuses a stored floor that is not a session suite, by name", async () => {
    fixture.raw
      .prepare(
        `INSERT INTO peer_device_suite_floor (peer_user_id, peer_device_id, floor) VALUES (?, ?, ?)`,
      )
      .run(BOB.userId, BOB.deviceId, 1);
    fixture.raw.prepare(`PRAGMA ignore_check_constraints = ON`).run();
    fixture.raw.prepare(`UPDATE peer_device_suite_floor SET floor = 0`).run();
    await expect(floors.floorOf(BOB, "fresh")).rejects.toThrow(/not a session suite/);
  });
});

describe("raised with the confirmation, by the session store", () => {
  it("a confirmed suite-2 session raises the pair's floor to 2 in its commit", async () => {
    const { alice } = suite2Pair();
    expect(sessionConfirmed(alice)).toBe(true);
    await save(alice);
    // MUTATION: the raise in `sealInto` dropped — a confirmed suite-2 pair keeps floor 1.
    expect(row()).toMatchObject({ floor: 2, raised_at: NOW_ISO });
  });

  it("a session still waiting for its proof, or owing one, raises nothing", async () => {
    await save({ ...suite2Pair().alice, expectConfirmation: new Uint8Array(32) });
    await save({ ...suite2Pair().bob, sendConfirmation: new Uint8Array(32) });
    expect(row()).toBeUndefined();
  });

  it("a send never confirms anything; a suite-1 session writes no row", async () => {
    const { alice } = suite2Pair();
    await save(alice, "send");
    expect(row()).toBeUndefined();
    await save(suite1Session());
    expect(row()).toBeUndefined();
  });

  it("survives a pruned and a replaced session", async () => {
    const { alice } = suite2Pair();
    await save(alice);
    // Replaced: the store forgets the session the floor rose with.
    await tx(t => store.forget(BOB.userId, BOB.deviceId, alice.sessionId, t));
    expect(fixture.raw.prepare(`SELECT COUNT(*) AS n FROM ratchet_sessions`).get()).toEqual({
      n: 0,
    });
    // A confirmed suite-1 session from a stale prekey lands later: the floor stays 2.
    await save(suite1Session());
    expect(await floors.floorOf(BOB, "fresh")).toBe(2);
  });
});

describe("erased with the peer device's removal", () => {
  it("goes with the sessions a roster that dropped the device drops — and only those", async () => {
    const tablet = { userId: "bob", deviceId: "b-tablet" };
    const carol = { userId: "carol", deviceId: "c-phone" };
    await tx(async t => {
      await floors.raise(BOB, 2, NOW_ISO, t);
      await floors.raise(tablet, 2, NOW_ISO, t);
      await floors.raise(carol, 2, NOW_ISO, t);
    });
    // `refreshPeerTrust` / `reviewOwnRoster` drop sessions through the repository.
    await tx(t =>
      new RatchetSessionRepository(fixture.db as never).deleteForPeerExcept("bob", ["b-tablet"], t),
    );
    // MUTATION: the floors not erased beside the sessions — a removed device id keeps a floor.
    expect(await floors.floorOf(BOB, "fresh")).toBe(1);
    expect(await floors.floorOf(tablet, "fresh")).toBe(2);
    expect(await floors.floorOf(carol, "fresh")).toBe(2);
  });

  it("eraseForDevice and eraseForUser take exactly what they name", async () => {
    const tablet = { userId: "bob", deviceId: "b-tablet" };
    await tx(async t => {
      await floors.raise(BOB, 2, NOW_ISO, t);
      await floors.raise(tablet, 2, NOW_ISO, t);
    });
    await tx(t => floors.eraseForDevice(BOB, t));
    expect(await floors.floorOf(BOB, "fresh")).toBe(1);
    expect(await floors.floorOf(tablet, "fresh")).toBe(2);
    await tx(t => floors.eraseForUser("bob", t));
    expect(await floors.floorOf(tablet, "fresh")).toBe(1);
  });
});

describe("from inside a transaction", () => {
  it("every method called with the transaction's tx settles, on the laned database", async () => {
    const laned = await makeLanedTestDb();
    try {
      const repo = new SuiteFloorRepository(laned as never);
      const seen = await laned.runInTransaction(async t => {
        await repo.raise(BOB, 2, NOW_ISO, t);
        await repo.recordPqReplacement(BOB, 5, t);
        await repo.markSuitesChecked(BOB, 6, t);
        const marks = await repo.marksOf(BOB, t);
        const floor = await repo.floorOf(BOB, t);
        const replacedAt = await repo.pqReplacedAt(BOB, t);
        await repo.eraseForUserExcept("bob", [BOB.deviceId], t);
        return { marks, floor, replacedAt };
      });
      // Read through the tx: the transaction's own uncommitted writes.
      expect(seen).toEqual({
        marks: { floor: 2, pqReplacedAt: 5, suitesCheckedAt: 6 },
        floor: 2,
        replacedAt: 5,
      });
      expect(await repo.floorOf(BOB, "fresh")).toBe(2);
    } finally {
      await laned.close();
    }
  });
});
