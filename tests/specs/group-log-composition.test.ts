/**
 * A private group IS its log, end to end on the double: the screens'
 * flows (`privateGroupFlows.ts`) over the real stack (`buildGroupLogStack`: applier, builder,
 * reader, writer, reach, member keys, runtime) on real SQLite, TWO devices per account, the
 * server played by `GroupLogDouble`. Nothing of the old group chain is involved.
 *
 *   create (own/d1)            the genesis is projected at once and lands; own/d2 is handed the
 *                              member secret (own-door) and follows as a sibling;
 *   invite (own/d1 → m1)       the invite entry records m1's verified roster head (Rev. 25 #4);
 *                              once it lands, `glog.invite` reaches BOTH of m1's devices, which
 *                              start the log as anchor readers and show the invitation;
 *   accept (m1/d1)             its claim carries roster links from the invited head only; the
 *                              admins' rekey wraps m1 under its member secret; m1/d2 opens it
 *                              with the secret m1/d1 handed it;
 *   message                    every device binds sender keys to the same membership hash,
 *                              which now lists m1; own's sealed-before-accept key is judged
 *                              against the history; own owes m1 the bounded re-address;
 *   remove (own/d1 → m1)       m1's devices are told, judge the removal, and erase the group;
 *                              the owner's devices rotate their sender keys and a key m1 holds
 *                              is refused as a non-member's from then on.
 *
 * STANDING IN (stated): the roster chain (`FakeRosters`), the pair doors (every pair holds a
 * live door; a control is delivered to every device of its account, an own-door control to the
 * sender's siblings), the token wallet (the double issues), the jobs (a queue drained by the
 * test).
 */
import { heldAccountSigner } from "../helpers/accountSigner";
import {
  ed25519PublicKey,
  ed25519Sign,
  glogOwnerKeys,
  glogRecoveryKeys,
  randomBytes,
  sha256,
} from "@/data/crypto/core";
import { hexOf } from "@/data/crypto/v2/glogWire";
import type { RosterHead } from "@/data/crypto/v2/glogState";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { SenderKeyRepository } from "@/data/repositories/SenderKeyRepository";
import { SENDER_KEY_ROTATION_REASON } from "@/infrastructure/grouplog/GroupLogApplier";
import type { GroupFlowsRuntime } from "@/core/use-cases/groups/groupFlowsRuntime";
import {
  acceptPrivateInvitation,
  changePrivateRole,
  createPrivateGroup,
  leavePrivateGroup,
  removePrivateMember,
  transferPrivateOwnership,
} from "@/core/use-cases/groups/privateGroupFlows";
import {
  deriveGroupKeys,
  GroupKeysSource,
  keepWayBackKeys,
} from "@/infrastructure/grouplog/groupKeys";
import { ownerRootAmong } from "@/infrastructure/grouplog/ownerKeys";
import { readGroupLeaving } from "@/core/use-cases/groups/groupLeaving";
import { logger } from "@/infrastructure/logger";
import {
  GroupLogReach,
  type GroupLogReachDeps,
  type OwnDeviceKey,
} from "@/infrastructure/grouplog/GroupLogReach";
import { emptyPeer } from "@/infrastructure/grouplog/GroupLogStore";
import { GlogBadSignatureError } from "@/infrastructure/grouplog/transport";
import { readGroupLogControl } from "@/infrastructure/grouplog/control";
import { GroupLogStore } from "@/infrastructure/grouplog/GroupLogStore";
import {
  GROUP_LOG_APPEND_OP,
  type GroupLogFailure,
} from "@/infrastructure/grouplog/GroupLogWriter";
import { judgeBoundSenderKey, senderKeyBinding } from "@/infrastructure/grouplog/glogBindings";
import type { GroupPeerPort, PeerDoorProof } from "@/infrastructure/grouplog/ports";
import {
  buildGroupLogStack,
  GroupLogWayBack,
  type GroupLogStack,
} from "@/infrastructure/grouplog/wiring";
import type { Tx } from "@/infrastructure/db";
import type { OutboxRow } from "@/infrastructure/sync/types";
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

const CONV = "0b5c1d2e-3f40-4a5b-8c6d-7e8f9a0b1c2d";

interface Device {
  user: User;
  deviceId: "d1" | "d2";
  account: string;
  db: TestDb;
  store: GroupLogStore;
  outbox: OutboxRepository;
  stack: GroupLogStack;
  rt: GroupFlowsRuntime;
  readdressed: string[][];
  failures: GroupLogFailure[];
}

interface Mail {
  from: Device;
  to: string;
  own: boolean;
  type: string;
  body: Record<string, unknown>;
}

class Composition {
  clock = T0;
  readonly double = new GroupLogDouble(() => this.clock);
  readonly rosters = new FakeRosters();
  readonly devices: Device[] = [];
  readonly mail: Mail[] = [];
  readonly jobs: Array<() => Promise<unknown>> = [];
  /** What an account's slot carries, and what names it (`GroupLogReachDeps.profile`). */
  readonly slotProfiles = new Map<string, { bytes: Uint8Array; stamp: string }>();
  /** Every co-member profile an accepted slot handed over, with the device that read it. */
  readonly peerProfiles: Array<{ reader: string; accountId: string; profile: Uint8Array }> = [];
  /** A sibling's signing key as each device resolves it; a test replaces it to withhold one. */
  ownDeviceKey: (user: User, deviceId: string) => Promise<OwnDeviceKey> = async (user, id) =>
    this.rosters.devices(user).includes(id)
      ? { kind: "key", key: ed25519PublicKey(deviceSeedOf(user, id)) }
      : { kind: "unknown" };

  device(user: User, deviceId: "d1" | "d2"): Device {
    return this.devices.find(d => d.user === user && d.deviceId === deviceId)!;
  }

  /** `R` of an account with recovery words: its devices hold the `group-keys` record. */
  readonly recovery = new Map<User, Uint8Array>();
  /**
   * The R an account's `group-keys` record was made from when it is NOT the account's own
   * (a vault replaced before its confirm, an admission through another account's
   * infra); its roster still commits to `recovery`'s.
   */
  readonly recordFrom = new Map<User, Uint8Array>();
  /** Every account holds a paid plan's certificate (a promotion or a hand-over asks one). */
  paid = false;
  /** U(0, 1) of the stacks: a constant unless a test needs fresh signed-call counters. */
  random: () => number = () => 0.5;

