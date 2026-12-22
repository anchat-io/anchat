/**
 * A burst of seals to ONE peer device keeps the send anchor within one send of the session.
 *
 * Device logs (both directions): right after a new friendship a burst of first
 * sends (dm.request/accept, profile.grant, door.handover, wallets, tier.changed) went to the same
 * peer device, and the shared write turn took several of their seals at once:
 *
 *   delivery.write_turn {"writes":3,"failed":1}
 *   delivery.seal_failed "… has sent 7 messages but the anchor stands at 5 — a save path is not
 *                         raising it …"
 *
 * Each seal steps the device's session inside the turn's transaction, and its anchor raise runs
 * only after that transaction commits (never before). Two seals of one session in one turn
 * leave the row two sends ahead of the anchor until the commit; the third seal's load meets
 * `MAX_UNANCHORED_SENDS` and is refused. Worse, the turn COMMITS the row two or more sends ahead
 * of an anchor that has not moved: a process killed before the raises land leaves a session the
 * guard refuses for good, the one gap the anchor tolerates being one send.
 *
 * The REAL scheduler, write batch, job and outbox repositories over SQLite, and the REAL
 * `RatchetSessionStore` with its Keychain anchors: the sealer here is a session step exactly as
 * `sealDepositFor` makes it (load in the seal's transaction, encrypt, `sealInto` as a send, the
 * raise handed back for after the commit).
 */
import nacl from "tweetnacl";
import * as SecureStore from "expo-secure-store";

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { DEPOSIT_KIND } from "@/data/crypto/v2/deposit";
import { initialHeaderKeys } from "@/data/crypto/v2/ratchetHeader";
import { type RatchetKeyPair } from "@/data/crypto/v2/ratchetRoot";
import {
  decrypt,
  encrypt,
  sessionFromHandshake,
  type RatchetSessionState,
} from "@/data/crypto/v2/ratchetSession";
import { RatchetSessionStore } from "@/data/crypto/v2/ratchetSessionStore";
import { __resetSendHighwaterCache, readSendHighwater } from "@/data/crypto/v2/sendHighwater";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { DepositJobRepository } from "@/data/repositories/DepositJobRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { RatchetSessionRepository } from "@/data/repositories/RatchetSessionRepository";
import { SuiteFloorRepository } from "@/data/repositories/SuiteFloorRepository";
import { DepositScheduler } from "@/infrastructure/delivery/DepositScheduler";
import { prepareSessionConfirm } from "@/core/use-cases/session/sessionConfirm";
import {
  registerDeliveryOp,
  resetDeliveryRegistry,
  type HeldDoor,
} from "@/infrastructure/delivery/interfaces";
import type { Tx } from "@/infrastructure/db";
import type { OutboxRow } from "@/infrastructure/sync/types";

beforeAll(() => runRngHealthCheck());

const ME = "11111111-1111-4111-8111-111111111111";
const PEER = "22222222-2222-4222-8222-222222222222";
const ROOT_ID = "root-under-test";
const NOW_ISO = "2026-12-01T10:00:00.000Z";
/** The peer's devices: the burst goes to the first; the second is sealed to beside it; the
 * `busy-*` ones are there to take turn slots. */
const DEVICES = ["ios-peer-a", "android-peer-b", "busy-1", "busy-2", "busy-3", "busy-4"];
const mailboxOf = (deviceId: string) =>
  (DEVICES.indexOf(deviceId) + 1).toString(16).padStart(32, "0");

let f: LocalDbFixture;
let store: RatchetSessionStore;

let seed = 0;
function ratchetKeys(): RatchetKeyPair {
  seed += 1;
  const x25519Secret = new Uint8Array(32).fill(seed);
  const mlkemSeed = new Uint8Array(64).fill(seed);
  return {
    x25519Secret,
    x25519Public: nacl.scalarMult.base(x25519Secret),
    mlkemSeed,
    mlkemPublic: MlKem.keygenFromSeed(mlkemSeed).publicKey,
  };
}

