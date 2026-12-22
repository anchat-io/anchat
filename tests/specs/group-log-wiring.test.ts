/**
 * The group log of one account, assembled as the composition root
 * assembles it (`buildGroupLogStack`), and its rhythm (`GroupLogDuties`) and way back
 * (`GroupLogWayBack`).
 *
 * - The stack over the TS double of the Go functions, the production adapters where they need no
 *   network (the claim verifier, the owner sessions, the group-keys source) and the world's fakes
 *   for the rest: a create lands through the writer exactly as the outbox runs it, the landed
 *   entry's duties go to the runtime, and an own create puts its group-index entry at once.
 * - The rhythm: the daily pass reads every live group (one group's failure is named and the others
 *   are read), then the index, the way back and the sweep, and schedules itself again; the
 *   prefetch reschedules at the wallet's time; a lost own device makes a draw due whose drawer is
 *   the device that co-signed the revoking link.
 * - The way back: nothing without keys; keys older than 30 days are deleted (GROUP_UNRECOVERABLE);
 *   an empty or unknown index never settles: the keys stay for their 30 days, the
 *   index is not read again daily, and a co-member's announce rearms the read.
 */
import { heldAccountSigner } from "../helpers/accountSigner";
import { glogMemberKeys, randomBytes } from "@/data/crypto/core";
import type { GroupSettings } from "@/data/crypto/v2/groupStateV4";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { SenderKeyRepository } from "@/data/repositories/SenderKeyRepository";
import { GroupLogStore } from "@/infrastructure/grouplog/GroupLogStore";
import { enqueueGroupLogChange } from "@/infrastructure/grouplog/GroupLogWriter";
import {
  deriveGroupKeys,
  GroupKeysSource,
  keepWayBackKeys,
  WAY_BACK_LIFE_MS,
} from "@/infrastructure/grouplog/groupKeys";
import { GroupLogIndex } from "@/infrastructure/grouplog/GroupLogIndex";
import { emptyReport } from "@/infrastructure/grouplog/GroupLogApplier";
import { RosterClaimVerifier } from "@/infrastructure/grouplog/rosterClaims";
import { GlogTransportError, GroupIndexUnknownError } from "@/infrastructure/grouplog/transport";
import {
  buildGroupLogStack,
  GroupLogDuties,
  GroupLogWayBack,
} from "@/infrastructure/grouplog/wiring";
import type { OutboxRow } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";

import { T0, TIER_KEY } from "../helpers/groupFixtures";
import { GroupLogDouble, TEST_GLOG_RECEIPT_PUB } from "../helpers/groupLogDouble";
import { accountOf, deviceSeedOf, FakeRosters, identityOf } from "../helpers/groupLogWorld";
import { ed25519PublicKey, ed25519Sign } from "@/data/crypto/core";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { plainOwnSeal } from "../helpers/ownSealDouble";

const CONV = "7e2d3c4b-5a69-4788-99aa-bbccddeeff00";
const ME = accountOf("own");

