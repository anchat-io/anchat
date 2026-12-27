/**
 * Where the initial snapshot stands is kept in the account's own database, and a sign-out
 * keeps it.
 *
 * Switching account is a sign-out and a sign-in. The sign-out sweeps the app's settings store
 * and keeps the account's database; the marks that said "this database's snapshot finished"
 * lived in that store, so every sign-in downloaded the whole account again over a database that
 * already held it. The marks are now rows of the database (`snapshot_marks`), written in the
 * transactions that write what they say.
 *
 * The REAL runner over real SQLite with the real schema, the server's pages scripted, and the
 * sign-out's sweep of the settings store exactly as `clearAllCaches` applies it. A sign-in is a
 * new stack over the same database.
 */
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => ({}) }));
const mockPages: { next: Array<Record<string, unknown>>; asked: number[] } = {
  next: [],
  asked: [],
};
jest.mock("@/auth/authRpc", () => ({
  authRpcInvoke: async (_op: string, params: { cursor: number }) => {
    mockPages.asked.push(params.cursor);
    const page = mockPages.next.shift();
    if (!page) throw new Error("no page scripted");
    return page;
  },
}));
jest.mock("@/data/crypto/v2/deviceInstallId", () => ({
  historyDeviceId: async () => "device-1",
}));

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { LOCAL_MIGRATIONS, SCHEMA_MIGRATIONS_DDL } from "../../db/migrations/_generated/local";
import {
  isInitialBackfillDone,
  runBackfill,
  runInitialBackfill,
  runMembersSnapshotOnce,
} from "@/infrastructure/sync/backfillSnapshot";
import {
  noteSnapshotDone,
  noteSnapshotResume,
  readSnapshotMarks,
} from "@/data/repositories/SnapshotMarksRepository";
import {
  RETIRED_SNAPSHOT_MARK_PREFIXES,
  sweepRetiredSnapshotMarks,
} from "@/infrastructure/sync/retiredSnapshotMarks";
import { runLaunchSweeps } from "@/providers/launchSweeps";
import { SyncStateRepository } from "@/data/repositories/SyncStateRepository";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { GroupBanRepository } from "@/data/repositories/GroupBanRepository";
import { keptBySignOut } from "@/features/settings/services/logoutKeptStorage";
import { DEVICE_KEY_RECORD_PREFIX } from "@/infrastructure/auth/deviceSessionKey";

const ME = "me";
const G = "g1";
const ROOT = join(__dirname, "..", "..");

let db: TestDb;

/** A stack over the database: each call is a new one, as each sign-in builds its own. */
function infra(over: TestDb = db) {
  const anything = (): unknown =>
    new Proxy(
      {},
      {
        get: (_t, key) =>
          key === "then" ? undefined : async () => (String(key).startsWith("list") ? [] : null),
      },
    );
  return new Proxy(
    {
      db: over,
      syncStateRepo: new SyncStateRepository(over as never),
      conversationRepo: new ConversationRepository(over as never),
      participantRepo: new ConversationParticipantRepository(over as never),
      groupBanRepo: new GroupBanRepository(over as never),
      syncEngine: { subscribeTopic: () => undefined },
      emitter: {
        emit: () => undefined,
        emitImmediate: () => undefined,
        runCoalesced: async (fn: () => Promise<void>) => fn(),
      },
      isThisDeviceMember: () => false,
      enqueueSenderKeyPull: () => undefined,
    } as Record<string, unknown>,
    { get: (t, key: string) => (key in t ? t[key] : anything()) },
  ) as never;
}

/** What `clearAllCaches` does to the settings store on any sign-out. */
async function signOutSweep(): Promise<void> {
  const keys = (await AsyncStorage.getAllKeys()).filter(key => !keptBySignOut(key));
  await AsyncStorage.multiRemove(keys);
}

/** A page of one direct conversation, with what its reads saw. */
const page = (cursor: number | null, cid: string, tips: Record<string, number>) => ({
  cursor,
  conversations: [{ conversation_id: cid, conversation_type: "DIRECT", server_seq: 1 }],
  topic_tips: tips,
  topic_tips_unread: [],
});