  add(user: User, deviceId: "d1" | "d2"): Device {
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
    const d = {
      user,
      deviceId,
      account,
      db,
      store,
      outbox,
      readdressed: [],
      failures: [],
    } as unknown as Device;
    const peers = this.peerPort(d);
    const roster = {
      head: () => this.rosters.head(user),
      linksSince: (h: RosterHead | null) => this.rosters.linksSince(user, h),
      deviceIds: () => this.rosters.devices(user),
      isPrimary: () => deviceId === "d1",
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
      groupKeys: this.recovery.has(user)
        ? recordSource(this.recovery.get(user)!, account, this.recordFrom.get(user))
        : ({
            current: () => ({ kind: "none" }),
            index: () => null,
            reload: async () => undefined,
          } as never),
      peers: peers as never,
      ruleContext: () => ({ tierKey: TIER_KEY.publicKey }),
      receiptKeys: () => [TEST_GLOG_RECEIPT_PUB],
      profile: async () =>
        this.slotProfiles.get(account) ?? { bytes: new Uint8Array(0), stamp: "" },
      onPeerProfile: async (accountId, profile) => {
        this.peerProfiles.push({ reader: `${user}/${deviceId}`, accountId, profile });
        return { after: () => undefined };
      },
      ownDeviceKey: id => this.ownDeviceKey(user, id),
      nowMs,
      random: () => this.random(),
      afterCommit: (_tx, work) => void this.jobs.push(work),
      ownSeal: plainOwnSeal,
      senderKeys: new SenderKeyRepository(db as never),
      readdress: async (_conv, joined) => void d.readdressed.push(joined),
      tellInvitation: async () => undefined,
      run: (_label, work) => void this.jobs.push(work),
      after: () => () => undefined,
      onFailed: f => void d.failures.push(f),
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
      certOf: async u => (this.paid ? cert(u, "PREMIUM") : null),
      records: {} as never,
      now: nowMs,
    };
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
      ownStandingDevices: async () => null,
      roads: async () => ({ from: true, to: true, handing: false }),
      handedDoorLive: async () => true,
      handDoorFor: async (_tx: Tx, peer: string) => ({ door: door(peer) }),
      proveDoor: async (_door: unknown, peer: string) => proof(userOf(peer)),
      adoptDoorFrom: async () => undefined,
      isBlocked: async () => false,
      removalCut: async () => undefined,
      rehandAfterRevocation: async () => undefined,
      sendControl: async (_tx: Tx, peer: string, type: string, body: Record<string, unknown>) => {
        this.mail.push({ from: self, to: peer, own: false, type, body });
        return `mail-${this.mail.length}`;
      },
      sendToOwnDevices: async (_tx: Tx, type: string, body: Record<string, unknown>) => {
        this.mail.push({ from: self, to: self.account, own: true, type, body });
      },
      dropPinnedNoticeDoors: async () => 0,
    } as never;
  }

  /** Run the device's oldest unsettled group-log row. */
  async pump(d: Device): Promise<boolean> {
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
        d => d.account === m.to && (!m.own || d.deviceId !== m.from.deviceId),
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

  /** Until nothing moves: rows pumped, jobs run, controls delivered, logs read. */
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
    throw new Error("the composition did not settle");
  }
}

/**
 * A `group-keys` record source over the record `R` derives, loaded (what `recoveryKeyOpen` lays
 * at signup), held against `R`'s public key as the account's verified roster commits to it.
 */
function recordSource(R: Uint8Array, account: string, recordR = R): GroupKeysSource {
  const body = deriveGroupKeys(recordR, account).body;
  const source = new GroupKeysSource({
    records: { read: async () => body as never },
    accountId: account,
    ownRecoveryPub: async () => ed25519PublicKey(R),
  });
  void source.reload();
  return source;
}

const member = (d: Device, account: string) =>
  d.db.raw
    .prepare(
      `SELECT acceptance_status, left_at, role FROM conversation_participants
        WHERE conversation_id = ? AND user_id = ?`,
    )
    .get(CONV, account) as
    | { acceptance_status: string; left_at: string | null; role: string }
    | undefined;
const logState = (d: Device) =>
  d.db.raw
    .prepare(`SELECT state, tail_rev, mode FROM group_logs WHERE conversation_id = ?`)
    .get(CONV) as { state: string; tail_rev: number; mode: string } | undefined;
const rotationOwed = (d: Device) =>
  d.db.raw
    .prepare(`SELECT reason FROM sender_key_rotation_owed WHERE conversation_id = ?`)
    .get(CONV) as { reason: string } | undefined;
const wiped = (d: Device) =>
  d.db.raw.prepare(`SELECT reason FROM conversation_wipes WHERE conversation_id = ?`).get(CONV) as
    | { reason: string }
    | undefined;

describe("a group-keys record of a foreign R", () => {
  let w: Composition;
  afterEach(() => {
    for (const d of w.devices) d.db.close();
  });

  it("holds the accept by name (GROUP_KEYS_RECORD_UNVERIFIED): no claim carries the record, nobody refuses one", async () => {
    // M1 accepted with a record signed by an R its roster never committed
    // to, and the owner refused the accept GROUP_CHANGE_INVALID: GROUP_REJOIN_KEY_MISMATCH.
    // MUTATION: the builder's `unusable` answer read as no rejoin key or as held — the accept
    // goes out (and with `held`, every member refuses it).
    w = new Composition();
    w.recovery.set("m1", randomBytes(32));
    w.recordFrom.set("m1", randomBytes(32));
    for (const u of ["own", "m1"] as const) for (const d of ["d1", "d2"] as const) w.add(u, d);
    const own1 = w.device("own", "d1");
    const m11 = w.device("m1", "d1");
    const M1 = accountOf("m1");
    await new Promise(r => setImmediate(r)); // the record sources load
    await createPrivateGroup(own1.rt, {
      creatorUserId: accountOf("own"),
      name: "Trip",
      memberUserIds: [M1],
      conversationId: CONV,
    });
    await w.settle();
    const tailBefore = logState(own1)!.tail_rev;

    await acceptPrivateInvitation(m11.rt, { conversationId: CONV });
    await w.pump(m11);
    const row = m11.db.raw
      .prepare(`SELECT status, failed_reason FROM outbox WHERE op = ? AND user_id = ?`)
      .all(GROUP_LOG_APPEND_OP, M1) as Array<{ status: string; failed_reason: string | null }>;
    expect(row).toEqual([{ status: "PENDING", failed_reason: "GROUP_KEYS_RECORD_UNVERIFIED" }]);
    // Nothing was appended: the owner's log stands where it stood, m1 still invited.
    expect(logState(own1)!.tail_rev).toBe(tailBefore);
    expect(member(own1, M1)).toMatchObject({ acceptance_status: "PENDING" });
  });
});