describe("buildGroupLogStack: the stack the composition root builds", () => {
  let db: TestDb;
  beforeEach(() => {
    db = makeTestDb();
  });
  afterEach(() => db.close());

  it("lands a create through the writer as the outbox runs it, tells the runtime, and owes the index entry", async () => {
    // MUTATION: dropping `queueIndexForOwnJoin` from `onLanded` leaves an own group out of the
    // account's index, so a full loss could not find it.
    const clock = { now: T0 };
    const double = new GroupLogDouble(() => clock.now);
    const store = new GroupLogStore();
    const outbox = new OutboxRepository(db, ME);
    const rosters = new FakeRosters();
    // Jobs one after another: the app's database lane serialises their transactions; the test
    // database refuses a second BEGIN instead.
    let chain: Promise<unknown> = Promise.resolve();
    let recordBody: unknown = null;
    let rehandFails = false;
    let recordR: Uint8Array | null = null;
    const keysSource = new GroupKeysSource({
      records: { read: async () => recordBody as never },
      accountId: ME,
      ownRecoveryPub: async () => (recordR ? ed25519PublicKey(recordR) : null),
    });
    const stack = buildGroupLogStack({
      db,
      store,
      outbox,
      transport: double,
      tokens: {
        writeTokens: async n => double.issue(n),
        readToken: async () => double.issue(1)[0],
      },
      identity: heldAccountSigner(identityOf("own")),
      selfUserId: ME,
      claims: new RosterClaimVerifier({ nowMs: () => clock.now }),
      roster: {
        head: () => rosters.head("own"),
        linksSince: (h: never) => rosters.linksSince("own", h),
        deviceIds: () => rosters.devices("own"),
        isPrimary: () => true,
      } as never,
      device: {
        deviceId: "d1",
        credential: () => new Uint8Array([1]),
        sign: m => ed25519Sign(deviceSeedOf("own", "d1"), m),
      },
      groupKeys: keysSource,
      peers: {
        hasLiveDoorFrom: async () => false,
        roads: async () => ({ from: false, to: false }),
        handedDoorLive: async () => false,
        handDoorFor: async () => ({ refused: "DOOR_POOL_EMPTY" as const }),
        proveDoor: async () => {
          throw new Error("no door");
        },
        adoptDoorFrom: async () => undefined,
        isBlocked: async () => false,
        removalCut: async () => undefined,
        rehandAfterRevocation: async () => {
          if (rehandFails) throw new Error("report rolled back");
        },
        sendControl: async () => "x",
        sendToOwnDevices: async () => undefined,
        dropPinnedNoticeDoors: async () => 0,
        ownStandingDevices: async () => new Set(["d1"]),
      } as never,
      ruleContext: () => ({ tierKey: TIER_KEY.publicKey }),
      receiptKeys: () => [TEST_GLOG_RECEIPT_PUB],
      profile: async () => ({ bytes: new Uint8Array(0), stamp: "" }),
      onPeerProfile: async () => ({ after: () => undefined }),
      ownDeviceKey: async () => ({ kind: "unknown" as const }),
      nowMs: () => clock.now,
      random: () => 0,
      afterCommit: () => undefined,
      ownSeal: plainOwnSeal,
      senderKeys: new SenderKeyRepository(db as never),
      readdress: async () => undefined,
      tellInvitation: async () => undefined,
      run: (_label, work) => {
        chain = chain.then(work);
      },
      after: () => () => undefined,
      onFailed: () => undefined,
    });
    // The index needs the account's group-keys record: give it one.
    const R = randomBytes(32);
    const d = deriveGroupKeys(R, ME);
    recordBody = d.body;
    recordR = R;
    await keysSource.reload();

    const logId = randomBytes(32);
    const memberSecret = randomBytes(32);
    const settings: GroupSettings = {
      name: "Trip",
      description: "",
      avatar: null,
      screenshotBlock: false,
      memberListHidden: false,
      backgroundId: "",
      settingsJson: "",
    };
    const ownerKem = glogMemberKeys(randomBytes(32)).wrapKem;
    const { entry, link } = await stack.builder.buildGenesis({
      conversationId: CONV,
      logId,
      settings,
      memberSecret,
      owner: {
        signSeed: randomBytes(32),
        kemPublic: { x25519: ownerKem.x25519Public, mlkem: ownerKem.mlkemPublic },
      },
      intentId: "create-1",
    });
    const { outboxId } = await db.runInTransaction(async tx => {
      await stack.applier.beginAsCreator(CONV, logId, memberSecret, link, tx);
      return enqueueGroupLogChange(
        tx,
        { outbox, store },
        { conversationId: CONV, intent: { kind: "create" }, intentId: "create-1", built: entry },
      );
    });
    // The daily pass meets the group before its create lands — no log exists yet,
    // so nothing is read (a read would be answered "no such log"): an expected state, by name.
    // MUTATION: the runtime's `awaitsOwnCreate` dropped — the read throws GLOG_UNKNOWN.
    expect(await stack.runtime.daily(CONV)).toBe("not-ready");
    expect(double.calls.filter(c => c.fn === "group-log-read")).toEqual([]);
    await outbox.claimForStart(outboxId);
    const row = (await outbox.findById(outboxId)) as OutboxRow;
    expect(await stack.writer.run(row)).toBe("landed");
    await chain;
    // Landed: the create's overlay went with the genesis, and the group is no longer waiting.
    expect(await db.runInTransaction(tx => store.awaitsOwnCreate(CONV, tx))).toBe(false);
    expect(double.tailOf(logId)).toBe(0);
    // An OWNED group's entry is put at once, with the claim:
    // nothing is left owed, and the index is pinned.
    // MUTATION: the create delayed like an accept (`queue` without `now`) — the entry waits up
    // to 6 h on the phone, and a Forget in between loses the group.
    const owed = db.raw.prepare(`SELECT log_id FROM group_log_index_puts`).all() as Array<{
      log_id: string;
    }>;
    expect(owed).toEqual([]);
    expect(double.calls.filter(c => c.fn === "group-index-put")).toHaveLength(1);
    expect(
      db.raw.prepare(`SELECT pinned FROM group_log_index_state`).all() as Array<{ pinned: number }>,
    ).toEqual([{ pinned: 1 }]);
    expect(await stack.index.runDue(db)).toBe(0);

    // An owner-key move this account holds the root of is indexed at once,
    // whichever path read it — here a page's report reaching the runtime (a notice, the daily
    // read), never the writer's own entry.
    // MUTATION: only from the writer's report, after a U(0, 6 h) delay — a transfer read
    // through a notice is never indexed, and an heir lost within the delay loses the root.
    const puts = double.calls.filter(c => c.fn === "group-index-put").length;
    await stack.runtime.afterReport(CONV, { ...emptyReport(), ownerKeyChanged: true });
    await chain;
    expect(double.calls.filter(c => c.fn === "group-index-put").length).toBe(puts + 1);
    expect(db.raw.prepare(`SELECT log_id FROM group_log_index_puts`).all()).toEqual([]);

    // A report whose transaction rolls back leaves its rekey unmarked, so the next
    // report of the same cause queues it.
    const rekeys = () =>
      db.raw.prepare(`SELECT outbox_id FROM outbox WHERE op = 'grp.log-append'`).all().length;
    const report = {
      ...emptyReport(),
      rekeyOwed: [{ cause: "keys" as const, afterRev: 0, setGen: null, first: true }],
      keysChanged: [
        { userId: "acct-other", rev: 1, shrank: true, rosterVersion: 2, deviceIds: ["x"] },
      ],
    };
    const before = rekeys();
    rehandFails = true;
    await expect(stack.runtime.afterReport(CONV, report)).rejects.toThrow("report rolled back");
    expect(rekeys()).toBe(before);
    rehandFails = false;
    // MUTATION (the mark kept): the rekey is "already queued" for the process's life.
    await stack.runtime.afterReport(CONV, report);
    expect(rekeys()).toBe(before + 1);
  });
});