/** A page of one group whose member list the server states complete (or not). */
const groupPage = (stated: boolean) => ({
  cursor: null,
  conversations: [
    {
      conversation_id: G,
      conversation_type: "GROUP",
      is_public: 1,
      crypto_model: "archive",
      seq_domain: "server",
      server_seq: 1,
      created_by: "a",
    },
  ],
  participants: [
    {
      participant_id: `p-${ME}`,
      conversation_id: G,
      user_id: ME,
      role: "MEMBER",
      acceptance_status: "ACCEPTED",
      joined_at: "t",
      left_at: null,
      invited_by: null,
      requested_by: null,
      ghost_trail_exempt: 0,
      server_seq: 2,
    },
  ],
  topic_tips: { [`conversation/${G}`]: 5 },
  topic_tips_unread: [],
  ...(stated ? { participant_lists: [G] } : {}),
});

type MarksRecord = {
  done_ms: number | null;
  resume_cursor: number | null;
  resume_tips: string | null;
  members_stated: number;
};
const marksRow = (over: TestDb = db) =>
  (over.raw.prepare(`SELECT * FROM snapshot_marks`).all() as MarksRecord[])[0];
const cursor = (topic: string) =>
  (
    db.raw.prepare(`SELECT last_seq FROM local_sync_state WHERE topic = ?`).get(topic) as
      { last_seq: number } | undefined
  )?.last_seq;
const restore = () =>
  db.raw
    .prepare(`SELECT snapshot_ms, snapshot_error FROM account_restore WHERE user_id = ?`)
    .get(ME) as { snapshot_ms: number | null; snapshot_error: string | null } | undefined;

beforeAll(() => {
  for (const m of ["warn", "info", "log"] as const) {
    jest.spyOn(console, m).mockImplementation(() => {});
  }
});
beforeEach(async () => {
  db = makeTestDb();
  mockPages.next = [];
  mockPages.asked = [];
  await AsyncStorage.clear();
});
afterEach(() => db.close());