describe("a private group on its log, two devices per account", () => {
  let w: Composition;
  beforeEach(() => {
    w = new Composition();
    for (const u of ["own", "m1"] as const) for (const d of ["d1", "d2"] as const) w.add(u, d);
  });
  afterEach(() => {
    for (const d of w.devices) d.db.close();
  });

  it("create → invite → accept → message → remove", async () => {
    const own1 = w.device("own", "d1");
    const own2 = w.device("own", "d2");
    const m11 = w.device("m1", "d1");
    const m12 = w.device("m1", "d2");
    const OWN = accountOf("own");
    const M1 = accountOf("m1");

    // m1's roster has moved on since its genesis: the invite records its head (v3), and its
    // accept carries only the links since that head.
    w.rosters.next("m1", ["d1", "d2"]);
    w.rosters.next("m1", ["d1", "d2"]);

    // ── create, with m1 chosen with it ──
    await createPrivateGroup(own1.rt, {
      creatorUserId: OWN,
      name: "Trip",
      memberUserIds: [M1],
      conversationId: CONV,
    });
    // MUTATION: the genesis not projected at create — the screen opens a group that is not there.
    expect(member(own1, OWN)).toMatchObject({ acceptance_status: "ACCEPTED", role: "OWNER" });
    await w.settle();
    // The create and its invite landed; own/d2 followed from the secret own/d1 handed it.
    expect(logState(own1)).toMatchObject({ state: "live", tail_rev: 1 });
    expect(logState(own2)).toMatchObject({ state: "live", tail_rev: 1 });
    expect(member(own2, OWN)).toMatchObject({ role: "OWNER" });
    // Both of m1's devices hold the invitation, read from the invite's entry.
    for (const d of [m11, m12]) {
      expect(logState(d)).toMatchObject({ state: "live", tail_rev: 1 });
      expect(member(d, M1)).toMatchObject({ acceptance_status: "PENDING" });
    }
    // Rev. 25 #4: the invite recorded m1's head as own/d1 verified it.
    const head = own1.db.raw
      .prepare(
        `SELECT invite_roster_version AS v FROM group_log_peers WHERE conversation_id = ? AND account_id = ?`,
      )
      .get(CONV, M1) as { v: number };
    expect(head.v).toBe(3);

    // own seals before m1 accepts: its binding is the membership without m1.
    const before = await own1.db.runInTransaction(tx =>
      senderKeyBinding(own1.store, CONV, tx as never),
    );
    expect(before).not.toBeNull();

    // ── accept, on m1/d1 ──
    await acceptPrivateInvitation(m11.rt, { conversationId: CONV });
    await w.settle();
    for (const d of [own1, own2, m11, m12]) {
      // MUTATION: the accept's claim walked from genesis — the readers refuse it (the links
      // start at the invited head) and m1 never becomes a member.
      expect(member(d, M1)).toMatchObject({ acceptance_status: "ACCEPTED" });
      expect(logState(d)?.state).toBe("live");
    }
    // The admins' rekey after the accept landed: every device stands on the same tail, and
    // m1/d2 opened it with the secret m1/d1 handed it (it is no longer awaiting a base).
    const tail = logState(own1)!.tail_rev;
    expect(tail).toBeGreaterThanOrEqual(3);
    for (const d of [own2, m11, m12]) expect(logState(d)!.tail_rev).toBe(tail);
    expect(logState(m12)!.mode).not.toBe("awaiting");

    // ── message: one membership hash for everyone, m1 in it ──
    const bindings = await Promise.all(
      [own1, own2, m11, m12].map(d =>
        d.db.runInTransaction(tx => senderKeyBinding(d.store, CONV, tx as never)),
      ),
    );
    for (const b of bindings)
      expect(hexOf(b!.membershipHash)).toBe(hexOf(bindings[0]!.membershipHash));
    expect(hexOf(bindings[0]!.membershipHash)).not.toBe(hexOf(before!.membershipHash));
    // A key own minted before the accept is still own's to use: it stayed a member since.
    expect(
      await m11.db.runInTransaction(tx =>
        judgeBoundSenderKey(m11.store, CONV, before!, OWN, tx as never),
      ),
    ).toBe("accepted");
    // own's devices owe m1 what they sealed between its invite and its accept.
    expect(own1.readdressed.flat()).toContain(M1);

    // ── remove m1 ──
    const m1Key = bindings[2]!;
    await removePrivateMember(own1.rt, { conversationId: CONV, targetUserId: M1 });
    await w.settle();
    for (const d of [own1, own2]) {
      expect(member(d, M1)?.left_at).not.toBeNull();
      // MUTATION: no rotation marked — a removed member's copy of the epoch reads on.
      expect(rotationOwed(d)).toMatchObject({ reason: SENDER_KEY_ROTATION_REASON });
      // A key m1 holds, bound before its removal, is a non-member's from then on.
      expect(
        await d.db.runInTransaction(tx =>
          judgeBoundSenderKey(d.store, CONV, m1Key, M1, tx as never),
        ),
      ).toBe("GROUP_SENDER_NOT_MEMBER");
    }
    for (const d of [m11, m12]) {
      // m1's devices judged the removal and erased the group (the erase follows the entry).
      expect(logState(d)?.state).toBe("left");
      expect(wiped(d)).toMatchObject({ reason: "removed" });
    }
  });

  /** create with m1 → accept: both accounts' devices stand on the same head. */
  async function groupOfTwo(): Promise<void> {
    await createPrivateGroup(w.device("own", "d1").rt, {
      creatorUserId: accountOf("own"),
      name: "Trip",
      memberUserIds: [accountOf("m1")],
      conversationId: CONV,
    });
    await w.settle();
    await acceptPrivateInvitation(w.device("m1", "d1").rt, { conversationId: CONV });
    await w.settle();
  }

  /** A reach over `d`'s own deps, with its transactions counted and its door read replaced. */
  function countedReach(
    d: Device,
    proveDoor: (
      base: GroupLogReachDeps["peers"],
      door: Parameters<GroupLogReachDeps["peers"]["proveDoor"]>[0],
      peer: string,
    ) => ReturnType<GroupLogReachDeps["peers"]["proveDoor"]>,
  ): { reach: GroupLogReach; open: () => number } {
    let open = 0;
    const base = (d.stack.reach as unknown as { deps: GroupLogReachDeps }).deps;
    const reach = new GroupLogReach({
      ...base,
      db: {
        runInTransaction: async fn => {
          open++;
          try {
            return await d.db.runInTransaction(fn as never);
          } finally {
            open--;
          }
        },
      },
      peers: { ...base.peers, proveDoor: (door, peer) => proveDoor(base.peers, door, peer) },
    });
    return { reach, open: () => open };
  }

  it("judges a co-member's slot with no transaction open across its door.keys read", async () => {
    // MUTATION: `proveDoor` back inside the slot's transaction — `open` reads 1 at the fetch,
    // and in the second case the nested write the test makes meanwhile cannot start.
    await groupOfTwo();
    const own1 = w.device("own", "d1");
    const m11 = w.device("m1", "d1");
    const M1 = accountOf("m1");
    expect(await m11.stack.reach.writeSlot(CONV)).toBe("written");
    const opens: number[] = [];
    const counted = countedReach(own1, (base, door, peer) => {
      opens.push(counted.open());
      return base.proveDoor(door, peer);
    });
    const out = await counted.reach.readSlots(CONV);
    expect(out).toContainEqual({ accountId: M1, verdict: "accepted" });
    expect(opens.length).toBeGreaterThan(0);
    expect(opens.every(n => n === 0)).toBe(true);

    // The second transaction reads again what the verdict relies on: a slot accepted while
    // the roster was fetched (here, written by the test in its own transaction) wins.
    expect(await m11.stack.reach.writeSlot(CONV)).toBe("written");
    const later = { keysRev: 999, n: 1 };
    const racing = countedReach(own1, async (base, door, peer) => {
      await own1.db.runInTransaction(async tx => {
        const p = (await own1.store.peer(CONV, M1, tx as never)) ?? emptyPeer(M1);
        await own1.store.putPeer(CONV, { ...p, slotSeq: later }, tx as never);
      });
      return base.proveDoor(door, peer);
    });
    expect(await racing.reach.readSlots(CONV)).toContainEqual({
      accountId: M1,
      verdict: "GROUP_SLOT_SEQ_OLD",
    });
    const held = await own1.db.runInTransaction(tx => own1.store.peer(CONV, M1, tx as never));
    expect(held?.slotSeq).toEqual(later);
  });

  it("marks the sender-key rotation in the page's own transaction, so a crash after the commit cannot lose it (fix 5)", async () => {
    // MUTATION: the mark queued after the commit (the runtime's `afterReport`) — the jobs are
    // dropped here as a crash drops them, and no device holds the mark.
    await groupOfTwo();
    const own1 = w.device("own", "d1");
    const own2 = w.device("own", "d2");
    const M1 = accountOf("m1");
    expect(rotationOwed(own1)).toBeUndefined();
    await removePrivateMember(own1.rt, { conversationId: CONV, targetUserId: M1 });
    expect(await w.pump(own1)).toBe(true);
    w.jobs.length = 0; // the process dies after the commit: nothing queued after it runs
    expect(member(own1, M1)?.left_at).not.toBeNull();
    expect(rotationOwed(own1)).toMatchObject({ reason: SENDER_KEY_ROTATION_REASON });

    // A page whose transaction rolls back marks nothing; the same page applied marks.
    const s = await own2.db.runInTransaction(tx => own2.store.load(CONV, tx as never));
    const page = w.double.entriesOf(s!.logId).filter(e => e.rev > s!.tailRev!);
    expect(page.length).toBeGreaterThan(0);
    await expect(
      own2.db.runInTransaction(async tx => {
        await own2.stack.applier.applyPage(CONV, page, tx as never);
        throw new Error("crash inside the page's transaction");
      }),
    ).rejects.toThrow("crash inside");
    expect(rotationOwed(own2)).toBeUndefined();
    await own2.stack.reader.catchUp(CONV);
    expect(rotationOwed(own2)).toMatchObject({ reason: SENDER_KEY_ROTATION_REASON });
  });

  it("shows a group as leaving from the tap to the receipt; a refused leave shows it again, named (fix 3)", async () => {
    // MUTATION: `readGroupLeaving` ignoring the overlay — the group never reads as leaving; the
    // refusal not handed on (`onFailed`) — nothing names why the group came back.
    await groupOfTwo();
    const m11 = w.device("m1", "d1");
    const M1 = accountOf("m1");
    const leaving = () => readGroupLeaving({ get: (q, a) => m11.db.getFresh(q, a) }, CONV);
    expect(await leaving()).toBeNull();

    // A refused leave: the server says no for good.
    const append = w.double.append.bind(w.double);
    w.double.append = async () => {
      throw new GlogBadSignatureError("refused by the test");
    };
    m11.db.emitted.length = 0;
    await leavePrivateGroup(m11.rt, { conversationId: CONV });
    await leavePrivateGroup(m11.rt, { conversationId: CONV }); // a second tap queues nothing
    expect(await leaving()).toEqual({ kind: "leave" });
    expect(m11.db.emitted.map(e => e.topic)).toContain(`group_log_changed:${CONV}`);
    const overlays = await m11.db.runInTransaction(tx => m11.store.overlaysOf(CONV, tx as never));
    expect(overlays).toHaveLength(1);
    expect(await w.pump(m11)).toBe(true);
    expect(m11.failures).toContainEqual(
      expect.objectContaining({
        intent: "leave",
        code: "GLOG_BAD_SIGNATURE",
        exhausted: false,
        conversationId: CONV,
      }),
    );
    expect(await leaving()).toBeNull();
    expect(logState(m11)?.state).toBe("live");
    expect(member(m11, M1)).toMatchObject({ acceptance_status: "ACCEPTED", left_at: null });

    // Left again, and this time it lands: leaving until the receipt, erased by it.
    w.double.append = append;
    await leavePrivateGroup(m11.rt, { conversationId: CONV });
    expect(await leaving()).toEqual({ kind: "leave" });
    await w.settle();
    expect(logState(m11)?.state).toBe("left");
    expect(await leaving()).toBeNull();
  });
});

