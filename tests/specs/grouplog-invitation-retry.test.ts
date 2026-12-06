/**
 * A private group's invitation is followed again on facts: an invitee's
 * phone held the invitation (`glog.invite` through its mailbox), the follow lost its answer on a
 * socket the OS closed (Android, backgrounded), and nothing tried again before the next daily
 * read, 12 to 36 hours later — the group appeared after a relaunch (iPhone) or never (Seeker).
 *
 * `GroupLogRuntime` on real SQLite with the real store's invitation rows; the log's read, the
 * token source, the applier's start and the reader are stood in for (stated): the read answers a
 * live log, `beginAsInvitee` records a started log whose genesis owner key is the invitation's,
 * the reader's catch-up is counted. What is held:
 *
 *   - receipt is logged by name (`glog.invitation_received`);
 *   - a follow whose read token lost its answer keeps the invitation, counts it (`tries`) and
 *     says it by name (`glog.invitation_follow_failed`), and the next connect or foreground pass
 *     follows it;
 *   - a notice for the log of a held invitation follows it (never `glog.control_unknown_log`);
 *   - a log started whose first read failed is read again by the next pass;
 *   - a log that answers `GLOG_UNKNOWN` ends the invitation, by name;
 *   - one pass at a time; a fact during a run makes it run once more;
 *   - an invitation ahead of the live log held here is never judged by its stale head —
 *     a forged one is dropped on its receipt, a valid one kept untold, the log read, then dropped
 *     as a duplicate or told (a debt on its row) once the erase its removal armed is carried out;
 *     a re-follow lifts the rooms' erases with the group's.
 */
import { randomBytes } from "@/data/crypto/core";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { armConversationWipe } from "@/data/repositories/conversationWipes";
import { GROUP_INVITATION_LAID_IN } from "@/infrastructure/delivery/openedTeller";
import type { GroupLogControl } from "@/infrastructure/grouplog/control";
import { GroupLogRuntime } from "@/infrastructure/grouplog/GroupLogRuntime";
import { GroupLogStore, type LogState } from "@/infrastructure/grouplog/GroupLogStore";
import { GlogUnknownError, type GlogSpendToken } from "@/infrastructure/grouplog/transport";

import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { plainOwnSeal } from "../helpers/ownSealDouble";

const ME = "acct-invitee-7a6b5c4d";
const INVITER = "acct-inviter-1e2f3a4b";
const CONV = "conv-private-0f9e8d7c";
const LOG_ID = randomBytes(32);
const GENESIS_OWNER = randomBytes(32);
const LOST = "rpc call log.issue lost its answer: socket closed (1006)";

/** The store, with the log's start stood in for: `beginAsInvitee` records what `load` answers. */
class Store extends GroupLogStore {
  readonly started = new Map<string, LogState>();
  override async load(conversationId: string, tx: Tx): Promise<LogState | null> {
    return this.started.get(conversationId) ?? super.load(conversationId, tx);
  }
  override async conversationOfLog(logId: Uint8Array, tx: Tx): Promise<string | null> {
    for (const [conv, s] of this.started) if (Buffer.from(s.logId).equals(logId)) return conv;
    return super.conversationOfLog(logId, tx);
  }
  override async forget(conversationId: string, tx: Tx): Promise<void> {
    this.started.delete(conversationId);
    await super.forget(conversationId, tx);
  }
}

interface Job {
  label: string;
  work: () => Promise<void>;
}

let db: TestDb;
let info: jest.SpyInstance;
let warn: jest.SpyInstance;
beforeEach(() => {
  db = makeTestDb();
  info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
  warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  db.close();
  jest.restoreAllMocks();
});