describe("a sign-out keeps where the snapshot stands", () => {
  it("a whole run, a sign-out, a sign-in: the server is asked nothing more", async () => {
    mockPages.next = [page(null, "a", { "user/me/feed": 40, "conversation/a": 9 })];
    const first = await runInitialBackfill(infra(), ME);
    expect(mockPages.asked).toEqual([0]);
    await signOutSweep();
    const answer = await runInitialBackfill(infra(), ME);
    // MUTATION: done kept anywhere the sign-out sweeps — the sign-in downloads the account again.
    expect(mockPages.asked).toEqual([0]);
    expect([first, answer]).toEqual(["done", "done"]);
    expect(marksRow()?.done_ms).toEqual(expect.any(Number));
    expect(await isInitialBackfillDone(db)).toBe(true);
  });

  it("a run interrupted after its first page resumes at its cursor after a sign-out, seeding at the lowest tip of EVERY page", async () => {
    mockPages.next = [page(1, "a", { "user/me/feed": 20, "conversation/a": 9 })];
    let checks = 0;
    // Interrupted after its first page (an account switch).
    const first = await runInitialBackfill(infra(), ME, () => checks++ < 2);
    await signOutSweep();
    mockPages.next = [page(null, "b", { "user/me/feed": 60, "conversation/b": 5 })];
    const answer = await runInitialBackfill(infra(), ME);
    // MUTATION: the resume point kept where the sign-out sweeps — the sign-in starts again at 0.
    expect(mockPages.asked).toEqual([0, 1]);
    expect([first, answer]).toEqual(["incomplete", "done"]);
    // MUTATION: the first page's report not kept with the resume point — the feed seeded at 60.
    expect(cursor("user/me/feed")).toBe(20);
    expect(cursor("conversation/a")).toBe(9);
    expect(cursor("conversation/b")).toBe(5);
    expect(marksRow()).toMatchObject({ resume_cursor: null, resume_tips: null });
  });

  it("an interrupted run and a page-bound stop leave done unwritten and answer incomplete", async () => {
    mockPages.next = [page(1, "a", { "user/me/feed": 20 })];
    let checks = 0;
    expect(await runInitialBackfill(infra(), ME, () => checks++ < 2)).toBe("incomplete");
    // MUTATION: done written before the last page — an interrupted run reads as finished.
    expect(marksRow()).toMatchObject({ done_ms: null, resume_cursor: 1 });
    expect(await isInitialBackfillDone(db)).toBe(false);

    // The page bound: 500 pages that each name a next one.
    mockPages.next = Array.from({ length: 500 }, (_, i) => ({
      cursor: i + 2,
      conversations: [],
      topic_tips: {},
      topic_tips_unread: [],
    }));
    expect(await runInitialBackfill(infra(), ME)).toBe("incomplete");
    expect(marksRow()).toMatchObject({ done_ms: null, resume_cursor: 501 });
    expect(cursor("user/me/feed")).toBeUndefined();
  });

  it("done commits with the seed: a refused done write seeds nothing and states nothing, and the next run finishes", async () => {
    // Make every write of done fail.
    db.raw.exec(`
      CREATE TRIGGER refuse_done_insert BEFORE INSERT ON snapshot_marks
        WHEN NEW.done_ms IS NOT NULL BEGIN SELECT RAISE(ABORT, 'done refused'); END;
      CREATE TRIGGER refuse_done_update BEFORE UPDATE OF done_ms ON snapshot_marks
        WHEN NEW.done_ms IS NOT NULL BEGIN SELECT RAISE(ABORT, 'done refused'); END;`);
    mockPages.next = [groupPage(true)];
    expect(await runInitialBackfill(infra(), ME)).toBe("incomplete");
    // MUTATION: the seed, the cover's fact or the members mark written outside the done write's
    //   transaction — cursors seeded, or "finished" told, with no done to say so.
    expect(cursor(`conversation/${G}`)).not.toBe(5);
    expect(restore()?.snapshot_ms ?? null).toBeNull();
    expect(marksRow()?.members_stated ?? 0).toBe(0);
    db.raw.exec(`DROP TRIGGER refuse_done_insert; DROP TRIGGER refuse_done_update;`);
    mockPages.next = [groupPage(true)];
    expect(await runInitialBackfill(infra(), ME)).toBe("done");
    expect(cursor(`conversation/${G}`)).toBe(5);
    expect(restore()?.snapshot_ms).toEqual(expect.any(Number));
  });

  it("the schema refuses a cursor without its reports, a resume point on a done row, a second row, cursor 0", () => {
    const put = (sql: string) => () => db.raw.exec(sql);
    // MUTATION: cursor and reports written as two statements — a cursor alone is refused.
    expect(put(`INSERT INTO snapshot_marks (id, resume_cursor) VALUES (1, 3)`)).toThrow(/CHECK/);
    expect(put(`INSERT INTO snapshot_marks (id, resume_tips) VALUES (1, '{}')`)).toThrow(/CHECK/);
    expect(
      put(
        `INSERT INTO snapshot_marks (id, done_ms, resume_cursor, resume_tips) VALUES (1, 1, 3, '{}')`,
      ),
    ).toThrow(/CHECK/);
    expect(
      put(`INSERT INTO snapshot_marks (id, resume_cursor, resume_tips) VALUES (1, 0, '{}')`),
    ).toThrow(/CHECK/);
    expect(put(`INSERT INTO snapshot_marks (id) VALUES (2)`)).toThrow(/CHECK/);
    expect(
      put(`INSERT INTO snapshot_marks (id, resume_cursor, resume_tips) VALUES (1, 3, '{}')`),
    ).not.toThrow();
  });

  it("a new database ignores the old marks left in the settings store for the same account", async () => {
    await AsyncStorage.setItem(`@anchat:initial_backfill_done:${ME}`, "1");
    await AsyncStorage.setItem(`@anchat:backfill_cursor:${ME}`, "3");
    await AsyncStorage.setItem(
      `@anchat:backfill_tips:${ME}`,
      JSON.stringify({ lowest: { "user/me/feed": 99 }, unread: [] }),
    );
    await AsyncStorage.setItem(`@anchat:members_stated_v1:${ME}`, "1");
    mockPages.next = [page(null, "a", { "user/me/feed": 12 })];
    const answer = await runInitialBackfill(infra(), ME);
    // MUTATION: any read of the old marks — the new database is read as done, or resumed at 3.
    expect(mockPages.asked).toEqual([0]);
    expect(answer).toBe("done");
    expect(cursor("user/me/feed")).toBe(12);
  });
});