/** The log state a device holds. */
const loaded = (d: Device) => d.db.runInTransaction(tx => d.store.load(CONV, tx as never));
const rootsOf = (d: Device) => d.db.runInTransaction(tx => d.store.ownerRoots(CONV, tx as never));

describe("the owner key without the words", () => {
  let w: Composition;
  afterEach(() => {
    for (const d of w.devices) d.db.close();
  });

  it("an account WITH recovery words creates a private group with no prompt; its owner root rides the index", async () => {
    // MUTATION: the create asking the facade for words again — there is no facade to ask, and
    // the flow takes no words; the index entry sealed without the root — the read finds none.
    w = new Composition();
    const R = randomBytes(32);
    w.recovery.set("own", R);
    for (const d of ["d1", "d2"] as const) w.add("own", d);
    const own1 = w.device("own", "d1");
    const own2 = w.device("own", "d2");
    await new Promise(r => setImmediate(r)); // the record sources load
    await createPrivateGroup(own1.rt, {
      creatorUserId: accountOf("own"),
      name: "Trip",
      memberUserIds: [],
      conversationId: CONV,
    });
    await w.settle();
    const s = await loaded(own1);
    expect(s?.state).toBe("live");
    // Both devices hold the root the log's owner key derives from (d2 by `group.secret`).
    for (const d of [own1, own2]) {
      expect(ownerRootAmong(await rootsOf(d), s!.logId, s!.ownerPub!)).not.toBeNull();
    }
    // The create put the index entry at once: nothing is left owed, and it carries
    // the root, which only `R` reads back.
    expect(await own1.stack.index.runDue(own1.db)).toBe(0);
    const k = glogRecoveryKeys(R);
    const listed = await own1.stack.index.read(k.indexSign, k.indexKem);
    expect(listed).toHaveLength(1);
    expect(ownerRootAmong(listed[0].ownerRoots, s!.logId, s!.ownerPub!)).not.toBeNull();
  });

  it("an admin's offer (its devices' own) is signed by its account key; the transfer makes the key it drew the owner's", async () => {
    // MUTATION: the applier verifying the offer under anything but the admin's recorded I_acct
    // — the offer is refused and the transfer has nothing to name; the heir's root pruned when
    // the owner key moves — the new owner holds no key for the group it owns; the builder not
    // answering a sibling's landed offer as moot — the admin's two devices append two offers.
    w = new Composition();
    w.paid = true;
    for (const u of ["own", "adm"] as const) for (const d of ["d1", "d2"] as const) w.add(u, d);
    const own1 = w.device("own", "d1");
    const adm1 = w.device("adm", "d1");
    const adm2 = w.device("adm", "d2");
    const ADM = accountOf("adm");
    await createPrivateGroup(own1.rt, {
      creatorUserId: accountOf("own"),
      name: "Trip",
      memberUserIds: [ADM],
      conversationId: CONV,
    });
    await w.settle();
    await acceptPrivateInvitation(adm1.rt, { conversationId: CONV });
    await w.settle();
    await changePrivateRole(own1.rt, { conversationId: CONV, targetUserId: ADM, newRole: "ADMIN" });
    await w.settle();
    const before = await loaded(own1);

    // Nobody tapped: the promotion's page left the offer to the admin's devices, and one landed.
    // Every device recorded it (judged from the log alone).
    for (const d of w.devices) {
      expect(
        await d.db.runInTransaction(tx => d.store.offerOf(CONV, ADM, tx as never)),
      ).not.toBeNull();
    }
    const offers = await own1.db.getAllFresh<{ n: number }>(
      `SELECT 1 AS n FROM group_log_offers WHERE conversation_id = ?`,
      [CONV],
    );
    expect(offers).toHaveLength(1);
    // Both of the heir's devices hold the offered root, and no other.
    for (const d of [adm1, adm2]) expect(await rootsOf(d)).toHaveLength(1);
    expect(hexOf((await rootsOf(adm1))[0])).toBe(hexOf((await rootsOf(adm2))[0]));

    await transferPrivateOwnership(own1.rt, {
      conversationId: CONV,
      newOwnerUserId: ADM,
      thenLeave: false,
    });
    await w.settle();
    const after = await loaded(own1);
    expect(after!.ownerGen).toBe((before!.ownerGen ?? 0) + 1);
    expect(hexOf(after!.ownerPub!)).not.toBe(hexOf(before!.ownerPub!));
    for (const d of w.devices) {
      expect(member(d, ADM)).toMatchObject({ role: "OWNER" });
      expect(member(d, accountOf("own"))).toMatchObject({ role: "ADMIN" });
    }
    // The heir's devices hold the new owner key's root; the old owner's root went.
    for (const d of [adm1, adm2]) {
      expect(ownerRootAmong(await rootsOf(d), after!.logId, after!.ownerPub!)).not.toBeNull();
    }
    // The old owner's root went; an admin now, its devices offered in turn and
    // hold only the root that offer names.
    const ownOffer = await own1.db.runInTransaction(tx =>
      own1.store.offerOf(CONV, accountOf("own"), tx as never),
    );
    expect(ownOffer).not.toBeNull();
    const oldRoot = ownerRootAmong(
      [...(await rootsOf(own1)), ...(await rootsOf(w.device("own", "d2")))],
      before!.logId,
      before!.ownerPub!,
    );
    expect(oldRoot).toBeNull();
    for (const d of [own1, w.device("own", "d2")]) expect(await rootsOf(d)).toHaveLength(1);
  });

  it("a device the owner removes leaves the owner key behind: the drawer rotates it", async () => {
    // MUTATION: the revocation's draw not rotating the owner key — the removed phone keeps
    // the root the log's owner key derives from.
    w = new Composition();
    for (const u of ["own", "m1"] as const) for (const d of ["d1", "d2"] as const) w.add(u, d);
    const own1 = w.device("own", "d1");
    const own2 = w.device("own", "d2");
    await createPrivateGroup(own1.rt, {
      creatorUserId: accountOf("own"),
      name: "Trip",
      memberUserIds: [accountOf("m1")],
      conversationId: CONV,
    });
    await w.settle();
    await acceptPrivateInvitation(w.device("m1", "d1").rt, { conversationId: CONV });
    await w.settle();
    const before = await loaded(own1);
    const oldRoot = ownerRootAmong(await rootsOf(own2), before!.logId, before!.ownerPub!);
    expect(oldRoot).not.toBeNull();

    // own/d2 is revoked: out of the roster, and out of reach (it hears nothing more).
    w.rosters.next("own", ["d1"]);
    w.devices.splice(w.devices.indexOf(own2), 1);
    await own1.db.runInTransaction(async tx => {
      await own1.stack.memberKeys.onOwnRosterShrank("revocation", "d1", tx as never);
      await own1.stack.memberKeys.runDue(tx as never);
    });
    await w.settle();
    own2.db.close();

    const after = await loaded(own1);
    expect(after!.ownerGen).toBe((before!.ownerGen ?? 0) + 1);
    // What the removed phone holds no longer derives the log's owner key.
    expect(hexOf(glogOwnerKeys(oldRoot!, after!.logId).ownerSign.public)).not.toBe(
      hexOf(after!.ownerPub!),
    );
    // The drawer holds the new root, and only it; m1's devices read the rotation.
    const roots = await rootsOf(own1);
    expect(roots).toHaveLength(1);
    expect(ownerRootAmong(roots, after!.logId, after!.ownerPub!)).not.toBeNull();
    for (const d of [w.device("m1", "d1"), w.device("m1", "d2")]) {
      expect(hexOf((await loaded(d))!.ownerPub!)).toBe(hexOf(after!.ownerPub!));
      expect(logState(d)?.state).toBe("live");
    }
  });

  it("an owner that lost every device gets its owner key back from the index and rejoins by its own root entry", async () => {
    // MUTATION: the way back ignoring the entry's owner root — the owner has no wrap and no
    // rejoin box (none is written for an owner), and never comes back.
    w = new Composition();
    const R = randomBytes(32);
    w.recovery.set("own", R);
    w.add("own", "d1");
    for (const d of ["d1", "d2"] as const) w.add("m1", d);
    const lost = w.device("own", "d1");
    await new Promise(r => setImmediate(r));
    await createPrivateGroup(lost.rt, {
      creatorUserId: accountOf("own"),
      name: "Trip",
      memberUserIds: [accountOf("m1")],
      conversationId: CONV,
    });
    await w.settle();
    await acceptPrivateInvitation(w.device("m1", "d1").rt, { conversationId: CONV });
    await w.settle();
    // The create put the index entry at once: nothing is left owed.
    expect(await lost.stack.index.runDue(lost.db)).toBe(0);
    const before = await loaded(w.device("m1", "d1"));

    // Every device lost; a recovery with the 12 + 6 words lists a new one.
    w.devices.splice(w.devices.indexOf(lost), 1);
    lost.db.close();
    w.rosters.next("own", ["d2"]);
    // The index's signed reads carry a counter each (the server refuses a replayed one).
    let x = 0;
    w.random = () => (x = (x + 0.1373) % 1);
    const back = w.add("own", "d2");
    await new Promise(r => setImmediate(r));
    let kept: Uint8Array | null = null;
    const keys = {
      read: async () => kept,
      write: async (b: Uint8Array) => void (kept = b.slice()),
      remove: async () => void (kept = null),
    };
    await keepWayBackKeys(keys, R, w.clock);
    const wayBack = new GroupLogWayBack({
      db: back.db,
      store: back.store,
      keys,
      stack: back.stack,
      transport: w.double,
      tokens: {
        writeTokens: async n => w.double.issue(n),
        readToken: async () => w.double.issue(1)[0],
      },
      peers: { isBlocked: async () => false },
      selfUserId: back.account,
      nowMs: () => w.clock,
    });
    expect(await wayBack.run()).toBe("waiting");
    await w.settle();
    expect(await wayBack.run()).toBe("settled");

    const after = await loaded(back);
    expect(after?.state).toBe("live");
    // The rejoin rotated the owner key: the lost devices' root derives it no more.
    expect(after!.ownerGen).toBe((before!.ownerGen ?? 0) + 1);
    expect(ownerRootAmong(await rootsOf(back), after!.logId, after!.ownerPub!)).not.toBeNull();
    for (const d of w.devices) {
      expect(member(d, accountOf("own"))).toMatchObject({ role: "OWNER" });
      expect(hexOf((await loaded(d))!.ownerPub!)).toBe(hexOf(after!.ownerPub!));
    }
  });
});