/** Our side of a session with `deviceId`, as a completed handshake leaves it. */
function initiatorSession(): RatchetSessionState {
  const rootKey = nacl.randomBytes(32);
  const peerKeys = ratchetKeys();
  const hk = initialHeaderKeys(rootKey);
  return sessionFromHandshake({
    suite: CURRENT_SUITE.id,
    rootKey,
    ourKeys: ratchetKeys(),
    peerKeys: { x25519Public: peerKeys.x25519Public, mlkemPublic: peerKeys.mlkemPublic },
    sendHeaderKey: hk.initiatorToResponder,
    receiveHeaderKey: hk.responderToInitiator,
    senderDeviceId: "me-this",
    installSalt: nacl.randomBytes(16),
  });
}

interface Watch {
  /** Every seal's error, as the store threw it. */
  sealErrors: string[];
  /** Per device: the anchor as the raises that COMPLETED left it (what a kill would keep). */
  raised: Map<string, number>;
  /** Per commit of a transaction: how far each device's committed row ran ahead of `raised`. */
  worstGapAtCommit: number;
  deposited: string[];
}

/** The device's session as committed: the row's `send_highwater`. */
function committedSends(deviceId: string): number {
  const row = f.raw
    .prepare(
      `SELECT send_highwater AS n FROM ratchet_sessions
        WHERE peer_user_id = ? AND peer_device_id = ? AND active = 1`,
    )
    .get(PEER, deviceId) as { n: number } | undefined;
  return row?.n ?? 0;
}

const door = (id: string): HeldDoor => ({
  doorId: id,
  token: `${id}.mac`,
  expiresMin: 99_999_999,
  handshake: null,
});

function build(
  w: Watch,
  opts: {
    /** `door.keys` for a device answers only once this settles (a door socket that hangs). */
    targetGate?: Map<string, Promise<void>>;
    /** Awaited before an account's device list is answered (a plan's read). */
    beforeDevicesOf?: (userId: string) => Promise<void>;
  } = {},
): {
  scheduler: DepositScheduler;
  outbox: OutboxRepository;
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
} {
  const real = f.db;
  // Every transaction the code under test commits is measured the moment it returns — before
  // any write of it is answered, so before any raise it owes can run: what a kill there keeps.
  const db = {
    ...real,
    runInTransaction: async <T>(fn: (tx: Tx) => Promise<T>) => {
      const r = await real.runInTransaction(fn);
      for (const d of DEVICES) {
        w.worstGapAtCommit = Math.max(
          w.worstGapAtCommit,
          committedSends(d) - (w.raised.get(d) ?? 0),
        );
      }
      return r;
    },
    execute: real.execute.bind(real),
    get: real.get.bind(real),
    getAll: real.getAll.bind(real),
    getFresh: real.getFresh.bind(real),
    getAllFresh: real.getAllFresh.bind(real),
  };
  const outbox = new OutboxRepository(db as never, ME);
  const jobs = new DepositJobRepository(db as never);
  const scheduler = new DepositScheduler({
    db: db as never,
    outbox,
    jobs,
    doors: {
      openDoorFor: async userId => door(`door-${userId}`),
      ownDoor: async () => door("own"),
      markClosed: async () => undefined,
      awaitsHandover: async () => false,
      requestDoorGone: async () => false,
      handedDoorStands: async () => true,
      markHandedSealed: async () => undefined,
      statedDoorsFor: async () => [],
      ownRosterDevices: async () => null,
      replenishOwnDoors: async () => undefined,
    },
    targets: {
      devicesOf: async userId => {
        await opts.beforeDevicesOf?.(userId);
        return userId === ME
          ? []
          : DEVICES.map(deviceId => ({ deviceId, mailboxId: mailboxOf(deviceId) }));
      },
      targetOf: async (userId, deviceId) => {
        await new Promise(r => setImmediate(r));
        await opts.targetGate?.get(deviceId);
        return {
          userId,
          deviceId,
          credentialSuite: 1,
          deliveryX25519Pub: new Uint8Array(32),
          deliveryMlkemPub: new Uint8Array(1184),
          deliveryKeysHash: new Uint8Array(32),
          mailboxId: mailboxOf(deviceId),
          prekeyBundle: {} as never,
        };
      },
    },
    sealer: {
      // `sealDepositFor`'s session step: the active session loaded through the seal's own
      // transaction (the store's anchor check runs here), stepped, saved as a send against the
      // version it was read at; the anchor raise handed back for after the commit.
      sealDepositFor: async (tx, body, target) => {
        try {
          const loaded = await store.loadVersioned(PEER, target.deviceId, tx);
          if (!loaded?.state) throw new Error("no session");
          const sent = encrypt(
            loaded.state as RatchetSessionState,
            body,
            ratchetKeys(),
            Date.now(),
          );
          const pending = await store.sealInto(tx, {
            peerUserId: PEER,
            peerDeviceId: target.deviceId,
            state: sent.state,
            nowIso: NOW_ISO,
            write: { kind: "send", expected: { version: loaded.version } },
          });
          return {
            blob: sent.message.body,
            kind: DEPOSIT_KIND.RATCHET,
            sessionId: sent.state.sessionId,
            raiseAnchor: async () => {
              await pending.raise();
              w.raised.set(
                target.deviceId,
                Math.max(w.raised.get(target.deviceId) ?? 0, sent.state.sendHighwater),
              );
            },
          };
        } catch (err) {
          w.sealErrors.push(err instanceof Error ? err.message : String(err));
          throw err;
        }
      },
      needsOneTimePrekey: async () => false,
      holdsUnansweredSession: async () => false,
      refusalOf: () => null,
      rosterProofFor: async () => null,
    },
    selfSealContext: async () => ({
      deviceSigningKey: new Uint8Array(64),
      ownRosterVersion: 1,
      serverNowMs: Date.now(),
    }),
    vanished: { vanished: async () => "vanished" as const },
    introTokens: {
      take: async () => {
        throw new Error("no intro token for a pair door");
      },
      landed: () => undefined,
      refused: () => undefined,
    },
    addressed: { record: async () => undefined },
    pool: {
      call: async (_door, _op, payload) => {
        await new Promise(r => setImmediate(r));
        w.deposited.push(String((payload as { mailbox_id: string }).mailbox_id));
        return { deduped: false };
      },
      pauseLane: () => undefined,
    },
    ownSeal: {
      seal: async bytes => Buffer.from(bytes).toString("base64"),
      open: async sealed => new Uint8Array(Buffer.from(sealed, "base64")),
    },
    selfUserId: ME,
    selfDeviceId: async () => "me-this",
    // One attempt: a seal the guard refuses is a copy lost, as on the device once its
    // attempts run out — never retried into a pass here.
    maxAttempts: 1,
    backoffMs: [0],
    kick: () => {},
    uniform: () => 0,
  });
  return { scheduler, outbox, db };
}

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "info").mockImplementation(() => {});
  jest.spyOn(console, "debug").mockImplementation(() => {});
});