describe("the update carries done from the database itself", () => {
  /** A database built to the migration before the marks, then the marks' migration applied. */
  function updated(arrange: (raw: DatabaseSync) => void): TestDb {
    const t = makeTestDb();
    t.raw.exec(`DROP TABLE snapshot_marks`);
    const marks = LOCAL_MIGRATIONS.find(m => m.sql.includes("CREATE TABLE snapshot_marks"));
    if (!marks) throw new Error("the marks' migration is not in the chain");
    arrange(t.raw);
    t.raw.exec(marks.sql);
    return t;
  }

  it("a finished snapshot is carried as done, and the runner asks nothing", async () => {
    db.close();
    db = updated(raw =>
      raw.prepare(`INSERT INTO account_restore (user_id, snapshot_ms) VALUES (?, 1234)`).run(ME),
    );
    // MUTATION: no carry — every installed phone downloads its accounts again at the update.
    expect(marksRow()).toMatchObject({ done_ms: 1234, resume_cursor: null, members_stated: 0 });
    expect(await runInitialBackfill(infra(), ME)).toBe("done");
    expect(mockPages.asked).toEqual([]);
  });

  it("a failed snapshot, or none, carries nothing, and the runner snapshots", async () => {
    for (const arrange of [
      (raw: DatabaseSync) =>
        raw
          .prepare(`INSERT INTO account_restore (user_id, snapshot_error) VALUES (?, 'X')`)
          .run(ME),
      () => undefined,
    ]) {
      db.close();
      db = updated(arrange);
      mockPages.asked = [];
      // MUTATION: an unconditional carry — a database whose snapshot never finished reads as done.
      expect(marksRow()).toBeUndefined();
      mockPages.next = [page(null, "a", { "user/me/feed": 3 })];
      expect(await runInitialBackfill(infra(), ME)).toBe("done");
      expect(mockPages.asked).toEqual([0]);
    }
  });

  it("a new database holds no marks", () => {
    const fresh = new DatabaseSync(":memory:");
    fresh.exec(SCHEMA_MIGRATIONS_DDL);
    for (const m of LOCAL_MIGRATIONS) fresh.exec(m.sql);
    expect(fresh.prepare(`SELECT COUNT(*) AS n FROM snapshot_marks`).get()).toEqual({ n: 0 });
    fresh.close();
  });
});

describe("the members converged once", () => {
  const reconciler = () => {
    const read: string[] = [];
    return { read, reconcile: async (cid: string) => void read.push(cid) };
  };

  it("the one-time pass's mark survives a sign-out: the sign-in asks no page and reads no group", async () => {
    mockPages.next = [groupPage(false)];
    await runInitialBackfill(infra(), ME);
    const first = reconciler();
    expect(await runMembersSnapshotOnce(infra(), ME, first.reconcile)).toBe(true);
    expect(first.read).toEqual([G]);
    await signOutSweep();
    const asked = mockPages.asked.length;
    const answer = await runInitialBackfill(infra(), ME);
    // MUTATION: the members mark kept where the sign-out sweeps — every group read again at
    //   each sign-in.
    expect(mockPages.asked.length).toBe(asked);
    expect(answer).toBe("done");
    const again = reconciler();
    expect(await runMembersSnapshotOnce(infra(), ME, again.reconcile)).toBe(false);
    expect(again.read).toEqual([]);
  });

  it("a whole run that stated the lists writes the mark with done, in the seed's commit", async () => {
    mockPages.next = [groupPage(true)];
    expect(await runInitialBackfill(infra(), ME)).toBe("done");
    // MUTATION: not written by the run — the one-time pass reads every group after it.
    expect(marksRow()).toMatchObject({ members_stated: 1, done_ms: expect.any(Number) });
    const r = reconciler();
    expect(await runMembersSnapshotOnce(infra(), ME, r.reconcile)).toBe(false);
    expect(r.read).toEqual([]);
  });
});