describe("a provisional follow is judged by the first entry it opens AND verifies", () => {
  let w: Composition;
  afterEach(() => {
    for (const d of w.devices) d.db.close();
  });

  /** The owner's full loss, followed by its way back up to the first read (rejoin pending). */
  async function lostOwnerFollowed() {
    w = new Composition();
    const R = randomBytes(32);
    w.recovery.set("own", R);
    w.add("own", "d1");
    for (const d of ["d1", "d2"] as const) w.add("m1", d);
    const lost = w.device("own", "d1");
    await new Promise(r => setImmediate(r));
    await createPrivateGroup(lost.rt, {
      creatorUserId: accountOf("own"),
      name: "Trip",
      memberUserIds: [accountOf("m1")],
      conversationId: CONV,
    });
    await w.settle();
    await acceptPrivateInvitation(w.device("m1", "d1").rt, { conversationId: CONV });
    await w.settle();
    w.devices.splice(w.devices.indexOf(lost), 1);
    lost.db.close();
    w.rosters.next("own", ["d2"]);
    let x = 0;
    w.random = () => (x = (x + 0.1373) % 1);
    const back = w.add("own", "d2");
    await new Promise(r => setImmediate(r));
    let kept: Uint8Array | null = null;
    const keys = {
      read: async () => kept,
      write: async (b: Uint8Array) => void (kept = b.slice()),
      remove: async () => void (kept = null),
    };
    await keepWayBackKeys(keys, R, w.clock);
    const wayBack = new GroupLogWayBack({
      db: back.db,
      store: back.store,
      keys,
      stack: back.stack,
      transport: w.double,
      tokens: {
        writeTokens: async n => w.double.issue(n),
        readToken: async () => w.double.issue(1)[0],
      },
      peers: { isBlocked: async () => false },
      selfUserId: back.account,
      nowMs: () => w.clock,
    });
    expect(await wayBack.run()).toBe("waiting");
    return { back };
  }

  const provisionalRows = (d: (typeof w.devices)[number]) =>
    d.db.getAllFresh<{ conversation_id: string }>(
      `SELECT conversation_id FROM group_log_provisional`,
      [],
    );

  it("a verified entry that confirms the id clears the mark", async () => {
    const { back } = await lostOwnerFollowed();
    const logId = (await loaded(back))!.logId;
    await back.db.runInTransaction(tx => back.store.markProvisional(CONV, logId, "x", 0, tx));
    await w.settle();
    // MUTATION: never cleared — an honest announce leaves the group provisional for ever.
    expect(await provisionalRows(back)).toEqual([]);
    expect((await loaded(back))?.state).toBe("live");
  });
});