beforeEach(async () => {
  (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
  __resetSendHighwaterCache();
  f = await makeLocalDb();
  store = new RatchetSessionStore(
    new RatchetSessionRepository(f.db as never),
    ROOT_ID,
    new SuiteFloorRepository(f.db as never),
  );
  f.raw
    .prepare(
      `INSERT OR IGNORE INTO conversation_participants
         (participant_id, conversation_id, user_id, acceptance_status, joined_at)
       VALUES ('p-peer', 'c1', ?, 'ACCEPTED', '2026-11-22T10:00:00.000Z')`,
    )
    .run(PEER);
  // A pairwise control per row, to the device the row names (the burst's sends are each a row).
  registerDeliveryOp("dm.control", {
    plan: async (row: OutboxRow) => {
      const p = JSON.parse(row.payload) as { device: string; n: number };
      return {
        event: {
          type: "tier.changed",
          eventId: `e-${p.device}-${p.n}`,
          conversationId: "c1",
          body: new Uint8Array([p.n]),
        },
        peers: [PEER],
        ownCopy: false,
        toDevice: { userId: PEER, deviceId: p.device },
      };
    },
    onPeerJobsSettled: async () => undefined,
    recipients: async () => [],
  } as never);
  // Every device holds an established session, saved and anchored as a send path does.
  for (const deviceId of DEVICES) {
    let pending: { raise(): Promise<void> } | null = null;
    await f.db.runInTransaction(async tx => {
      pending = await store.sealInto(tx, {
        peerUserId: PEER,
        peerDeviceId: deviceId,
        state: initiatorSession(),
        nowIso: NOW_ISO,
        write: { kind: "send", expected: "absent" },
      });
    });
    await pending!.raise();
  }
});

afterEach(async () => {
  resetDeliveryRegistry();
  await f.close();
});

async function queueBurst(
  outbox: OutboxRepository,
  sends: ReadonlyArray<{ device: string; n: number }>,
): Promise<OutboxRow[]> {
  const ids: string[] = [];
  await f.db.runInTransaction(async tx => {
    for (const s of sends) {
      const { outbox_id } = await outbox.enqueue(tx, {
        op: "dm.control",
        idempotency_key: `burst:${s.device}:${s.n}`,
        payload: { ...s, type: "tier.changed", peer_user_id: PEER },
        conversation_id: "c1",
      });
      ids.push(outbox_id);
    }
  });
  const rows: OutboxRow[] = [];
  for (const id of ids) {
    await outbox.claimForStart(id);
    rows.push((await outbox.findById(id)) as OutboxRow);
  }
  return rows;
}

describe("a burst of seals to one peer device (seen in device logs)", () => {
  it("seals every copy, never leaving a committed session more than one send ahead of its anchor", async () => {
    const w: Watch = { sealErrors: [], raised: new Map(), worstGapAtCommit: 0, deposited: [] };
    const { scheduler, outbox } = build(w);
    // A new friendship's first sends: six to the iPhone, two to the other device, all at once.
    const burst = [
      ...Array.from({ length: 6 }, (_, i) => ({ device: DEVICES[0], n: i + 1 })),
      ...Array.from({ length: 2 }, (_, i) => ({ device: DEVICES[1], n: i + 1 })),
    ];
    const rows = await queueBurst(outbox, burst);
    await Promise.all(rows.map(r => scheduler.run(r)));
    await scheduler.stop();

    // MUTATION: no per-device seal lane — "has sent 3 messages but the anchor stands at 1 — a
    //   save path is not raising it", and the refused copy is lost.
    expect(w.sealErrors).toEqual([]);
    expect(w.deposited).toHaveLength(burst.length);
    // Every send of the burst on its session, and every one of them anchored.
    expect(committedSends(DEVICES[0])).toBe(6);
    expect(committedSends(DEVICES[1])).toBe(2);
    const s0 = (await store.load(PEER, DEVICES[0], "fresh"))!.sessionId;
    expect(await readSendHighwater(ROOT_ID, PEER, DEVICES[0], s0)).toBe(6);
    // The crash the anchor tolerates is ONE send between a commit and its raise. A commit that kept
    // two sends of one session ahead of the anchor is a session a kill there leaves refused
    // for good. MUTATION: two seals of one session in one turn — the gap at that commit is 2+.
    expect(w.worstGapAtCommit).toBeLessThanOrEqual(1);
  }, 60_000);
});

/**
 * Our side of a session a handshake from `deviceId` made: the responder, after the initiator's
 * first message, owing the confirmation and having sent nothing.
 */
function responderOwingConfirm(): RatchetSessionState {
  const rootKey = nacl.randomBytes(32);
  const hk = initialHeaderKeys(rootKey);
  const peerKeys = ratchetKeys();
  const ourKeys = ratchetKeys();
  const initiator = sessionFromHandshake({
    suite: CURRENT_SUITE.id,
    rootKey,
    ourKeys: peerKeys,
    peerKeys: { x25519Public: ourKeys.x25519Public, mlkemPublic: ourKeys.mlkemPublic },
    sendHeaderKey: hk.initiatorToResponder,
    receiveHeaderKey: hk.responderToInitiator,
    senderDeviceId: "peer",
    installSalt: nacl.randomBytes(16),
  });
  const responder = sessionFromHandshake({
    suite: CURRENT_SUITE.id,
    rootKey,
    ourKeys,
    peerKeys: null,
    sendHeaderKey: hk.responderToInitiator,
    receiveHeaderKey: hk.initiatorToResponder,
    senderDeviceId: "me-this",
    installSalt: nacl.randomBytes(16),
  });
  const first = encrypt(initiator, new TextEncoder().encode("hello"), ratchetKeys(), Date.now());
  const read = decrypt(responder, first.message, Date.now());
  if (!read.ok) throw new Error(`decrypt failed: ${read.reason}`);
  return {
    ...read.state,
    sendConfirmation: nacl.randomBytes(32),
    confirmationSeal: nacl.randomBytes(32),
  } as RatchetSessionState;
}

describe("another send path beside the deposit seals", () => {
  it("a confirm whose raise is slow keeps a deposit seal to the same device out until it lands", async () => {
    const device = DEVICES[0];
    // The device's session is now one a handshake from it made, owing its confirmation.
    f.raw
      .prepare(`DELETE FROM ratchet_sessions WHERE peer_user_id = ? AND peer_device_id = ?`)
      .run(PEER, device);
    const owed = responderOwingConfirm();
    await f.db.runInTransaction(tx =>
      store.sealInto(tx, {
        peerUserId: PEER,
        peerDeviceId: device,
        state: owed,
        nowIso: NOW_ISO,
        write: { kind: "send", expected: "absent" },
      }),
    );

    const w: Watch = { sealErrors: [], raised: new Map(), worstGapAtCommit: 0, deposited: [] };
    const { scheduler, outbox, db } = build(w);
    // The confirm's anchor raise is a Keychain write that takes a while: the window in which a
    // second send step committing would leave the session two ahead of its anchor.
    let confirmCommitted!: () => void;
    const committed = new Promise<void>(r => {
      confirmCommitted = r;
    });
    const confirm = prepareSessionConfirm(
      {
        mailId: "mail-1",
        request: { peerUserId: PEER, peerDeviceId: device, sessionId: owed.sessionId },
      },
      async () => undefined,
      {
        sessions: {
          loadVersioned: (u, d, via) => store.loadVersioned(u, d, via),
          sealInto: async (tx, params) => {
            const pending = await store.sealInto(tx, params);
            return {
              raise: async () => {
                confirmCommitted();
                await new Promise(r => setTimeout(r, 30));
                await pending.raise();
                w.raised.set(device, params.state.sendHighwater);
              },
            };
          },
        },
        selfUserId: ME,
        presenceShared: async () => true,
        db,
        freshRatchetKeys: ratchetKeys,
        freshRatchetKeysS2: () => {
          throw new Error("a suite-1 session drew suite 2's keys");
        },
        deviceNowMs: () => Date.now(),
      },
    );
    await committed;
    // A deposit to the same device, queued while the confirm's raise is outstanding.
    const rows = await queueBurst(outbox, [{ device, n: 1 }]);
    await Promise.all([confirm, ...rows.map(r => scheduler.run(r))]);
    await scheduler.stop();

    expect((await confirm).kind).toBe("sealed");
    expect(w.sealErrors).toEqual([]);
    expect(w.deposited).toHaveLength(1);
    expect(committedSends(device)).toBe(2);
    // MUTATION: no lane in `prepareSessionConfirm` — the deposit loads the confirm's step,
    //   commits the second send before the first is anchored: a gap of 2 at that commit.
    expect(w.worstGapAtCommit).toBeLessThanOrEqual(1);
  }, 60_000);
});

describe("a deposit queued for a turn slot holds no other path's send to its device", () => {
  it("a confirm to the device seals while that device's deposit waits for a slot", async () => {
    const device = DEVICES[0];
    const busy = DEVICES.slice(2);
    // The device's session owes its confirmation.
    f.raw
      .prepare(`DELETE FROM ratchet_sessions WHERE peer_user_id = ? AND peer_device_id = ?`)
      .run(PEER, device);
    const owed = responderOwingConfirm();
    await f.db.runInTransaction(tx =>
      store.sealInto(tx, {
        peerUserId: PEER,
        peerDeviceId: device,
        state: owed,
        nowIso: NOW_ISO,
        write: { kind: "send", expected: "absent" },
      }),
    );
    let releaseBusy!: () => void;
    const busyGate = new Promise<void>(r => {
      releaseBusy = r;
    });
    let busyRuns: Promise<void>[] = [];
    let startBusy: () => void = () => undefined;
    let peerReads = 0;
    const w: Watch = { sealErrors: [], raised: new Map(), worstGapAtCommit: 0, deposited: [] };
    const { scheduler, outbox, db } = build(w, {
      // The deposit's own plan reads the peer's devices first; the moment it does, four other
      // rows start, and their reads of the same list hang: every turn slot is theirs by the time
      // the deposit asks for one to seal in.
      beforeDevicesOf: async userId => {
        if (userId !== PEER) return;
        peerReads += 1;
        if (peerReads === 1) startBusy();
        else await busyGate;
      },
    });
    const busyRows = await queueBurst(
      outbox,
      busy.map(d => ({ device: d, n: 1 })),
    );
    startBusy = () => {
      busyRuns = busyRows.map(r => scheduler.run(r));
    };
    const [toDevice] = await queueBurst(outbox, [{ device, n: 1 }]);
    const depositRun = scheduler.run(toDevice);
    for (let i = 0; i < 50; i++) await new Promise(r => setImmediate(r));
    expect(busyRuns).toHaveLength(busy.length);
    expect(w.deposited).toEqual([]);

    const confirm = prepareSessionConfirm(
      {
        mailId: "mail-2",
        request: { peerUserId: PEER, peerDeviceId: device, sessionId: owed.sessionId },
      },
      async () => undefined,
      {
        // The store, its raises counted as the scheduler's are (what a kill would keep).
        sessions: {
          loadVersioned: (u, d, via) => store.loadVersioned(u, d, via),
          sealInto: async (tx, params) => {
            const pending = await store.sealInto(tx, params);
            return {
              raise: async () => {
                await pending.raise();
                w.raised.set(device, params.state.sendHighwater);
              },
            };
          },
        },
        selfUserId: ME,
        presenceShared: async () => true,
        db,
        freshRatchetKeys: ratchetKeys,
        freshRatchetKeysS2: () => {
          throw new Error("a suite-1 session drew suite 2's keys");
        },
        deviceNowMs: () => Date.now(),
      },
    );
    // MUTATION: the shared lane taken before the slot — the confirm waits behind the deposit,
    //   which waits for a slot the hanging reads hold.
    // The bound only tells a held confirm from a slow one: real seals on a loaded run took
    // past a second. Well inside the test's own timeout, so a held confirm still fails here.
    const first = await Promise.race([
      confirm.then(c => c.kind),
      new Promise(r => setTimeout(() => r("held"), 15_000)),
    ]);
    expect(first).toBe("sealed");
    expect(w.deposited).toEqual([]);

    releaseBusy();
    await Promise.all([...busyRuns, depositRun, confirm]);
    await scheduler.stop();
    expect(w.sealErrors).toEqual([]);
    expect(w.deposited).toHaveLength(busy.length + 1);
    // The confirm, then the deposit after it, on the same session.
    expect(committedSends(device)).toBe(2);
    expect(w.worstGapAtCommit).toBeLessThanOrEqual(1);
  }, 60_000);
});

describe("a burst to one device holds no turn slot from another device (lane, slots)", () => {
  it("while the burst's seal hangs on its door, a copy to another device seals and lands", async () => {
    let releaseA!: () => void;
    const gateA = new Promise<void>(r => {
      releaseA = r;
    });
    const w: Watch = { sealErrors: [], raised: new Map(), worstGapAtCommit: 0, deposited: [] };
    const { scheduler, outbox } = build(w, { targetGate: new Map([[DEVICES[0], gateA]]) });
    // More copies to the first device than there are turn slots, and one to the other.
    const rows = await queueBurst(outbox, [
      ...Array.from({ length: 6 }, (_, i) => ({ device: DEVICES[0], n: i + 1 })),
      { device: DEVICES[1], n: 1 },
    ]);
    const all = Promise.all(rows.map(r => scheduler.run(r)));
    const otherMailbox = mailboxOf(DEVICES[1]);
    // MUTATION: the lane inside the turn slot — the burst's waiters hold every slot, and the
    //   other device's copy waits for the hanging door.
    // A deadline of wall time, well inside the test's own: a count of 200 sleeps ran out before
    // the real seal under the full suite's load.
    const deadline = Date.now() + 15_000;
    while (!w.deposited.includes(otherMailbox) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 5));
    }
    expect(w.deposited).toEqual([otherMailbox]);
    releaseA();
    await all;
    await scheduler.stop();
    expect(w.sealErrors).toEqual([]);
    expect(w.deposited).toHaveLength(7);
    expect(committedSends(DEVICES[0])).toBe(6);
    expect(w.worstGapAtCommit).toBeLessThanOrEqual(1);
  }, 60_000);
});