function rig(opts: { store?: Store } = {}) {
  const store = opts.store ?? new Store();
  const jobs: Job[] = [];
  const faults = {
    /** Each read token asked throws this, once, until the list is empty. */
    tokenFailures: [] as Error[],
    /** Each catch-up throws this, once, until the list is empty. */
    catchUpFailures: [] as Error[],
    /** The log's read throws this once. */
    readFailure: null as Error | null,
    /** A read token waits for this. */
    tokenGate: Promise.resolve(),
    /** What a deposit's receipt is judged (`noteReceipt`). */
    receipt: "held" as "held" | "invalid" | "equivocated",
    /** Each tell throws this, once, until the list is empty. */
    tellFailures: [] as Error[],
    /** What a catch-up applies to the held log (the read of a live log). */
    onCatchUp: null as ((conv: string) => void) | null,
    /** What happens on the device while the invitation's own read is in the air. */
    onRead: null as (() => void) | null,
  };
  const counts = {
    tokens: 0,
    reads: 0,
    catchUps: [] as string[],
    begun: 0,
    receipts: [] as number[],
    told: [] as Array<{ conversationId: string; inviterUserId: string }>,
  };
  const runtime = new GroupLogRuntime({
    db,
    store,
    outbox: {} as never,
    applier: {
      noteReceipt: async (_conv: string, rev: number) => {
        counts.receipts.push(rev);
        return faults.receipt;
      },
      beginAsInvitee: async (conv: string, logId: Uint8Array) => {
        counts.begun++;
        store.started.set(conv, {
          conversationId: conv,
          logId,
          state: "live",
          head: null,
          ownerChain: [{ gen: 0, pub: GENESIS_OWNER }],
        } as unknown as LogState);
        return { ok: true };
      },
    } as never,
    reader: {
      catchUp: async (conv: string) => {
        counts.catchUps.push(conv);
        const e = faults.catchUpFailures.shift();
        if (e) throw e;
        faults.onCatchUp?.(conv);
        return [];
      },
    } as never,
    reach: {} as never,
    memberKeys: {} as never,
    peers: {
      isBlocked: async () => false,
      adoptDoorFrom: async () => undefined,
    } as never,
    transport: {
      read: async () => {
        counts.reads++;
        faults.onRead?.();
        const e = faults.readFailure;
        faults.readFailure = null;
        if (e) throw e;
        return {
          genesis: {},
          entries: [],
          oldestRev: 0,
          tailRev: 3,
          tailHash: new Uint8Array(32),
          more: false,
          state: "live",
          kept: [],
        } as never;
      },
    },
    tokens: {
      readToken: async (): Promise<GlogSpendToken> => {
        counts.tokens++;
        await faults.tokenGate;
        const e = faults.tokenFailures.shift();
        if (e) throw e;
        return { keyDay: 1, value: new Uint8Array(96) };
      },
      writeTokens: async () => [],
    },
    claims: {} as never,
    roster: {} as never,
    device: {} as never,
    rejoinKey: {} as never,
    identity: {} as never,
    selfUserId: ME,
    nowMs: () => Date.UTC(2026, 10, 16, 9, 0, 0),
    random: () => 0.5,
    afterCommit: (_tx, work, label) => void jobs.push({ label, work }),
    ownSeal: plainOwnSeal,
    run: (label, work) => void jobs.push({ label, work: async () => void (await work()) }),
    readdress: async () => undefined,
    tellInvitation: async (conversationId: string, inviterUserId: string) => {
      const e = faults.tellFailures.shift();
      if (e) throw e;
      counts.told.push({ conversationId, inviterUserId });
    },
  });
  /** Run the after-commit jobs queued so far, as `makeAfterCommit` does (each once). */
  const runJobs = async (): Promise<string[]> => {
    const ran: string[] = [];
    for (const j of jobs.splice(0)) {
      ran.push(j.label);
      await j.work();
    }
    return ran;
  };
  const control = (c: GroupLogControl) =>
    db.runInTransaction(tx =>
      runtime.onControl({ userId: INVITER, deviceId: "d1" }, c, tx as unknown as Tx),
    );
  return { runtime, store, jobs, runJobs, faults, counts, control };
}

const invite = (rev = 2): GroupLogControl => ({
  type: "glog.invite",
  conversationId: CONV,
  logId: LOG_ID,
  rev,
  entryHash: randomBytes(32),
  receipt: randomBytes(64),
  inviteSecret: randomBytes(32),
  genesisOwnerPub: GENESIS_OWNER,
  door: { doorId: "door-1", token: "tok-1", expiresMin: 99_999_999, issuerDevice: "d1" },
});

const notice = (): GroupLogControl => ({
  type: "glog.notice",
  logId: LOG_ID,
  rev: 3,
  entryHash: randomBytes(32),
  receipt: randomBytes(64),
});

const heldRows = () =>
  db.raw.prepare(`SELECT conversation_id, tries FROM group_log_invitations_in`).all() as Array<{
    conversation_id: string;
    tries: number;
  }>;