describe("two devices of one account write one slot", () => {
  let w: Composition;
  const enc = (t: string) => new TextEncoder().encode(t);
  const text = (b: Uint8Array) => new TextDecoder().decode(b);
  const M1 = accountOf("m1");

  beforeEach(() => {
    w = new Composition();
    for (const u of ["own", "m1"] as const) for (const d of ["d1", "d2"] as const) w.add(u, d);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    for (const d of w.devices) d.db.close();
  });

  /** A group of two accounts, both devices of each following, every slot written and read. */
  async function connected() {
    await groupOfTwo();
    const devices = {
      own1: w.device("own", "d1"),
      own2: w.device("own", "d2"),
      a: w.device("m1", "d1"),
      b: w.device("m1", "d2"),
    };
    for (const d of Object.values(devices)) await d.stack.reach.pass(CONV, { writeSlot: true });
    for (const d of Object.values(devices)) await d.stack.reach.pass(CONV, { writeSlot: false });
    return devices;
  }
  async function groupOfTwo() {
    const own1 = w.device("own", "d1");
    await createPrivateGroup(own1.rt, {
      creatorUserId: accountOf("own"),
      name: "Trip",
      memberUserIds: [M1],
      conversationId: CONV,
    });
    await w.settle();
    await acceptPrivateInvitation(w.device("m1", "d1").rt, { conversationId: CONV });
    await w.settle();
  }

  const mySlot = (d: Device) =>
    d.db.raw
      .prepare(
        `SELECT put_count, slot_n, profile_stamp FROM group_log_my_slot
          WHERE conversation_id = ? ORDER BY set_gen DESC LIMIT 1`,
      )
      .get(CONV) as { put_count: number; slot_n: number; profile_stamp: string | null };
  const rotate = (epoch: number) =>
    w.slotProfiles.set(M1, { bytes: enc(`m1 at epoch ${epoch}`), stamp: `1:${epoch}` });
  /** Each reader reads the slots; returns every verdict about m1's. */
  async function readers(...ds: Device[]) {
    const verdicts: string[] = [];
    for (const d of ds) {
      const r = await d.stack.reach.pass(CONV, { writeSlot: false });
      verdicts.push(...r.slots.filter(s => s.accountId === M1).map(s => s.verdict));
    }
    return verdicts;
  }
  const lastSeen = (reader: string) =>
    w.peerProfiles.filter(p => p.reader === reader && p.accountId === M1).pop();

  it("a rotation rewritten by one device, then the other, then the first again: every reader takes each, none is refused as old", async () => {
    const { own1, own2, a, b } = await connected();
    // The account's first device has written more often than the second.
    for (let i = 0; i < 3; i++) expect(await a.stack.reach.writeSlot(CONV)).toBe("written");
    expect(await readers(own1, own2)).toEqual(["accepted", "accepted"]);
    const seen: string[] = [];
    for (const [epoch, device] of [
      [2, a],
      [3, b],
      [4, a],
      [5, b],
    ] as const) {
      rotate(epoch);
      await device.stack.runtime.rewriteStaleSlots("profile-rotated");
      // MUTATION: a device counting from its own writes alone — the second device's
      // slot is GROUP_SLOT_SEQ_OLD for every reader, over the first one's good slot.
      seen.push(...(await readers(own1, own2)));
      expect(text(lastSeen("own/d1")!.profile)).toBe(`m1 at epoch ${epoch}`);
      expect(text(lastSeen("own/d2")!.profile)).toBe(`m1 at epoch ${epoch}`);
    }
    expect(seen).toEqual(Array(8).fill("accepted"));
    expect(seen).not.toContain("GROUP_SLOT_SEQ_OLD");
    // Each write went above the other device's: the numbers only rise.
    expect(mySlot(b).slot_n).toBeGreaterThan(mySlot(a).slot_n);
  });

  it("both devices rewriting at once land two different numbers, and the readers hold the newest key", async () => {
    const { own1, own2, a, b } = await connected();
    rotate(2);
    // Both read the same standing slot before either puts: the server refuses the second
    // put (its count is stale), and that device builds above what now stands.
    const put = w.double.slotPut.bind(w.double);
    let held: (() => void) | null = null;
    const first = new Promise<void>(resolve => (held = resolve));
    let puts = 0;
    jest.spyOn(w.double, "slotPut").mockImplementation(async req => {
      puts += 1;
      // The first put waits until the other device has read the index too.
      if (puts === 1) await first;
      return put(req);
    });
    const index = w.double.slotIndex.bind(w.double);
    let indexReads = 0;
    jest.spyOn(w.double, "slotIndex").mockImplementation(async req => {
      const answer = await index(req);
      indexReads += 1;
      if (indexReads === 2) held!();
      return answer;
    });
    const [ra, rb] = await Promise.all([
      a.stack.reach.writeSlot(CONV),
      b.stack.reach.writeSlot(CONV),
    ]);
    expect([ra, rb]).toEqual(["written", "written"]);
    // MUTATION: the refused put sent again unchanged — both rows carry one slot_seq.
    expect(mySlot(a).slot_n).not.toBe(mySlot(b).slot_n);
    expect(await readers(own1, own2)).toEqual(["accepted", "accepted"]);
    expect(text(lastSeen("own/d1")!.profile)).toBe("m1 at epoch 2");
    expect(text(lastSeen("own/d2")!.profile)).toBe("m1 at epoch 2");
  });

  it("once both have written the current key, no further pass writes: the two do not rewrite each other", async () => {
    const { a, b } = await connected();
    rotate(2);
    await a.stack.runtime.rewriteStaleSlots("profile-rotated");
    await b.stack.runtime.rewriteStaleSlots("root-arrived");
    const put = jest.spyOn(w.double, "slotPut");
    for (let round = 0; round < 3; round++) {
      for (const d of [a, b]) {
        await d.stack.runtime.rewriteStaleSlots("blocks");
        await d.stack.runtime.daily(CONV);
        expect(await d.stack.reach.slotStale(CONV)).toBe(false);
      }
    }
    // MUTATION: a device judging the slot stale because a sibling wrote over it — the
    // two write in turn for ever.
    expect(put).not.toHaveBeenCalled();
  });

  it("a made-up standing row with a huge number does not move the writer's counter", async () => {
    const { own1, a } = await connected();
    // The newest real slot is this device's own, and the reader holds it.
    expect(await a.stack.reach.writeSlot(CONV)).toBe("written");
    expect(await readers(own1)).toEqual(["accepted"]);
    const before = mySlot(a).slot_n;
    // A member (it holds the generation's key) and the server together put a row for
    // m1 claiming slot_seq 2^40, signed by a key that is no device of m1's.
    await plantSlot(a, 2 ** 40, new Uint8Array(32).fill(9));
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    rotate(2);
    expect(await a.stack.reach.writeSlot(CONV)).toBe("written");
    // MUTATION: the standing row's signature not checked — the next slot is 2^40 + 1.
    expect(mySlot(a).slot_n).toBe(before + 1);
    expect(warn).toHaveBeenCalledWith("glog.own_slot_not_counted", {
      set_gen: expect.any(Number),
      why: "signature",
    });
    expect(await readers(own1)).toEqual(["accepted"]);
    expect(text(lastSeen("own/d1")!.profile)).toBe("m1 at epoch 2");
  });

  it("a standing slot whose signer's key cannot be had now makes the write wait, by name, and the next pass writes it", async () => {
    const { own1, a, b } = await connected();
    for (let i = 0; i < 2; i++) expect(await a.stack.reach.writeSlot(CONV)).toBe("written");
    const standing = mySlot(a).slot_n;
    rotate(2);
    const resolve = w.ownDeviceKey;
    w.ownDeviceKey = async () => ({ kind: "unavailable" });
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const put = jest.spyOn(w.double, "slotPut");
    // MUTATION: a number guessed (the device's own last + 1) — the slot is refused as old.
    expect(await b.stack.reach.writeSlot(CONV)).toBe("GROUP_SLOT_STANDING_KEY_UNREAD");
    expect(put).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith("glog.slot_write_waits", {
      conversation_id: CONV,
      why: "GROUP_SLOT_STANDING_KEY_UNREAD",
    });
    // Still owed: the pass that can read the key writes it, above what stands.
    expect(await b.stack.reach.slotStale(CONV)).toBe(true);
    w.ownDeviceKey = resolve;
    await b.stack.runtime.rewriteStaleSlots("profile-rotated");
    expect(mySlot(b).slot_n).toBe(standing + 1);
    expect(await readers(own1)).toEqual(["accepted"]);
  });

  it("a standing slot signed by a device the account removed is passed over, one no roster ever listed is waited for", async () => {
    const { a, b } = await connected();
    expect(await a.stack.reach.writeSlot(CONV)).toBe("written");
    rotate(2);
    const before = mySlot(b).slot_n;
    w.ownDeviceKey = async () => ({ kind: "unknown" });
    expect(await b.stack.reach.writeSlot(CONV)).toBe("GROUP_SLOT_STANDING_DEVICE_UNKNOWN");
    w.ownDeviceKey = async () => ({ kind: "removed" });
    jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    expect(await b.stack.reach.writeSlot(CONV)).toBe("written");
    expect(mySlot(b).slot_n).toBe(before + 1);
  });

  it("a standing row whose receipt is not the server's is not counted", async () => {
    const { a, b } = await connected();
    for (let i = 0; i < 2; i++) expect(await b.stack.reach.writeSlot(CONV)).toBe("written");
    const before = mySlot(a).slot_n;
    const index = w.double.slotIndex.bind(w.double);
    jest.spyOn(w.double, "slotIndex").mockImplementation(async req => {
      const answer = await index(req);
      return {
        ...answer,
        slots: answer.slots.map(r => ({ ...r, receipt: new Uint8Array(64).fill(1) })),
      };
    });
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    rotate(2);
    expect(await a.stack.reach.writeSlot(CONV)).toBe("written");
    // MUTATION: a row counted without the server's receipt — an index the server
    // made up moves the counter.
    expect(mySlot(a).slot_n).toBe(before + 1);
    expect(warn).toHaveBeenCalledWith("glog.own_slot_not_counted", {
      set_gen: expect.any(Number),
      why: "receipt",
    });
  });

  it("a number recorded under newer keys than this device has applied makes the write wait", async () => {
    const { a } = await connected();
    const last = a.store.lastMySlot.bind(a.store);
    jest.spyOn(a.store, "lastMySlot").mockImplementation(async (conv, tx) => {
      const row = await last(conv, tx);
      return row ? { ...row, slotSeq: { keysRev: row.slotSeq.keysRev + 1, n: 1 } } : row;
    });
    const put = jest.spyOn(w.double, "slotPut");
    jest.spyOn(logger, "info").mockImplementation(() => undefined);
    // MUTATION: written anyway under the older keys — a slot every reader refuses.
    expect(await a.stack.reach.writeSlot(CONV)).toBe("GROUP_SLOT_KEYS_BEHIND");
    expect(put).not.toHaveBeenCalled();
  });

  /** Put a slot for `m1` straight on the server: sealed under the generation's key, signed by `seed`. */
  async function plantSlot(a: Device, n: number, seed: Uint8Array): Promise<void> {
    const real = a.stack.reach as unknown as {
      deps: { device: { deviceId: string; sign: (m: Uint8Array) => Uint8Array } };
    };
    const device = real.deps.device;
    const honest = device.sign;
    const store = a.store.lastMySlot.bind(a.store);
    // The writer's own machinery, with the number and the signing key replaced.
    device.sign = m => ed25519Sign(seed, m);
    jest.spyOn(a.store, "lastMySlot").mockImplementation(async (conv, tx) => {
      const last = await store(conv, tx);
      return last ? { ...last, slotSeq: { keysRev: last.slotSeq.keysRev, n: n - 1 } } : last;
    });
    const kept = mySlot(a);
    expect(await a.stack.reach.writeSlot(CONV)).toBe("written");
    device.sign = honest;
    jest.restoreAllMocks();
    // The device never wrote it: its own record stands where it stood.
    a.db.raw
      .prepare(`UPDATE group_log_my_slot SET put_count = ?, slot_n = ?, profile_stamp = ?`)
      .run(kept.put_count, kept.slot_n, kept.profile_stamp);
  }
});