describe("a gap run leaves the initial run's marks alone", () => {
  it("an interrupted initial run, then a whole gap run: still not done, and the initial run resumes at its cursor", async () => {
    mockPages.next = [page(1, "a", { "user/me/feed": 20 })];
    let checks = 0;
    await runInitialBackfill(infra(), ME, () => checks++ < 2);
    const before = marksRow();
    mockPages.next = [page(null, "a", { "user/me/feed": 30 })];
    await runBackfill(infra(), ME);
    // MUTATION: a gap run writing done, or clearing the resume point.
    expect(marksRow()).toEqual(before);
    expect(before).toMatchObject({ done_ms: null, resume_cursor: 1 });
    mockPages.asked = [];
    mockPages.next = [page(null, "b", { "user/me/feed": 40 })];
    expect(await runInitialBackfill(infra(), ME)).toBe("done");
    expect(mockPages.asked).toEqual([1]);
  });

  it("a gap run on a done database leaves it done", async () => {
    mockPages.next = [page(null, "a", { "user/me/feed": 20 })];
    await runInitialBackfill(infra(), ME);
    const before = marksRow();
    mockPages.next = [page(null, "a", { "user/me/feed": 30 })];
    await runBackfill(infra(), ME);
    expect(marksRow()).toEqual(before);
  });

  it("a gap run of two pages writes no resume point", async () => {
    mockPages.next = [
      page(1, "a", { "user/me/feed": 20 }),
      page(null, "b", { "user/me/feed": 30 }),
    ];
    await runBackfill(infra(), ME);
    expect(mockPages.asked).toEqual([0, 1]);
    // MUTATION: a gap run noting resume points — the initial run later resumes at a gap run's
    //   cursor and skips the pages before it.
    expect(marksRow()).toBeUndefined();
  });
});

describe("marks that cannot be read", () => {
  it("are never read as not done: the run fails and asks no page", async () => {
    mockPages.next = [page(null, "a", { "user/me/feed": 20 })];
    await runInitialBackfill(infra(), ME);
    mockPages.asked = [];
    const unreadable: TestDb = {
      ...db,
      get: async <T>(sql: string, args?: readonly unknown[]) => {
        if (sql.includes("snapshot_marks")) throw new Error("database is locked");
        return db.get<T>(sql, args);
      },
    };
    // MUTATION: a failed read taken for "not done" — the whole account downloaded again over a
    //   database that holds it.
    await expect(runInitialBackfill(infra(unreadable), ME)).rejects.toThrow("database is locked");
    expect(mockPages.asked).toEqual([]);
  });
});

describe("a read connection that lags the write connection", () => {
  /** The read connection holds an older view of the marks than what this process committed. */
  const lagging = (seen: MarksRecord | null): TestDb => ({
    ...db,
    get: async <T>(sql: string, args?: readonly unknown[]) =>
      sql.includes("snapshot_marks") ? (seen as T | null) : db.get<T>(sql, args),
  });

  it("a 'not done' or 'not stated' there is confirmed on the write connection before anything runs", async () => {
    mockPages.next = [groupPage(true)];
    await runInitialBackfill(infra(), ME);
    mockPages.asked = [];
    // MUTATION: the read connection's "not done" trusted — the whole account downloaded again
    //   right after the run that finished it.
    expect(await runInitialBackfill(infra(lagging(null)), ME)).toBe("done");
    expect(mockPages.asked).toEqual([]);
    // It saw done, not yet the members stated in the same commit.
    const older = { done_ms: 1, resume_cursor: null, resume_tips: null, members_stated: 0 };
    const r: string[] = [];
    // MUTATION: the read connection's "not stated" trusted — every group read again right
    //   after the run that stated them.
    expect(await runMembersSnapshotOnce(infra(lagging(older)), ME, async c => void r.push(c))).toBe(
      false,
    );
    expect(r).toEqual([]);
  });
});