const said = (spy: jest.SpyInstance, name: string) =>
  spy.mock.calls.filter(c => c[0] === name).map(c => c[1] as Record<string, unknown>);

describe("an invitation whose follow failed is followed again on facts", () => {
  it("logs receipt, keeps the invitation counted and named, and the next connect follows it", async () => {
    const { runtime, runJobs, faults, counts, control } = rig();
    faults.tokenFailures.push(new Error(LOST));
    await control(invite());
    // MUTATION: nothing logged at receipt — "never arrived" and "arrived, follow failed" read
    // the same in the device log.
    expect(said(info, "glog.invitation_received")).toEqual([{ conversation_id: CONV }]);
    expect(await runJobs()).toEqual(["glog.follow_invitation"]);
    // MUTATION: the invitation dropped, or its failure left to the after-commit runner's
    // generic line — it is kept, counted and said by name.
    expect(heldRows()).toEqual([{ conversation_id: CONV, tries: 1 }]);
    expect(said(warn, "glog.invitation_follow_failed")).toEqual([
      { conversation_id: CONV, tries: 1, reason: "received", error: LOST },
    ]);
    // A second failure counts on.
    faults.tokenFailures.push(new Error(LOST));
    await runtime.heldInvitationsPass("foreground");
    expect(heldRows()).toEqual([{ conversation_id: CONV, tries: 2 }]);
    // The socket connects: followed, read, the invitation spent.
    await runtime.heldInvitationsPass("connect");
    expect(heldRows()).toEqual([]);
    expect(counts.catchUps).toEqual([CONV]);
    expect(said(info, "glog.invitation_followed")).toEqual([
      { conversation_id: CONV, outcome: "followed" },
    ]);
  });

  it("follows a held invitation when a notice for its log arrives, never dropping it as unknown", async () => {
    const { runJobs, faults, counts, control } = rig();
    faults.tokenFailures.push(new Error(LOST));
    await control(invite());
    await runJobs();
    expect(heldRows()).toHaveLength(1);
    await control(notice());
    // MUTATION: the notice branch removed — `glog.control_unknown_log` and no follow.
    expect(said(info, "glog.control_unknown_log")).toEqual([]);
    expect(said(info, "glog.notice_for_held_invitation")).toEqual([{ conversation_id: CONV }]);
    expect(await runJobs()).toEqual(["glog.held_invitations"]);
    expect(heldRows()).toEqual([]);
    expect(counts.catchUps).toEqual([CONV]);
  });

  it("reads again on the next pass a log whose first read failed after the follow committed", async () => {
    const { runtime, runJobs, faults, counts, control } = rig();
    faults.catchUpFailures.push(new Error("glog.read lost its answer"));
    await control(invite());
    await runJobs();
    // The follow committed (the invitation is spent); the read did not finish, said by name.
    expect(heldRows()).toEqual([]);
    expect(said(warn, "glog.invitation_read_failed")).toEqual([
      { conversation_id: CONV, reason: "followed", error: "glog.read lost its answer" },
    ]);
    // MUTATION: the failed read forgotten — the group stays invisible until the daily read.
    await runtime.heldInvitationsPass("connect");
    expect(counts.catchUps).toEqual([CONV, CONV]);
    // Read: nothing more owed.
    await runtime.heldInvitationsPass("foreground");
    expect(counts.catchUps).toEqual([CONV, CONV]);
  });

  it("ends the invitation by name when its log answers GLOG_UNKNOWN", async () => {
    const { runJobs, faults, control } = rig();
    faults.readFailure = new GlogUnknownError("no such log");
    await control(invite());
    await runJobs();
    // MUTATION: retried for ever (kept and counted) — the log will never answer otherwise.
    expect(heldRows()).toEqual([]);
    expect(said(warn, "glog.invitation_dropped")).toEqual([
      { conversation_id: CONV, reason: "GLOG_UNKNOWN" },
    ]);
    expect(said(warn, "glog.invitation_follow_failed")).toEqual([]);
  });

  it("runs one pass at a time; a fact during a run makes it run once more", async () => {
    const { runtime, runJobs, faults, counts, control } = rig();
    let release!: () => void;
    faults.tokenGate = new Promise<void>(r => (release = r));
    faults.tokenFailures.push(new Error(LOST), new Error(LOST));
    await control(invite());
    const first = runJobs();
    await new Promise(r => setImmediate(r));
    expect(counts.tokens).toBe(1);
    // MUTATION: a second pass in parallel — two reads of one invitation at once.
    const second = runtime.heldInvitationsPass("connect");
    await new Promise(r => setImmediate(r));
    expect(counts.tokens).toBe(1);
    release();
    await Promise.all([first, second]);
    // The run, then once more for the fact that came during it.
    expect(counts.tokens).toBe(2);
    expect(heldRows()).toEqual([{ conversation_id: CONV, tries: 2 }]);
  });
});

