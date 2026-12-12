/**
 * A device ADDED to an existing account (device join: the Pixel approves the iPhone) shows the
 * account's contacts (its DM conversations) and its private groups after its first sync.
 * History is not owed (a new device starts from its admission); the relations themselves are.
 *
 * Seen on phones: account A on a Pixel with DM contacts and private
 * groups; an iPhone XR joined as a new device of A, the Pixel approved it. On the XR only the
 * PUBLIC group showed (that one comes from the server snapshot, `sync-backfill`).
 *
 *   1. contacts: the new device lists the account records whole (`ensureListed`, at serving).
 *      The `contact` projection wrote the `contacts` row only, and the DIRECT conversation the
 *      chat list reads came only from the own copies of the moment. A record LAID from another
 *      device now lays its conversation too (`layDmFromRecord`), forward only.
 *   2. private groups: a sibling learned a group only from the `group.secret` deposited when
 *      the account's own genesis or accept landed, to the siblings of that moment. A device a
 *      recorded head adds is now owed the groups (`group_log_sibling_handover`), and the
 *      PRIMARY hands each live group's current secret to it alone once it serves the account
 *      (its own door pool laid), through the own-devices deposit.
 *
 * STANDING IN (stated): the records server (a map, as in account-records.test.ts); for the
 * groups, the world of group-log-composition.test.ts (fake rosters, every pair holds a live
 * door, an own-door control reaches the siblings that exist when it is delivered — or the one
 * device it names —, the token wallet the double issues, jobs drained by the test, "serves"
 * a set the test fills). What each device runs is what CompositionRoot runs:
 * `accountRecords.start()`, and `GroupLogDuties.onOwnRosterRecorded(false)` /
 * `onOwnDeviceDoors()`.
 */
import { heldAccountSigner } from "../helpers/accountSigner";
import { ed25519PublicKey, ed25519Sign, sha256 } from "@/data/crypto/core";
import { hexOf } from "@/data/crypto/v2/glogWire";
import type { RosterHead } from "@/data/crypto/v2/glogState";
import type { ContactBody } from "@/data/crypto/v2/accountRecord";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { SenderKeyRepository } from "@/data/repositories/SenderKeyRepository";
import type { GroupFlowsRuntime } from "@/core/use-cases/groups/groupFlowsRuntime";
import { createPrivateGroup, GRP_CONTROL_OP } from "@/core/use-cases/groups/privateGroupFlows";
import { groupFlowPlanner } from "@/core/use-cases/groups/groupFlowAppliers";
import { makeRow } from "../helpers/outbox";
import { projectDm } from "@/core/use-cases/dm/dmRelation";
import { OWN_DEVICE_DOORS_LAID } from "@/infrastructure/records/recordProjections";
import { readGroupLogControl } from "@/infrastructure/grouplog/control";
import { GroupLogStore } from "@/infrastructure/grouplog/GroupLogStore";
import { GROUP_LOG_APPEND_OP } from "@/infrastructure/grouplog/GroupLogWriter";
import type { GroupPeerPort, PeerDoorProof } from "@/infrastructure/grouplog/ports";
import {
  buildGroupLogStack,
  GroupLogDuties,
  type GroupLogStack,
} from "@/infrastructure/grouplog/wiring";
import type { Tx } from "@/infrastructure/db";
import type { OutboxRow, RpcClient } from "@/infrastructure/sync/types";
import { RpcError } from "@/infrastructure/sync/types";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeRecords, type RecordsHarness } from "../helpers/accountRecords";
import { cert, T0, TIER_KEY } from "../helpers/groupFixtures";
import { GroupLogDouble, TEST_GLOG_RECEIPT_PUB } from "../helpers/groupLogDouble";
import {
  accountOf,
  deviceSeedOf,
  fakeClaims,
  FakeRosters,
  recordOwnRosterSeen,
  identityOf,
  type User,
} from "../helpers/groupLogWorld";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { plainOwnSeal } from "../helpers/ownSealDouble";

// ─────────────────────────────────────────────────────────────────────────────
// 1. contacts
// ─────────────────────────────────────────────────────────────────────────────

const A = "user-a-0000000000000000000000000001";
const B = "user-b-0000000000000000000000000002";
const DM = "dm-ab-0000-4000-8000-000000000001";