describe("inSessionSendLane", () => {
  const { inSessionSendLane } = jest.requireActual<
    typeof import("@/data/crypto/v2/sessionSendLane")
  >("@/data/crypto/v2/sessionSendLane");
  const tick = () => new Promise(r => setImmediate(r));

  it("runs one device's steps one after another, in order, and other devices beside them", async () => {
    const log: string[] = [];
    const step = (device: string, name: string) =>
      inSessionSendLane(ME, PEER, device, async () => {
        log.push(`${name}:start`);
        await tick();
        await tick();
        log.push(`${name}:end`);
        return name;
      });
    const results = await Promise.all([
      step("d1", "a1"),
      step("d1", "a2"),
      step("d2", "b1"),
      step("d1", "a3"),
    ]);
    expect(results).toEqual(["a1", "a2", "b1", "a3"]);
    const d1 = log.filter(e => e.startsWith("a"));
    // MUTATION: no lane — a2 starts before a1 ends.
    expect(d1).toEqual(["a1:start", "a1:end", "a2:start", "a2:end", "a3:start", "a3:end"]);
    // Another device is not held behind d1's steps.
    expect(log.indexOf("b1:start")).toBeLessThan(log.indexOf("a1:end"));
  });

  it("a step that throws releases the lane, and its error reaches its own caller", async () => {
    const failing = inSessionSendLane(ME, PEER, "d1", async () => {
      await tick();
      throw new Error("seal refused");
    });
    const next = inSessionSendLane(ME, PEER, "d1", async () => "ran");
    await expect(failing).rejects.toThrow("seal refused");
    await expect(next).resolves.toBe("ran");
  });
});