describe("GroupLogDuties: the rhythm", () => {
  function rig(
    convs: string[],
    failing: string | null = null,
    notReady: string | null = null,
    failure: Error = new Error("boom"),
    opts: { behind?: string[]; waiting?: string[]; behindFails?: boolean } = {},
  ) {
    const ran: string[] = [];
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const jobs: Array<Promise<unknown>> = [];
    const shrank: unknown[] = [];
    const duties = new GroupLogDuties({
      db: { runInTransaction: async fn => fn({} as never) },
      store: {
        liveConversations: async () => convs,
        behindConversations: async () => {
          if (opts.behindFails) throw new Error("the list could not be read");
          return opts.behind ?? [];
        },
        // The hand-over to a new own device: nothing owed in this rig.
        noteOwnDevices: async () => [],
        owedSiblings: async () => [],
        owedSiblingsNotedSince: async () => [],
      } as never,
      stack: {
        runtime: {
          dailyRead: async (c: string) => {
            ran.push(`read:${c}`);
            if (c === failing) throw failure;
            if (opts.waiting?.includes(c)) return "waiting";
            return c === notReady ? "not-ready" : { mark: null };
          },
          dailyLook: async (c: string, _read: unknown, cause: string) => {
            ran.push(`look:${c}:${cause}`);
          },
        },
        index: { runDue: async () => void ran.push("index") },
        memberKeys: {
          onOwnRosterShrank: async (cause: string, drawer: string | null) =>
            void shrank.push({ cause, drawer }),
        },
      } as never,
      wallet: { prefetchDue: async () => ({ nextAtMs: 5_000_000 }) },
      wayBack: { run: async () => void ran.push("way_back") } as never,
      peers: { dropPinnedNoticeDoors: async () => void ran.push("sweep") } as never,
      vanishedMembers: { pass: async () => void ran.push("vanished_members") },
      roster: {
        refresh: async () => undefined,
        headLink: () => ({
          authorization: { kind: "device", deviceId: "dev-revoker" },
          primaryDeviceId: "dev-primary",
        }),
        deviceIds: () => ["dev-primary"],
        isPrimary: () => true,
        admitterOf: () => null,
      } as never,
      selfDeviceId: "dev-primary",
      ownDeviceServes: async () => false,
      selfUserId: "own",
      handOverProfile: async () => ({ prefix: "p:", groupsHanded: async () => {} }),
      handOverArchiveKeys: async () => 0,
      nowMs: () => 1_000_000,
      random: () => 0,
      setTimer: (fn, ms) => {
        timers.push({ fn, ms });
        return timers.length;
      },
      clearTimer: () => undefined,
      run: (_l, work) => void jobs.push(work()),
    });
    return { duties, ran, timers, jobs, shrank };
  }

  it("reads every live group, says one failure by name and goes on, then the index, the way back, the sweep, and reschedules", async () => {
    const { duties, ran, timers, jobs } = rig(["c1", "c2"], "c1");
    duties.start();
    await Promise.all(jobs);
    expect(ran).toEqual([
      "read:c1",
      "read:c2",
      "look:c2:start",
      "index",
      "way_back",
      "sweep",
      "vanished_members",
    ]);
    // The daily read 12-36 h later (random 0: 12 h), the prefetch at the wallet's time.
    expect(timers.map(t => t.ms).sort((a, b) => a - b)).toEqual([4_000_000, 12 * 3_600_000]);
  });

  it("the list of groups known to be behind cannot be read: every group is still read and the next day's pass is armed", async () => {
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      const { duties, ran, timers, jobs } = rig(["c1", "c2"], null, null, new Error("boom"), {
        behindFails: true,
      });
      duties.start();
      const settled = await Promise.allSettled(jobs);
      expect(settled.every(s => s.status === "fulfilled")).toBe(true);
      // MUTATION: thrown — no group is read at this start and no daily pass is ever armed.
      expect(ran).toContain("read:c1");
      expect(ran).toContain("read:c2");
      expect(timers.map(t => t.ms)).toContain(12 * 3_600_000);
      expect(warn).toHaveBeenCalledWith("glog.read_behind_failed", expect.anything());
    } finally {
      warn.mockRestore();
    }
  });

  it("a group whose own create is still queued is said not ready at info, never as a failure", async () => {
    // MUTATION: the pass ignores the runtime's `not-ready` — nothing names the state; and a
    // GLOG_UNKNOWN for a group whose create landed stays the WARN `glog.daily_group_failed`.
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      const { duties, ran, jobs } = rig(["c1", "c2", "c3"], "c3", "c1");
      duties.start();
      await Promise.all(jobs);
      expect(ran.slice(0, 4)).toEqual(["read:c1", "read:c2", "read:c3", "look:c2:start"]);
      expect(info.mock.calls.filter(([m]) => m === "glog.daily_group_not_ready")).toEqual([
        ["glog.daily_group_not_ready", { conversation_id: "c1" }],
      ]);
      expect(warn.mock.calls.filter(([m]) => m === "glog.daily_group_failed")).toEqual([
        ["glog.daily_group_failed", { conversation_id: "c3", error: "boom" }],
      ]);
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });

  it("a group read the app's suspension cut off is said at info; a real transport failure stays a WARN", async () => {
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    const said = (spy: jest.SpyInstance) =>
      spy.mock.calls.filter(([m]) => m === "glog.daily_group_failed");
    try {
      const cut = new GlogTransportError("group-log-read: INTERRUPTED: suspended", true);
      const interrupted = rig(["c1", "c2"], "c1", null, cut);
      interrupted.duties.start();
      await Promise.all(interrupted.jobs);
      // The other groups are read all the same; the pass is not run again for it.
      expect(interrupted.ran.slice(0, 2)).toEqual(["read:c1", "read:c2"]);
      // MUTATION: said as before — a return from the background draws a WARN per group.
      expect(said(warn)).toEqual([]);
      expect(said(info)).toEqual([
        ["glog.daily_group_failed", { conversation_id: "c1", interrupted: true }],
      ]);

      info.mockClear();
      const timedOut = new GlogTransportError("group-log-read: TIMEOUT: no answer");
      const real = rig(["c1"], "c1", null, timedOut);
      real.duties.start();
      await Promise.all(real.jobs);
      expect(said(info)).toEqual([]);
      expect(said(warn)).toEqual([
        ["glog.daily_group_failed", { conversation_id: "c1", error: timedOut.message }],
      ]);
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });

  it("every start reads every live group's log: nothing is skipped by time", async () => {
    for (let start = 0; start < 2; start++) {
      const { duties, ran, jobs } = rig(["c1", "c2", "c3"]);
      duties.start();
      await Promise.all(jobs);
      // MUTATION: a kept time skips the reads of a start soon after the last.
      expect(ran.filter(r => r.startsWith("read:"))).toEqual(["read:c1", "read:c2", "read:c3"]);
    }
  });

  it("a group known to be behind is read first, then every other; every log before any look", async () => {
    const { duties, ran, jobs } = rig(["c1", "c2", "c3"], null, null, undefined, {
      behind: ["c3"],
    });
    duties.start();
    await Promise.all(jobs);
    // MUTATION: behind not first — a group whose notice was cut off holds its messages until
    //   every group before it was read.
    // MUTATION: one group read and looked at before the next is read.
    expect(ran.slice(0, 6)).toEqual([
      "read:c3",
      "read:c1",
      "read:c2",
      "look:c1:start",
      "look:c2:start",
      "look:c3:start",
    ]);
  });

  it("no rest between two groups: only the daily read and the prefetch are timed", async () => {
    const { duties, timers, jobs } = rig(["c1", "c2", "c3"]);
    duties.start();
    await Promise.all(jobs);
    // MUTATION: a rest between groups — a timer armed per group.
    expect(timers.map(t => t.ms).sort((a, b) => a - b)).toEqual([4_000_000, 12 * 3_600_000]);
  });

  it("a group whose read waits out the server's limit is not looked at by the pass; its wait does both", async () => {
    const { duties, ran, jobs } = rig(["c1", "c2"], null, null, undefined, { waiting: ["c1"] });
    duties.start();
    await Promise.all(jobs);
    expect(ran.slice(0, 3)).toEqual(["read:c1", "read:c2", "look:c2:start"]);
  });

  it("the once-a-day timer's pass looks whatever the mark says", async () => {
    const { duties, ran, timers, jobs } = rig(["c1"]);
    duties.start();
    await Promise.all(jobs);
    ran.length = 0;
    timers.find(t => t.ms === 12 * 3_600_000)!.fn();
    await Promise.all(jobs);
    expect(ran.slice(0, 2)).toEqual(["read:c1", "look:c1:daily"]);
  });

  it("makes a draw due when the own roster lost a device, the revoking link's co-signer drawing", async () => {
    const { duties, shrank } = rig([]);
    await duties.onOwnRosterRecorded(true);
    expect(shrank).toEqual([{ cause: "revocation", drawer: "dev-revoker" }]);
    await duties.onOwnRosterRecorded(false);
    expect(shrank).toHaveLength(1);
  });
});