describe("an invitation that arrives is said to the deposit teller once", () => {
  const laidIn = () =>
    db.emitted.filter(e => e.topic === GROUP_INVITATION_LAID_IN).map(e => e.payload);

  it("says the invitation after its commit; the same invitation again and its follow say nothing more", async () => {
    const { runJobs, control } = rig();
    const inv = invite();
    await control(inv);
    // MUTATION: not said — the row is deleted by the follow and a pulled invitation posts nothing.
    expect(laidIn()).toEqual([{ conversationId: CONV, inviterUserId: INVITER }]);
    // The same invitation delivered again while it is held.
    await control(inv);
    // MUTATION: said on every delivery — one invitation posts once per copy.
    expect(laidIn()).toEqual([{ conversationId: CONV, inviterUserId: INVITER }]);
    // Followed: the log started, the row spent, nothing more said.
    await runJobs();
    expect(heldRows()).toEqual([]);
    expect(laidIn()).toEqual([{ conversationId: CONV, inviterUserId: INVITER }]);
    // A new invitation (another entry of the log) is a new one.
    await control(invite());
    expect(laidIn()).toEqual([
      { conversationId: CONV, inviterUserId: INVITER },
      { conversationId: CONV, inviterUserId: INVITER },
    ]);
  });
});

describe("an invitation ahead of the log this device holds is judged after its read", () => {
  const ROOM = "conv-private-room-5a6b7c8d";
  const REMOVAL_REV = 22;
  const INVITE_REV = 23;
  const laidIn = () => db.emitted.filter(e => e.topic === GROUP_INVITATION_LAID_IN);
  const owedRows = () =>
    db.raw
      .prepare(`SELECT conversation_id, tell_owed FROM group_log_invitations_in`)
      .all() as Array<{ conversation_id: string; tell_owed: number }>;
  const wipeRow = (conv: string) =>
    db.raw
      .prepare(`SELECT wiped_at FROM conversation_wipes WHERE conversation_id = ?`)
      .get(conv) as { wiped_at: string | null } | undefined;

  /** The log as this device held it before the removal: live, ACCEPTED, at `tailRev`. */
  const holdLive = (store: Store, tailRev: number, rooms: string[] = []) =>
    store.started.set(CONV, {
      conversationId: CONV,
      logId: LOG_ID,
      state: "live",
      tailRev,
      head: {
        link: {
          members: [{ userId: ME, status: "ACCEPTED" }],
          rooms: rooms.map(conversationId => ({ conversationId })),
        },
      },
      ownerChain: [{ gen: 0, pub: GENESIS_OWNER }],
    } as unknown as LogState);

  /** What the read applies when it reaches the removal: the log left, the erase armed. */
  const removalApplied = (store: Store) => (conv: string) => {
    const s = store.started.get(conv)!;
    store.started.set(conv, {
      ...s,
      state: "left",
      tailRev: REMOVAL_REV,
      head: { link: { ...s.head!.link, members: [] } },
    } as unknown as LogState);
    db.raw
      .prepare(
        `INSERT INTO conversation_wipes (conversation_id, user_id, reason, member_seq, armed_at, wiped_at)
         VALUES (?, ?, 'removed', NULL, '2026-11-22T19:16:00.000Z', NULL)`,
      )
      .run(conv, ME);
  };
  const carryOutWipe = () =>
    db.raw.prepare(`UPDATE conversation_wipes SET wiped_at = '2026-11-22T19:16:05.000Z'`).run();

  it("a forged far-ahead invitation (its receipt junk) is dropped by name and the live log is left as it is", async () => {
    const { store, runJobs, faults, counts, control } = rig();
    holdLive(store, 10);
    faults.receipt = "invalid";
    await control(invite(10_000));
    // MUTATION: the receipt not checked — the forged invitation is kept and followed.
    expect(counts.receipts).toEqual([10_000]);
    expect(heldRows()).toEqual([]);
    expect(said(warn, "glog.invitation_dropped")).toEqual([{ reason: "GLOG_RECEIPT_INVALID" }]);
    expect(laidIn()).toEqual([]);
    await runJobs();
    expect(store.started.get(CONV)?.state).toBe("live");
    expect(counts.begun).toBe(0);
  });

  it("removal and re-invitation released invite-first: kept untold, the log read, the removal applied, then shown and told once", async () => {
    const { runtime, store, runJobs, faults, counts, control } = rig();
    holdLive(store, 20);
    faults.onCatchUp = removalApplied(store);
    await control(invite(INVITE_REV));
    // MUTATION (GroupLogRuntime.onInvitation): the stale head decides — dropped
    // GROUP_ALREADY_MEMBER, and the removal then leaves the member with no invitation.
    expect(said(info, "glog.invitation_dropped")).toEqual([]);
    expect(owedRows()).toEqual([{ conversation_id: CONV, tell_owed: 1 }]);
    // MUTATION: told at the deposit — a duplicate the read then drops would notify too.
    expect(laidIn()).toEqual([]);
    await runJobs();
    // The log was read first; the removal it applied armed the erase, which is not carried out:
    // the invitation waits, untold, and the live log was never forgotten under it.
    expect(counts.catchUps).toEqual([CONV]);
    expect(said(info, "glog.invitation_waiting")).toEqual([
      { conversation_id: CONV, reason: "GROUP_ERASE_OWED" },
    ]);
    expect(counts.told).toEqual([]);
    expect(counts.begun).toBe(0);
    expect(owedRows()).toEqual([{ conversation_id: CONV, tell_owed: 1 }]);
    // Nothing to follow while the erase is owed.
    expect(await runtime.wipesCarriedOut()).toBe(false);
    // The drain carries the erase out: the pass runs for it, tells, and follows.
    carryOutWipe();
    // MUTATION (wipesCarriedOut): not run — the re-invitation waits for the next connect.
    expect(await runtime.wipesCarriedOut()).toBe(true);
    // MUTATION (followInvitation): the debt cleared without the post — never told.
    expect(counts.told).toEqual([{ conversationId: CONV, inviterUserId: INVITER }]);
    expect(counts.begun).toBe(1);
    expect(heldRows()).toEqual([]);
    expect(wipeRow(CONV)).toBeUndefined();
    expect(said(info, "glog.invitation_followed").pop()).toEqual({
      conversation_id: CONV,
      outcome: "followed",
    });
    expect(laidIn()).toEqual([]);
  });

  it("the debt survives a restart between the keep and the judgement, and a failed post", async () => {
    const first = rig();
    holdLive(first.store, 20);
    await first.control(invite(INVITE_REV));
    expect(owedRows()).toEqual([{ conversation_id: CONV, tell_owed: 1 }]);
    // The process ends here: a new runtime over the same database and log.
    const { runtime, store, faults, counts } = rig({ store: first.store });
    faults.onCatchUp = removalApplied(store);
    await runtime.heldInvitationsPass("connect");
    carryOutWipe();
    faults.tellFailures.push(new Error("ntfy post refused"));
    await runtime.wipesCarriedOut();
    // The post failed: the follow is counted as failed, the debt kept.
    expect(counts.told).toEqual([]);
    expect(owedRows()).toEqual([{ conversation_id: CONV, tell_owed: 1 }]);
    expect(said(warn, "glog.invitation_follow_failed").pop()).toMatchObject({
      conversation_id: CONV,
      error: "ntfy post refused",
    });
    await runtime.heldInvitationsPass("foreground");
    expect(counts.told).toEqual([{ conversationId: CONV, inviterUserId: INVITER }]);
    expect(heldRows()).toEqual([]);
  });

  it("an invitation the read shows a duplicate (still ACCEPTED at or past its rev) is dropped and never told", async () => {
    const { store, runJobs, faults, counts, control } = rig();
    holdLive(store, 20);
    faults.onCatchUp = conv => {
      const s = store.started.get(conv)!;
      store.started.set(conv, { ...s, tailRev: INVITE_REV + 1 } as LogState);
    };
    await control(invite(INVITE_REV));
    await runJobs();
    // MUTATION (judgeAgainstHeldLog's duplicate): followed — the live log forgotten for it.
    expect(said(info, "glog.invitation_dropped")).toEqual([
      { conversation_id: CONV, reason: "GROUP_ALREADY_MEMBER" },
    ]);
    expect(heldRows()).toEqual([]);
    expect(counts.told).toEqual([]);
    expect(laidIn()).toEqual([]);
    expect(counts.begun).toBe(0);
    expect(store.started.get(CONV)?.state).toBe("live");
  });

  it("an invitation at a rev the held head already passed, listing this account ACCEPTED, is dropped at once and not told", async () => {
    const { store, runJobs, counts, control } = rig();
    holdLive(store, INVITE_REV);
    await control(invite(INVITE_REV));
    expect(said(info, "glog.invitation_dropped")).toEqual([{ reason: "GROUP_ALREADY_MEMBER" }]);
    expect(counts.receipts).toEqual([]);
    expect(heldRows()).toEqual([]);
    expect(laidIn()).toEqual([]);
    await runJobs();
    expect(counts.told).toEqual([]);
  });

  it("a log that never reaches the invitation keeps it waiting, never forgotten", async () => {
    const { runtime, store, runJobs, counts, control } = rig();
    holdLive(store, 20);
    await control(invite(INVITE_REV));
    await runJobs();
    await runtime.heldInvitationsPass("connect");
    // MUTATION (followInvitation's "behind"): followed at once — a live membership erased on an
    // invitation's word.
    expect(counts.begun).toBe(0);
    expect(counts.reads).toBe(0);
    expect(store.started.get(CONV)?.state).toBe("live");
    expect(said(info, "glog.invitation_waiting")).toEqual([
      { conversation_id: CONV, reason: "GROUP_LOG_BEHIND_INVITATION" },
      { conversation_id: CONV, reason: "GROUP_LOG_BEHIND_INVITATION" },
    ]);
    expect(owedRows()).toEqual([{ conversation_id: CONV, tell_owed: 1 }]);
  });

  it("a log that became live and behind while the invitation's read was in the air is not forgotten: the start waits", async () => {
    const { store, runJobs, faults, counts, control } = rig();
    await control(invite(INVITE_REV));
    faults.onRead = () => holdLive(store, 20);
    await runJobs();
    // MUTATION (startInvitedLog): forgotten regardless — the live log erased under the start.
    expect(counts.reads).toBe(1);
    expect(counts.begun).toBe(0);
    expect(store.started.get(CONV)?.state).toBe("live");
    expect(said(info, "glog.invitation_followed")).toEqual([
      { conversation_id: CONV, outcome: "waiting" },
    ]);
    expect(heldRows()).toHaveLength(1);
  });

  it("a re-follow lifts the rooms' carried-out erases with the group's, so a second removal erases the rooms too", async () => {
    const { store, runJobs, counts, control } = rig();
    holdLive(store, 20, [ROOM]);
    store.started.set(CONV, { ...store.started.get(CONV)!, state: "left" } as LogState);
    for (const conv of [CONV, ROOM]) {
      db.raw
        .prepare(
          `INSERT INTO conversation_wipes (conversation_id, user_id, reason, member_seq, armed_at, wiped_at)
           VALUES (?, ?, 'removed', NULL, '2026-11-22T19:16:00.000Z', '2026-11-22T19:16:05.000Z')`,
        )
        .run(conv, ME);
    }
    await control(invite(INVITE_REV));
    await runJobs();
    expect(counts.begun).toBe(1);
    // MUTATION: the group's tombstone alone lifted — the room's stands at the same seq.
    expect(wipeRow(CONV)).toBeUndefined();
    expect(wipeRow(ROOM)).toBeUndefined();
    // Removed again: the room's erase is armed afresh (a tombstone at the same seq arms nothing).
    const armed = await db.runInTransaction(tx =>
      armConversationWipe(tx as unknown as Tx, {
        conversationId: ROOM,
        userId: ME,
        reason: "removed",
        markSelfLeft: true,
      }),
    );
    expect(armed).toBe(true);
  });
});