describe("inSessionSendLanes (several devices)", () => {
  const { inSessionSendLanes } = jest.requireActual<
    typeof import("@/data/crypto/v2/sessionSendLane")
  >("@/data/crypto/v2/sessionSendLane");
  const tick = () => new Promise(r => setImmediate(r));
  const dev = (deviceId: string) => ({ userId: PEER, deviceId });

  it("takes every lane in one order: {A,B} and {B,A} at once never wait on each other", async () => {
    const log: string[] = [];
    const step = (name: string, devices: string[]) =>
      inSessionSendLanes(ME, devices.map(dev), async () => {
        log.push(`${name}:start`);
        await tick();
        await tick();
        log.push(`${name}:end`);
        return name;
      });
    // MUTATION: lanes taken in the order given — AB holds A, BA holds B, and both wait for ever.
    const both = Promise.all([step("ab", ["a", "b"]), step("ba", ["b", "a"]), step("c", ["c"])]);
    const timedOut = new Promise(r => setTimeout(() => r("deadlock"), 1_000));
    expect(await Promise.race([both, timedOut])).toEqual(["ab", "ba", "c"]);
    // One after the other on the devices they share; the third device beside them.
    expect(log.indexOf("ba:start")).toBeGreaterThan(log.indexOf("ab:end"));
    expect(log.indexOf("c:start")).toBeLessThan(log.indexOf("ab:end"));
  });

  it("a multi-device step waits for a single-device step on any of its devices", async () => {
    const log: string[] = [];
    let release!: () => void;
    const held = new Promise<void>(r => {
      release = r;
    });
    const single = inSessionSendLanes(ME, [dev("b")], async () => {
      log.push("single:start");
      await held;
      log.push("single:end");
    });
    const multi = inSessionSendLanes(ME, [dev("a"), dev("b")], async () => {
      log.push("multi:start");
    });
    await tick();
    await tick();
    expect(log).toEqual(["single:start"]);
    release();
    await Promise.all([single, multi]);
    expect(log).toEqual(["single:start", "single:end", "multi:start"]);
  });
});