/** The server's `account-records.*`: one row per record id, compare-and-set on its version. */
function recordServer(): Pick<RpcClient, "invoke"> & {
  rows: Map<string, { version: number; blob: string }>;
} {
  const rows = new Map<string, { version: number; blob: string }>();
  return {
    rows,
    invoke: (async (op: string, p: Record<string, unknown>) => {
      if (op === "account-record.put") {
        const id = p.record_id as string;
        const cur = rows.get(id);
        if ((cur?.version ?? 0) !== p.expected_version) {
          throw new RpcError({
            code: "RECORD_VERSION_CONFLICT" as never,
            message: "version",
            retryable: false,
            details: cur ? { version: cur.version, blob: cur.blob } : { version: 0 },
          });
        }
        const version = (cur?.version ?? 0) + 1;
        rows.set(id, { version, blob: p.blob as string });
        return { version };
      }
      if (op === "account-records.list") {
        const after = (p.after_record_id as string | undefined) ?? "";
        const ids = [...rows.keys()].filter(id => id > after).sort();
        const page = ids.slice(0, p.limit as number);
        return {
          records: page.map(id => ({ record_id: id, ...rows.get(id)! })),
          more: ids.length > page.length,
        };
      }
      throw new Error(`unexpected ${op}`);
    }) as unknown as RpcClient["invoke"],
  };
}

/** Every waiting record row, sent the way the flusher hands them over. */
async function flushRecords(f: LocalDbFixture, h: RecordsHarness): Promise<void> {
  const rows = f.raw
    .prepare(`SELECT * FROM outbox WHERE op = 'account-record.put' AND status = 'PENDING'`)
    .all() as unknown as OutboxRow[];
  for (const row of rows) {
    await h.sync.send(row);
    f.raw.prepare(`UPDATE outbox SET status = 'SYNCED' WHERE outbox_id = ?`).run(row.outbox_id);
  }
}

const directOf = (f: LocalDbFixture) =>
  f.raw
    .prepare(
      `SELECT conversation_id, conversation_type, status FROM conversations
        WHERE conversation_type = 'DIRECT'`,
    )
    .all();
const participantsOf = (f: LocalDbFixture, conv: string) =>
  f.raw
    .prepare(
      `SELECT user_id, acceptance_status FROM conversation_participants
        WHERE conversation_id = ? ORDER BY user_id`,
    )
    .all(conv);

const T_STATE = 1_700_000_000_000;
const contactOf = (state: ContactBody["state"]): ContactBody =>
  ({
    conversation_id: DM,
    generation: 1,
    state,
    state_at: T_STATE,
    doors_from_peer: [],
    doors_to_peer: [],
    exempt: { ghost_trail: false, wallet_cloak: false, voice_mask: false, set_at: 1 },
  }) as ContactBody;
const wipeOf = (f: LocalDbFixture) =>
  f.raw.prepare(`SELECT conversation_id, reason FROM conversation_wipes`).get();