describe("the writers", () => {
  it("a resume point on a done row changes nothing", async () => {
    await db.runInTransaction(tx => noteSnapshotDone(tx as never, 77));
    // MUTATION: the done guard dropped — a late page reopens a finished snapshot.
    await db.runInTransaction(tx => noteSnapshotResume(tx as never, 4, "{}"));
    expect(marksRow()).toMatchObject({ done_ms: 77, resume_cursor: null, resume_tips: null });
    await db.runInTransaction(tx => noteSnapshotDone(tx as never, 99));
    expect(marksRow()?.done_ms).toBe(77);
    expect(await readSnapshotMarks(db)).toEqual({ done: true, resume: null, membersStated: false });
  });
});

describe("the old marks in the settings store", () => {
  it("the launch sweep removes them for every account, and nothing else", async () => {
    const old = ["u1", "u2"].flatMap(u => RETIRED_SNAPSHOT_MARK_PREFIXES.map(p => `${p}${u}`));
    const kept = ["@anchat:pending-txs:v2:u1", `${DEVICE_KEY_RECORD_PREFIX}u1`, "@anchat:other:u1"];
    for (const k of [...old, ...kept]) await AsyncStorage.setItem(k, "1");
    await sweepRetiredSnapshotMarks();
    // MUTATION: a prefix too wide — a kept record of the account goes with them.
    expect((await AsyncStorage.getAllKeys()).slice().sort()).toEqual(kept.slice().sort());
  });

  it("the launch removes them even when the account sweeps throw (a registry that cannot be read)", async () => {
    const old = RETIRED_SNAPSHOT_MARK_PREFIXES.map(p => `${p}u1`);
    for (const k of old) await AsyncStorage.setItem(k, "1");
    // MUTATION: the old marks swept last in the account sweeps' `try` — a launch whose registry
    //   cannot be read keeps them.
    await runLaunchSweeps(async () => {
      throw new Error("registry unreadable");
    });
    expect(await AsyncStorage.getAllKeys()).toEqual([]);
  });

  it("the account sweeps still run when the old marks cannot be swept", async () => {
    const getAllKeys = jest
      .spyOn(AsyncStorage, "getAllKeys")
      .mockRejectedValueOnce(new Error("storage unreadable"));
    let ran = false;
    await runLaunchSweeps(async () => {
      ran = true;
    });
    getAllKeys.mockRestore();
    // MUTATION: both in one `try` — a failed settings read skips every account sweep.
    expect(ran).toBe(true);
  });

  it("only the sweep names them; the runner keeps nothing in the settings store; the sign-out keeps none of them", () => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`;
        if (e.isDirectory()) walk(rel);
        else if (/\.(ts|tsx)$/.test(e.name)) {
          const text = readFileSync(join(ROOT, rel), "utf8");
          if (RETIRED_SNAPSHOT_MARK_PREFIXES.some(p => text.includes(p))) hits.push(rel);
        }
      }
    };
    walk("src");
    // MUTATION: a mark put back in the settings store.
    expect(hits).toEqual(["src/infrastructure/sync/retiredSnapshotMarks.ts"]);
    const runner = readFileSync(join(ROOT, "src/infrastructure/sync/backfillSnapshot.ts"), "utf8");
    expect(runner).not.toMatch(/async-storage/);
    const auth = readFileSync(join(ROOT, "src/providers/AuthProvider.tsx"), "utf8");
    const chain = auth.slice(auth.indexOf("startLaunchSweepsAtOpen(() => {"));
    // MUTATION: the launch no longer runs them.
    expect(chain).toMatch(/^[\s\S]{0,600}void runLaunchSweeps\(accountSweepsOnce\);/);
    const teardown = readFileSync(
      join(ROOT, "src/features/settings/services/accountTeardown.ts"),
      "utf8",
    );
    expect(teardown).toMatch(/allKeys\.filter\(key => !keptBySignOut\(key\)\)/);
    // MUTATION: the keep-list used as the fix — the marks kept apart from their database.
    for (const p of RETIRED_SNAPSHOT_MARK_PREFIXES) expect(keptBySignOut(`${p}${ME}`)).toBe(false);
  });
});