describe("GroupLogWayBack (the second moment)", () => {
  let db: TestDb;
  beforeEach(() => {
    db = makeTestDb();
  });
  afterEach(() => db.close());

  it("does nothing without kept keys, and deletes keys older than 30 days", async () => {
    let held: Uint8Array | null = null;
    const store = {
      read: async () => held,
      write: async (b: Uint8Array) => void (held = b.slice()),
      remove: async () => void (held = null),
    };
    const now = { ms: 10 * 86_400_000 };
    const wb = new GroupLogWayBack({
      db,
      store: new GroupLogStore(),
      keys: store,
      stack: {} as never,
      transport: {} as never,
      tokens: {} as never,
      peers: { isBlocked: async () => false },
      selfUserId: ME,
      nowMs: () => now.ms,
    });
    expect(await wb.run()).toBe("none");
    // Said once, so a restore cover waiting on the index read is answered.
    expect(db.raw.prepare(`SELECT answer FROM group_log_way_back_read`).all()).toEqual([
      { answer: "none" },
    ]);
    await keepWayBackKeys(store, randomBytes(32), now.ms);
    now.ms += WAY_BACK_LIFE_MS + 1;
    expect(await wb.run()).toBe("expired");
    expect(held).toBeNull();
  });
});

describe("GroupLogWayBack: an empty or unknown index never settles", () => {
  let db: TestDb;
  beforeEach(() => {
    db = makeTestDb();
  });
  afterEach(() => db.close());

  function wayBackOver(double: GroupLogDouble, now: { ms: number }) {
    let held: Uint8Array | null = null;
    const keys = {
      read: async () => held,
      write: async (b: Uint8Array) => void (held = b.slice()),
      remove: async () => void (held = null),
    };
    const store = new GroupLogStore();
    const index = new GroupLogIndex({
      store,
      transport: double,
      keys: () => null,
      nowMs: () => now.ms,
      random: Math.random,
    });
    const wb = new GroupLogWayBack({
      db,
      store,
      keys,
      stack: { index } as never,
      transport: double,
      tokens: {} as never,
      peers: { isBlocked: async () => false },
      selfUserId: ME,
      nowMs: () => now.ms,
    });
    return { wb, keys, store, held: () => held };
  }

  const indexGets = (double: GroupLogDouble) =>
    double.calls.filter(c => c.fn === "group-index-get").length;

  // An owner forgot its only phone minutes after creating a group; its entry
  // was still owed, recovery read GROUP_INDEX_UNKNOWN, the way back settled and deleted the keys.
  it("an unknown index awaits: the keys stay, the read is not repeated daily, and an announce rearms it", async () => {
    const now = { ms: 10 * 86_400_000 };
    const double = new GroupLogDouble(() => now.ms);
    const { wb, keys, store, held } = wayBackOver(double, now);
    await keepWayBackKeys(keys, randomBytes(32), now.ms);
    // The double answers as the server does for an index with no pin.
    await expect(
      double.indexGet({
        indexId: new Uint8Array(32),
        page: 0,
        unixMinute: 0,
        counter: 0,
        sig: new Uint8Array(64),
      }),
    ).rejects.toBeInstanceOf(GroupIndexUnknownError);
    const before = indexGets(double);
    // MUTATION: settled on the empty read (the older code) — the R keys are deleted.
    expect(await wb.run()).toBe("awaiting");
    expect(held()).not.toBeNull();
    expect(db.raw.prepare(`SELECT answer, entries FROM group_log_way_back_read`).all()).toEqual([
      { answer: "unknown", entries: 0 },
    ]);
    // The next day's pass reads nothing: no daily loop on an empty index.
    // MUTATION: read again every day — an index nothing will ever add to is asked for 30 days.
    const afterFirst = indexGets(double);
    expect(afterFirst).toBeGreaterThan(before);
    now.ms += 86_400_000;
    expect(await wb.run()).toBe("awaiting");
    expect(indexGets(double)).toBe(afterFirst);
    // Something new arrived (a co-member's announce): the index is read again.
    await db.runInTransaction(tx => store.rearmWayBack(tx));
    expect(await wb.run()).toBe("awaiting");
    expect(indexGets(double)).toBeGreaterThan(afterFirst);
    // The 30 days still end it.
    now.ms += WAY_BACK_LIFE_MS;
    expect(await wb.run()).toBe("expired");
    expect(held()).toBeNull();
  });

  it("any other failure of the read is thrown as it came, recorded by name, and the keys are kept", async () => {
    const now = { ms: 10 * 86_400_000 };
    const double = new GroupLogDouble(() => now.ms);
    double.indexGet = async () => {
      throw new Error("gateway is starting");
    };
    const { wb, keys, held } = wayBackOver(double, now);
    await keepWayBackKeys(keys, randomBytes(32), now.ms);
    await expect(wb.run()).rejects.toThrow("gateway is starting");
    expect(held()).not.toBeNull();
    expect(db.raw.prepare(`SELECT answer, error FROM group_log_way_back_read`).all()).toEqual([
      { answer: "failed", error: "gateway is starting" },
    ]);
  });
});