describe("a device added to the account shows its contacts", () => {
  it("the new device lays the contact records it lists — and the DM chat the record stands for", async () => {
    const server = recordServer();

    // A1 (the Pixel): an ACTIVE contact with B, as `applyIncomingAccept` leaves it — the record
    // and its conversation projection in one transaction.
    const f1 = await makeLocalDb();
    const a1 = makeRecords(f1, { userId: A, deviceId: "device-pixel", rpc: server });
    const contact: ContactBody = {
      conversation_id: DM,
      generation: 1,
      state: "active",
      state_at: 1_700_000_000_000,
      doors_from_peer: [],
      doors_to_peer: [],
      exempt: { ghost_trail: false, wallet_cloak: false, voice_mask: false, set_at: 1 },
    } as ContactBody;
    await f1.db.runInTransaction(async tx => {
      await a1.sync.put("contact", B, contact, tx);
      await projectDm(tx as Tx, {
        selfUserId: A,
        peerUserId: B,
        conversationId: DM,
        state: "active",
        at: new Date(contact.state_at).toISOString(),
      });
    });
    await flushRecords(f1, a1);
    expect(directOf(f1)).toEqual([
      { conversation_id: DM, conversation_type: "DIRECT", status: "ACTIVE" },
    ]);

    // A2 (the XR): admitted by join, the same seed; at serving it lists the records whole.
    const f2 = await makeLocalDb();
    const a2 = makeRecords(f2, { userId: A, deviceId: "device-xr", rpc: server });
    a2.sync.start();
    await a2.settle();

    // The record is here, and so is its `contacts` row: the listing ran and laid it.
    expect(await a2.sync.read("contact", B)).toMatchObject({
      conversation_id: DM,
      state: "active",
    });
    expect(f2.raw.prepare(`SELECT peer_user_id, state FROM contacts`).all()).toEqual([
      { peer_user_id: B, state: "active" },
    ]);
    // What the chat list reads: the DIRECT conversation and its two participants.
    // FAILS TODAY: the `contact` projection (recordProjections.ts) writes `contacts` only;
    // `projectDm` is never called for a record laid from the server.
    expect(directOf(f2)).toEqual([
      { conversation_id: DM, conversation_type: "DIRECT", status: "ACTIVE" },
    ]);
    expect(participantsOf(f2, DM)).toEqual(
      [
        { user_id: A, acceptance_status: "ACCEPTED" },
        { user_id: B, acceptance_status: "ACCEPTED" },
      ].sort((x, y) => x.user_id.localeCompare(y.user_id)),
    );
    await f1.close();
    await f2.close();
  });

  it("a closed contact shows no chat on the new device, and erases the chat a sibling held", async () => {
    const server = recordServer();
    const f1 = await makeLocalDb();
    const a1 = makeRecords(f1, { userId: A, deviceId: "device-pixel", rpc: server });
    await f1.db.runInTransaction(tx => a1.sync.put("contact", B, contactOf("active"), tx));
    await flushRecords(f1, a1);

    // A sibling that already holds the DM (it listed the active record).
    const f2 = await makeLocalDb();
    const a2 = makeRecords(f2, { userId: A, deviceId: "device-xr", rpc: server });
    a2.sync.start();
    await a2.settle();
    expect(directOf(f2)).toHaveLength(1);

    // The Pixel closes it; the XR fetches the changed record.
    await f1.db.runInTransaction(tx => a1.sync.put("contact", B, contactOf("closed"), tx));
    await flushRecords(f1, a1);
    const [[recordId, { version }]] = [...server.rows.entries()];
    await a2.sync.noteChanged(recordId, version);
    await a2.settle();
    // MUTATION (closed never erases): the sibling's chat stays open after the close.
    expect(wipeOf(f2)).toEqual({ conversation_id: DM, reason: "deleted" });

    // A device added after the close lists the closed record: no chat, no wipe to arm.
    const f3 = await makeLocalDb();
    const a3 = makeRecords(f3, { userId: A, deviceId: "device-third", rpc: server });
    a3.sync.start();
    await a3.settle();
    expect(await a3.sync.read("contact", B)).toMatchObject({ state: "closed" });
    // MUTATION (closed projected as a request): a chat for a relation that ended.
    expect(directOf(f3)).toEqual([]);
    expect(wipeOf(f3)).toBeUndefined();
    for (const f of [f1, f2, f3]) await f.close();
  });

  it("an older record does not turn an open chat back into a request", async () => {
    const server = recordServer();
    // The Pixel asked B: its record says requested_out, on the server.
    const f1 = await makeLocalDb();
    const a1 = makeRecords(f1, { userId: A, deviceId: "device-pixel", rpc: server });
    await f1.db.runInTransaction(tx => a1.sync.put("contact", B, contactOf("requested_out"), tx));
    await flushRecords(f1, a1);

    // The XR heard the accept first, by its own copy (`applyIncomingAccept`, own): ACTIVE here,
    // while the record that says so has not reached the server yet.
    const f2 = await makeLocalDb();
    const a2 = makeRecords(f2, { userId: A, deviceId: "device-xr", rpc: server });
    await f2.db.runInTransaction(tx =>
      projectDm(tx as Tx, {
        selfUserId: A,
        peerUserId: B,
        conversationId: DM,
        state: "active",
        at: new Date(T_STATE).toISOString(),
      }),
    );
    a2.sync.start();
    await a2.settle();
    expect(await a2.sync.read("contact", B)).toMatchObject({ state: "requested_out" });
    // MUTATION (no forward-only guard): PENDING_ACCEPTANCE, B back to PENDING.
    expect(directOf(f2)).toEqual([
      { conversation_id: DM, conversation_type: "DIRECT", status: "ACTIVE" },
    ]);
    expect(participantsOf(f2, DM)).toContainEqual({ user_id: B, acceptance_status: "ACCEPTED" });
    for (const f of [f1, f2]) await f.close();
  });

  it("this device's own put lays no conversation of its own: the act that put it does", async () => {
    const f = await makeLocalDb();
    const h = makeRecords(f, { userId: A, rpc: recordServer() });
    await f.db.runInTransaction(tx => h.sync.put("contact", B, contactOf("active"), tx));
    // MUTATION (projected on a local put too): the close's own reason (`peer_vanished`) would be
    // armed as "deleted" by the put before the act's `eraseDm`, which then changes nothing.
    expect(directOf(f)).toEqual([]);
    await f.close();
  });

  it("another device's door pool laid here says that device serves the account", async () => {
    const server = recordServer();
    const f1 = await makeLocalDb();
    const a1 = makeRecords(f1, { userId: A, deviceId: "device-xr", rpc: server });
    await f1.db.runInTransaction(tx =>
      a1.sync.put("door-pool", "device-xr", { doors: [], qr: [] }, tx),
    );
    await flushRecords(f1, a1);
    const f2 = await makeLocalDb();
    const a2 = makeRecords(f2, { userId: A, deviceId: "device-pixel", rpc: server });
    let heard = 0;
    f2.emitter.on(OWN_DEVICE_DOORS_LAID, () => void heard++);
    a2.sync.start();
    await a2.settle();
    // MUTATION (not announced): a hand-over owed to the XR waits for the next day's pass.
    expect(heard).toBe(1);
    for (const f of [f1, f2]) await f.close();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. private groups
// ─────────────────────────────────────────────────────────────────────────────

const CONV = "7a1c2b0e-3f4a-4b5c-8d9e-0a1b2c3d4e60";

interface Device {
  user: User;
  deviceId: string;
  account: string;
  db: TestDb;
  store: GroupLogStore;
  outbox: OutboxRepository;
  stack: GroupLogStack;
  rt: GroupFlowsRuntime;
  duties: GroupLogDuties;
}

interface Mail {
  from: Device;
  to: string;
  own: boolean;
  /** An own copy named to one device alone (the hand-over to a new own device). */
  toDevice: string | null;
  type: string;
  body: Record<string, unknown>;
}

/** group-log-composition.test.ts's world, with each device's `GroupLogDuties` as at serving. */
class World {
  clock = T0;
  readonly double = new GroupLogDouble(() => this.clock);
  readonly rosters = new FakeRosters();
  readonly devices: Device[] = [];
  readonly mail: Mail[] = [];
  readonly jobs: Array<() => Promise<unknown>> = [];
  /** Devices that serve the account: their own `door-pool` record laid on every sibling. */
  readonly serving = new Set<string>();
  /** Every `group.secret` deposited, by sender and the device it was named to. */
  readonly secretsSent: Array<{ from: string; toDevice: string | null }> = [];
  /** The root mail handed with the groups, in the same transaction. */
  readonly profileHandovers: Array<{ from: string; toDevice: string }> = [];

  device(user: User, deviceId: string): Device {
    return this.devices.find(d => d.user === user && d.deviceId === deviceId)!;
  }

  add(user: User, deviceId: string): Device {
    const db = makeTestDb();
    // The head as the review records it, while this device's database is open.
    let open = true;
    const close = db.close;
    db.close = () => {
      open = false;
      close();
    };
    this.rosters.mirrorSeen(user, (a, v, ids) => {
      if (open) recordOwnRosterSeen(db.raw, a, v, ids);
    });
    const account = accountOf(user);
    const store = new GroupLogStore();
    const outbox = new OutboxRepository(db, account);
    const nowMs = () => this.clock;
    const d = { user, deviceId, account, db, store, outbox } as unknown as Device;
    const roster = {
      head: () => this.rosters.head(user),
      linksSince: (h: RosterHead | null) => this.rosters.linksSince(user, h),
      deviceIds: () => this.rosters.devices(user),
      isPrimary: () => deviceId === "d1",
      // This world's heads carry no approvals: the primary hands every device over (N3's
      // second source; the admitter's turn is own-sibling-handover-retry.test.ts's).
      admitterOf: () => null,
      refresh: async () => undefined,
    };
    d.stack = buildGroupLogStack({
      db,
      store,
      outbox,
      transport: this.double,
      tokens: {
        writeTokens: async n => this.double.issue(n),
        readToken: async () => this.double.issue(1)[0],
      },
      identity: heldAccountSigner(identityOf(user)),
      selfUserId: account,
      claims: fakeClaims(this.rosters),
      roster: roster as never,
      device: {
        deviceId,
        credential: () => new TextEncoder().encode(`fake-credential:${user}:${deviceId}`),
        sign: m => ed25519Sign(deviceSeedOf(user, deviceId), m),
      },
      // No `group-keys` record: the group index is out of a join's reach anyway (it reads with `R`).
      groupKeys: {
        current: () => ({ kind: "none" }),
        index: () => null,
        reload: async () => undefined,
      } as never,
      peers: this.peerPort(d) as never,
      ruleContext: () => ({ tierKey: TIER_KEY.publicKey }),
      receiptKeys: () => [TEST_GLOG_RECEIPT_PUB],
      profile: async () => ({ bytes: new Uint8Array(0), stamp: "" }),
      onPeerProfile: async () => ({ after: () => undefined }),
      ownDeviceKey: async id =>
        this.rosters.devices(user).includes(id)
          ? { kind: "key" as const, key: ed25519PublicKey(deviceSeedOf(user, id)) }
          : { kind: "unknown" as const },
      nowMs,
      random: () => 0.5,
      afterCommit: (_tx, work) => void this.jobs.push(work),
      ownSeal: plainOwnSeal,
      senderKeys: new SenderKeyRepository(db as never),
      readdress: async () => undefined,
      tellInvitation: async () => undefined,
      run: (_label, work) => void this.jobs.push(work),
      after: () => () => undefined,
      onFailed: () => undefined,
    });
    d.rt = {
      db: db as never,
      selfUserId: account,
      accountPublicKey: identityOf(user).publicKey,
      store,
      outbox,
      log: async () => d.stack,
      ruleContext: () => ({ tierKey: TIER_KEY.publicKey }),
      accountKeyOf: async u => {
        const x = (["own", "adm", "m1", "m2", "m3"] as User[]).find(v => accountOf(v) === u)!;
        return identityOf(x).publicKey;
      },
      verifiedRosterHead: async u => {
        const x = (["own", "adm", "m1", "m2", "m3"] as User[]).find(v => accountOf(v) === u)!;
        return this.rosters.head(x);
      },
      certOf: async u => cert(u, "PREMIUM"),
      records: {} as never,
      now: nowMs,
    };
    // What CompositionRoot starts at serving (`runGroupLogStart`): the duties. A join keeps no
    // way-back keys (`recoveryKeyOpen(…, "recovery")` alone keeps them), so the way back is "none".
    d.duties = new GroupLogDuties({
      db,
      store,
      stack: d.stack,
      wallet: { prefetchDue: async () => ({ nextAtMs: this.clock + 86_400_000 }) },
      wayBack: { run: async () => "none" } as never,
      peers: { dropPinnedNoticeDoors: async () => 0 },
      vanishedMembers: { pass: async () => undefined },
      roster: roster as never,
      selfDeviceId: deviceId,
      ownDeviceServes: async id => this.serving.has(`${user}:${id}`),
      selfUserId: account,
      handOverProfile: async (id: string) => {
        this.profileHandovers.push({ from: deviceId, toDevice: id });
        return { prefix: `p:${id}:`, groupsHanded: async () => {} };
      },
      handOverArchiveKeys: async () => 0,
      nowMs,
      random: () => 0.5,
      setTimer: () => null,
      clearTimer: () => undefined,
      run: (_label, work) => void this.jobs.push(work),
    });
    this.devices.push(d);
    return d;
  }

  private peerPort(self: Device): GroupPeerPort {
    const userOf = (a: string): User =>
      (["own", "adm", "m1", "m2", "m3"] as User[]).find(v => accountOf(v) === a)!;
    const proof = (peer: User): PeerDoorProof => ({
      accountPublicKey: identityOf(peer).publicKey,
      rosterHead: this.rosters.head(peer),
      recoveryPub: this.rosters.recoveryPub(peer),
      devices: new Map(
        this.rosters.devices(peer).map(x => [x, ed25519PublicKey(deviceSeedOf(peer, x))]),
      ),
    });
    const door = (peer: string) => ({
      doorId: hexOf(sha256(new TextEncoder().encode(`${self.account}>${peer}`))).slice(0, 24),
      token: `tok-${self.account}-${peer}`,
      expiresMin: Math.floor(this.clock / 60_000) + 7 * 1440,
      issuerDevice: self.deviceId,
    });
    return {
      hasLiveDoorFrom: async () => true,
      roads: async () => ({ from: true, to: true }),
      handedDoorLive: async () => true,
      handDoorFor: async (_tx: Tx, peer: string) => ({ door: door(peer) }),
      proveDoor: async (_door: unknown, peer: string) => proof(userOf(peer)),
      adoptDoorFrom: async () => undefined,
      isBlocked: async () => false,
      removalCut: async () => undefined,
      rehandAfterRevocation: async () => undefined,
      sendControl: async (_tx: Tx, peer: string, type: string, body: Record<string, unknown>) => {
        this.mail.push({ from: self, to: peer, own: false, toDevice: null, type, body });
        return `mail-${this.mail.length}`;
      },
      sendToOwnDevices: async (
        _tx: Tx,
        type: string,
        body: Record<string, unknown>,
        opts: { conversationId: string; toDevice?: string },
      ) => {
        const toDevice = opts.toDevice ?? null;
        if (type === "group.secret") this.secretsSent.push({ from: self.deviceId, toDevice });
        this.mail.push({ from: self, to: self.account, own: true, toDevice, type, body });
      },
      dropPinnedNoticeDoors: async () => 0,
    } as never;
  }

  private async pump(d: Device): Promise<boolean> {
    const row = await d.db.get<OutboxRow>(
      `SELECT * FROM outbox WHERE op = ? AND user_id = ? AND status IN ('PENDING','INFLIGHT')
        ORDER BY enqueued_at, rowid LIMIT 1`,
      [GROUP_LOG_APPEND_OP, d.account],
    );
    if (!row) return false;
    if (row.status === "INFLIGHT") {
      await d.db.execute(`UPDATE outbox SET status = 'PENDING' WHERE outbox_id = ?`, [
        row.outbox_id,
      ]);
    }
    await d.outbox.claimForStart(row.outbox_id);
    await d.stack.writer.run((await d.outbox.findById(row.outbox_id))!);
    return true;
  }

  private async deliver(): Promise<number> {
    let n = 0;
    for (const m of this.mail.splice(0)) {
      const targets = this.devices.filter(
        d =>
          d.account === m.to &&
          (!m.own || d.deviceId !== m.from.deviceId) &&
          (m.toDevice === null || d.deviceId === m.toDevice),
      );
      const c = readGroupLogControl(m.type, m.body);
      for (const t of targets) {
        n++;
        await t.db.runInTransaction(tx =>
          t.stack.runtime.onControl(
            { userId: m.from.account, deviceId: m.from.deviceId },
            c,
            tx as never,
          ),
        );
      }
    }
    return n;
  }

  async settle(rounds = 40): Promise<void> {
    for (let i = 0; i < rounds; i++) {
      let moved = false;
      for (const d of this.devices) while (await this.pump(d)) moved = true;
      while (this.jobs.length) {
        moved = true;
        await this.jobs.shift()!();
      }
      if ((await this.deliver()) > 0) moved = true;
      for (const d of this.devices) {
        const followed = await d.db.get<{ n: number }>(
          `SELECT COUNT(*) AS n FROM group_logs WHERE conversation_id = ? AND state = 'live'`,
          [CONV],
        );
        if (followed?.n) {
          for (const r of await d.stack.reader.catchUp(CONV)) {
            if (r.entriesApplied > 0) moved = true;
            await d.stack.runtime.afterReport(CONV, r);
          }
        }
      }
      if (!moved) return;
    }
    throw new Error("the world did not settle");
  }
}

const logState = (d: Device) =>
  d.db.raw.prepare(`SELECT state FROM group_logs WHERE conversation_id = ?`).get(CONV) as
    { state: string } | undefined;
const ownRow = (d: Device) =>
  d.db.raw
    .prepare(
      `SELECT role, acceptance_status FROM conversation_participants
        WHERE conversation_id = ? AND user_id = ?`,
    )
    .get(CONV, d.account) as { role: string; acceptance_status: string } | undefined;

describe("a device added to the account shows its private groups", () => {
  let w: World;
  afterEach(() => {
    for (const d of w.devices) d.db.close();
  });

  it("control: a sibling that exists when the group is created follows it", async () => {
    w = new World();
    const own1 = w.add("own", "d1");
    const own2 = w.add("own", "d2");
    await createPrivateGroup(own1.rt, {
      creatorUserId: accountOf("own"),
      name: "Trip",
      memberUserIds: [],
      conversationId: CONV,
    });
    await w.settle();
    expect(logState(own2)).toEqual({ state: "live" });
    expect(ownRow(own2)).toMatchObject({ role: "OWNER", acceptance_status: "ACCEPTED" });
  });

  const create = async (d: Device) => {
    await createPrivateGroup(d.rt, {
      creatorUserId: accountOf("own"),
      name: "Trip",
      memberUserIds: [],
      conversationId: CONV,
    });
    await w.settle();
    expect(logState(d)).toEqual({ state: "live" });
    // What follows counts only the hand-overs (the create told the siblings of its moment).
    w.secretsSent.length = 0;
  };

  it("a sibling added AFTER the group exists is handed it by the primary once it serves", async () => {
    w = new World();
    const own1 = w.add("own", "d1");
    w.serving.add("own:d1");
    w.rosters.next("own", ["d1"]);
    await create(own1);

    // The XR joins: a new head of own's roster lists it, the Pixel's review records that head
    // (OWN_ROSTER_RECORDED → onOwnRosterRecorded(false)). The XR does not serve yet.
    w.rosters.next("own", ["d1", "d3"]);
    const own3 = w.add("own", "d3");
    await own1.duties.onOwnRosterRecorded(false);
    await w.settle();
    // MUTATION (no serving check): sent to a device with no mailbox, and lost.
    expect(w.secretsSent).toEqual([]);
    expect(logState(own3)).toBeUndefined();

    // The XR serves: its door pool is laid on the Pixel, which hands it the group.
    w.serving.add("own:d3");
    // MUTATION (the doors' arrival not a trigger): owed until the next day's pass.
    expect(await own1.duties.onOwnDeviceDoors()).toBe(1);
    await w.settle();
    expect(w.secretsSent).toEqual([{ from: "d1", toDevice: "d3" }]);
    // The root mail rides the same hand-over (its arrival reads the keyring of contacts' keys).
    // MUTATION (handOverProfile left out of the transaction): nothing here, and the new device
    // shows no name and every contact as "User".
    expect(w.profileHandovers).toEqual([{ from: "d1", toDevice: "d3" }]);
    expect(logState(own3)).toEqual({ state: "live" });
    expect(ownRow(own3)).toMatchObject({ role: "OWNER", acceptance_status: "ACCEPTED" });
    // Handed once: a later fact sends nothing more.
    expect(await own1.duties.onOwnDeviceDoors()).toBe(0);
    await own1.duties.onOwnRosterRecorded(false);
    expect(w.secretsSent).toHaveLength(1);
  });

  it("a sibling that is not the primary hands nothing", async () => {
    w = new World();
    const own1 = w.add("own", "d1");
    const own2 = w.add("own", "d2");
    w.rosters.next("own", ["d1", "d2"]);
    await create(own1);
    expect(logState(own2)).toEqual({ state: "live" });

    w.rosters.next("own", ["d1", "d2", "d3"]);
    const own3 = w.add("own", "d3");
    w.serving.add("own:d3");
    // d2 is not the primary (the head names d1): it notes the new device and sends nothing.
    await own2.duties.onOwnRosterRecorded(false);
    await own2.duties.onOwnDeviceDoors();
    await w.settle();
    // MUTATION (every own device hands over): d2's secret to d3.
    expect(w.secretsSent).toEqual([]);
    expect(logState(own3)).toBeUndefined();
    // The primary does.
    await own1.duties.onOwnRosterRecorded(false);
    await w.settle();
    expect(logState(own3)).toEqual({ state: "live" });
    expect(w.secretsSent.filter(x => x.toDevice === "d3")).toEqual([
      { from: "d1", toDevice: "d3" },
    ]);
  });

  it("a device the head no longer lists is never handed the groups", async () => {
    w = new World();
    const own1 = w.add("own", "d1");
    w.rosters.next("own", ["d1"]);
    await create(own1);

    w.rosters.next("own", ["d1", "d3"]);
    const own3 = w.add("own", "d3");
    await own1.duties.onOwnRosterRecorded(false); // owed, not serving yet
    // Removed before it served; its pool lands late (or a stale event).
    w.rosters.next("own", ["d1"]);
    await own1.duties.onOwnRosterRecorded(false);
    w.serving.add("own:d3");
    await own1.duties.onOwnDeviceDoors();
    await w.settle();
    // MUTATION (a dropped device kept owed): the group's secret sealed to a removed device.
    expect(w.secretsSent.filter(x => x.toDevice === "d3")).toEqual([]);
    expect(logState(own3)).toBeUndefined();
  });
});

describe("the own-device deposit names one device (the hand-over's row)", () => {
  const rowOf = (payload: Record<string, unknown>) =>
    makeRow({
      op: GRP_CONTROL_OP,
      conversation_id: CONV,
      payload: JSON.stringify({
        type: "group.secret-want",
        peer_user_id: accountOf("own"),
        event_id: "0".repeat(32),
        body: {},
        ...payload,
      }),
    });

  it("plans an own copy naming a device for that device alone", async () => {
    const plan = await groupFlowPlanner().plan(
      rowOf({ own_copy: true, to_device_id: "d3" }),
      {} as never,
    );
    // MUTATION (the device not carried): the scheduler seals it to every own device.
    expect(plan.toDevice).toEqual({ userId: accountOf("own"), deviceId: "d3" });
    const all = await groupFlowPlanner().plan(rowOf({ own_copy: true }), {} as never);
    expect(all.toDevice).toBeUndefined();
  });

  it("refuses a named device on a row that is not an own copy", async () => {
    await expect(
      groupFlowPlanner().plan(rowOf({ own_copy: false, to_device_id: "d3" }), {} as never),
    ).rejects.toThrow("to_device_id without own_copy");
  });

  describe("the hand-over is owed until its deposit row settles", () => {
    const OWN = accountOf("own");
    const settled = async (outcome: "sent" | "refused" | "parked", head: string[]) => {
      const db = makeTestDb();
      db.raw
        .prepare(
          `INSERT INTO own_roster_seen (user_id, roster_version, device_ids, seen_at) VALUES (?, 2, ?, '')`,
        )
        .run(OWN, head.join(","));
      // Queued: the device was marked handed in the transaction that queued the row.
      db.raw
        .prepare(
          `INSERT INTO group_log_sibling_handover (device_id, state, noted_at_ms) VALUES ('d3', 'handed', 1)`,
        )
        .run();
      const row = makeRow({
        op: GRP_CONTROL_OP,
        conversation_id: CONV,
        payload: JSON.stringify({
          type: "group.secret",
          peer_user_id: OWN,
          event_id: "0".repeat(32),
          own_copy: true,
          to_device_id: "d3",
          body: {},
        }),
      });
      await db.runInTransaction(tx =>
        groupFlowPlanner().onPeerJobsSettled(row, outcome, tx as never),
      );
      const state = db.raw
        .prepare(`SELECT state FROM group_log_sibling_handover WHERE device_id = 'd3'`)
        .get() as { state: string } | undefined;
      db.close();
      return state?.state ?? "none";
    };

    it("delivered: handed", async () => {
      expect(await settled("sent", ["d1", "d3"])).toBe("handed");
      // Parked: the boot sends the same row again; still handed by it.
      expect(await settled("parked", ["d1", "d3"])).toBe("handed");
    });

    it("refused (no-device) while the head lists the device: owed again", async () => {
      // MUTATION (nothing done on a refusal): handed, and the device never holds the group.
      expect(await settled("refused", ["d1", "d3"])).toBe("owed");
    });

    it("refused after the device left the head: the debt is dropped", async () => {
      // MUTATION (re-owed whatever the head says): owed to a removed device.
      expect(await settled("refused", ["d1"])).toBe("none");
    });

    it("re-owed, it is handed again by the primary's next fact", async () => {
      const w = new World();
      const own1 = w.add("own", "d1");
      w.rosters.next("own", ["d1"]);
      await createPrivateGroup(own1.rt, {
        creatorUserId: accountOf("own"),
        name: "Trip",
        memberUserIds: [],
        conversationId: CONV,
      });
      await w.settle();
      w.secretsSent.length = 0;
      w.rosters.next("own", ["d1", "d3"]);
      w.add("own", "d3");
      w.serving.add("own:d3");
      await own1.duties.onOwnRosterRecorded(false);
      expect(w.secretsSent).toEqual([{ from: "d1", toDevice: "d3" }]);
      // Its row refused at planning: owed again, in the settling transaction.
      own1.db.raw
        .prepare(
          `INSERT OR REPLACE INTO own_roster_seen (user_id, roster_version, device_ids, seen_at) VALUES (?, 3, 'd1,d3', '')`,
        )
        .run(accountOf("own"));
      await own1.db.runInTransaction(tx =>
        own1.store.siblingHandoverRefused(accountOf("own"), "d3", 0, tx as never),
      );
      expect(await own1.duties.onOwnDeviceDoors()).toBe(1);
      expect(w.secretsSent).toHaveLength(2);
      for (const d of w.devices) d.db.close();
    });
  });
});
