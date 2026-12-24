/**
 * The notices' and the requests' stored facts are each read in ONE statement on the write
 * connection.
 *
 * `useNotices` is judged from five facts (the seen, closed and deleted keys, AnChat's notices to
 * the account, and whether the account's records were listed here) and `useMessageRequests` from
 * three (the seen and closed keys, and the listing). Each fact read on its own, awaited one after
 * another, was a turn of its own on the write connection, each queued behind whatever was writing
 * then: at a launch's catch-up the list waited for five, then three, turns. Now each load is one
 * statement, and the two mounts of `useNotices` that read on the same emit share one.
 *
 * REAL LocalDb over real SQLite (node:sqlite), the adapter counting every read it is asked for.
 *
 * Held here:
 *   - the combined read answers exactly what the separate reads answered, for an empty account,
 *     some facts, and every fact, another account's rows left out;
 *   - one load of `useNotices` asks the connection for one statement;
 *   - two mounts of `useNotices` loading while a write holds the connection share one statement,
 *     and both draw the same answer;
 *   - a write committed before the emit is seen by the load the emit starts.
 *
 * MUTATIONS (each makes the named case fail):
 *   - the hook back to five reads awaited in sequence      → "one statement for one load"
 *   - each mount's statement made different (its own args)  → "share one statement"
 *   - a part's rows dropped or mixed into another part      → "answers what the separate reads did"
 *   - `useMessageRequests` back to three reads: requests-entry.test.ts, "in one statement"
 */
import { DatabaseSync } from "node:sqlite";
import * as React from "react";
import { LocalDb } from "@/infrastructure/db/LocalDb";
import { ChangeEmitter } from "@/infrastructure/db/changeEmitter";
import { NoticesSeenRepository } from "@/data/repositories/NoticesSeenRepository";
import { RequestsSeenRepository } from "@/data/repositories/RequestsSeenRepository";
import { setLocalFirstInfra } from "@/infrastructure/infraSingleton";
import { useNotices } from "@/presentation/hooks/useNotices";
import { nodeSqliteAdapter } from "../helpers/localDb";

jest.mock("@/infrastructure/CompositionRoot", () =>
  jest.requireActual("@/infrastructure/infraSingleton"),
);
jest.mock("@/infrastructure/logger", () => ({
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
// The subscription is the hook's one input that is not stored here: none, and known.
jest.mock("@/features/subscription/hooks/useSubscription", () => ({
  useSubscription: () => ({
    subscription: null,
    state: "NONE",
    daysUntilExpiry: null,
    tier: "FREE",
    tierKnown: true,
  }),
}));

const ME = "user-me";
const OTHER = "user-other";
const NOW = 1_800_000_000_000;

/** Every read the connection was asked for, in order. */
interface Counted {
  db: LocalDb;
  raw: DatabaseSync;
  asked: string[];
}

async function openDb(): Promise<Counted> {
  const raw = new DatabaseSync(":memory:");
  const base = nodeSqliteAdapter(raw, []);
  const asked: string[] = [];
  const counted =
    <R>(read: (sql: string, ...args: unknown[]) => Promise<R>) =>
    async (sql: string, ...args: unknown[]): Promise<R> => {
      asked.push(sql);
      const rows = await read(sql, ...args);
      // A native answer arrives on a later turn of the loop.
      await new Promise<void>(r => setImmediate(r));
      return rows;
    };
  const adapter = {
    ...base,
    getFirstAsync: counted(base.getFirstAsync),
    getAllAsync: counted(base.getAllAsync),
  };
  const db = new LocalDb(new ChangeEmitter(), { openFn: async () => adapter });
  await db.initialize();
  asked.length = 0;
  return { db, raw, asked };
}

function gate() {
  let open!: () => void;
  const passed = new Promise<void>(r => {
    open = r;
  });
  return { passed, open };
}

/** A transaction that holds the write connection until `commit`. */
async function holdOpen(db: LocalDb) {
  const reached = gate();
  const release = gate();
  const done = db.runInTransaction(async () => {
    reached.open();
    await release.passed;
  });
  await reached.passed;
  return {
    commit: async () => {
      release.open();
      await done;
    },
  };
}

const settle = async (rounds = 12) => {
  for (let i = 0; i < rounds; i++) await new Promise<void>(r => setImmediate(r));
};

// ---------------------------------------------------------------------------
// Fixtures: an account with nothing, with some facts, with every fact
// ---------------------------------------------------------------------------

type State = "empty" | "some" | "all";

function arrange(raw: DatabaseSync, state: State): void {
  // Another account's rows are on the same phone in every state: never part of the answer.
  for (const table of ["notices_seen", "notices_dismissed", "notices_deleted"]) {
    const at = table.replace("notices_", "") + "_at";
    raw
      .prepare(`INSERT INTO ${table} (user_id, notice_key, ${at}) VALUES (?, ?, 't')`)
      .run(OTHER, "system:other");
  }
  for (const table of ["requests_seen", "requests_dismissed"]) {
    const at = table.replace("requests_", "") + "_at";
    raw
      .prepare(`INSERT INTO ${table} (user_id, request_key, ${at}) VALUES (?, ?, 't')`)
      .run(OTHER, "dm:other");
  }
  const notice = (user: string, id: string, publishedAt: number, withdrawnAt: number | null) =>
    raw
      .prepare(
        `INSERT INTO system_notices
           (user_id, notice_id, title, body, action, published_at, expires_at, withdrawn_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        user,
        id,
        `title ${id}`,
        `body ${id}`,
        id === "n-b" ? "plans:VIP" : null,
        publishedAt,
        NOW + 86_400_000,
        withdrawnAt,
      );
  notice(OTHER, "n-other", NOW, null);
  if (state === "empty") return;

  const keys = (table: string, col: string, at: string, list: string[]) => {
    for (const k of list) {
      raw.prepare(`INSERT INTO ${table} (user_id, ${col}, ${at}) VALUES (?, ?, 't')`).run(ME, k);
    }
  };
  keys("notices_seen", "notice_key", "seen_at", ["system:n-b", "system:n-a"]);
  keys("requests_seen", "request_key", "seen_at", ["dm:c2", "dm:c1"]);
  notice(ME, "n-a", NOW - 2000, null);
  if (state === "some") return;

  keys("notices_dismissed", "notice_key", "dismissed_at", ["system:n-c", "system:n-a"]);
  keys("notices_deleted", "notice_key", "deleted_at", ["system:n-d"]);
  keys("requests_dismissed", "request_key", "dismissed_at", ["invite:g1:1", "dm:c3"]);
  // Two at the same moment: their order is the id's.
  notice(ME, "n-b", NOW - 1000, NOW - 500);
  notice(ME, "n-c", NOW - 1000, null);
  raw.prepare(`INSERT INTO account_records_listed (id, listed_ms) VALUES (1, ?)`).run(NOW);
}

/** The facts as the separate reads answered them, one statement each. */
async function separately(db: LocalDb, userId: string) {
  const keys = async (sql: string) =>
    (await db.getAllFresh<{ k: string }>(sql, [userId])).map(r => r.k);
  const listed =
    (
      await db.getAllFresh<{ listed: number }>(
        `SELECT EXISTS (SELECT 1 FROM account_records_listed) AS listed`,
      )
    )[0]?.listed === 1;
  return {
    notices: {
      seen: await keys(`SELECT notice_key AS k FROM notices_seen WHERE user_id = ?`),
      dismissed: await keys(`SELECT notice_key AS k FROM notices_dismissed WHERE user_id = ?`),
      deleted: await keys(`SELECT notice_key AS k FROM notices_deleted WHERE user_id = ?`),
      system: await db.getAllFresh(
        `SELECT user_id, notice_id, title, body, action, published_at, expires_at, withdrawn_at
           FROM system_notices WHERE user_id = ?
          ORDER BY published_at DESC, notice_id`,
        [userId],
      ),
      listed,
    },
    requests: {
      seen: await keys(`SELECT request_key AS k FROM requests_seen WHERE user_id = ?`),
      dismissed: await keys(`SELECT request_key AS k FROM requests_dismissed WHERE user_id = ?`),
      listed,
    },
  };
}

let f: Counted;
beforeEach(async () => {
  f = await openDb();
});
afterEach(async () => {
  await f.db.close();
});

describe("the combined read answers what the separate reads did", () => {
  it.each<State>(["empty", "some", "all"])("for an account with %s facts", async state => {
    arrange(f.raw, state);
    const expected = await separately(f.db, ME);
    f.asked.length = 0;

    const notices = await new NoticesSeenRepository(f.db as never).readFresh(ME);
    const requests = await new RequestsSeenRepository(f.db as never).readFresh(ME);

    expect(notices).toEqual(expected.notices);
    expect(requests).toEqual(expected.requests);
    // One statement each.
    expect(f.asked).toHaveLength(2);
  });

  it("the full state is what was laid, in the separate reads' order", async () => {
    arrange(f.raw, "all");
    const notices = await new NoticesSeenRepository(f.db as never).readFresh(ME);
    expect(notices.seen).toEqual(["system:n-a", "system:n-b"]);
    expect(notices.dismissed).toEqual(["system:n-a", "system:n-c"]);
    expect(notices.deleted).toEqual(["system:n-d"]);
    expect(notices.system.map(r => r.notice_id)).toEqual(["n-b", "n-c", "n-a"]);
    expect(notices.system[0]).toEqual({
      user_id: ME,
      notice_id: "n-b",
      title: "title n-b",
      body: "body n-b",
      action: "plans:VIP",
      published_at: NOW - 1000,
      expires_at: NOW + 86_400_000,
      withdrawn_at: NOW - 500,
    });
    expect(notices.listed).toBe(true);
    const requests = await new RequestsSeenRepository(f.db as never).readFresh(ME);
    expect(requests).toEqual({
      seen: ["dm:c1", "dm:c2"],
      dismissed: ["dm:c3", "invite:g1:1"],
      listed: true,
    });
  });
});

// ---------------------------------------------------------------------------
// The hook: statements per load
// ---------------------------------------------------------------------------

const { createRoot } = jest.requireActual("react-dom/client") as {
  createRoot(container: unknown): { render(el: React.ReactElement): void; unmount(): void };
};
const act = (React as unknown as { act(fn: () => Promise<void>): Promise<void> }).act;

function fakeContainer(): unknown {
  const doc: Record<string, unknown> = {
    nodeType: 9,
    activeElement: null,
    body: null,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.ownerDocument = doc;
  return {
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    childNodes: [],
    ownerDocument: doc,
    addEventListener() {},
    removeEventListener() {},
  };
}

type Result = ReturnType<typeof useNotices>;

describe("useNotices", () => {
  let results: Result[];
  let root: { render(el: React.ReactElement): void; unmount(): void };
  let emitter: ChangeEmitter;

  /** The two places the hook is mounted at once: the tab layout and the Chats screen. */
  function TwoMounts(): React.ReactElement {
    return React.createElement(
      React.Fragment,
      null,
      React.createElement(Probe, { slot: 0 }),
      React.createElement(Probe, { slot: 1 }),
    );
  }
  function Probe({ slot }: { slot: number }): null {
    results[slot] = useNotices(ME);
    return null;
  }
  const mount = (el: React.ReactElement) => act(async () => root.render(el));
  const drain = () => act(() => settle());

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
    results = [];
    emitter = new ChangeEmitter();
    setLocalFirstInfra({
      noticesSeenRepo: new NoticesSeenRepository(f.db as never),
      db: f.db,
      emitter,
    } as never);
    root = createRoot(fakeContainer());
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    setLocalFirstInfra(null);
  });

  it("one statement for one load", async () => {
    arrange(f.raw, "all");
    await mount(React.createElement(Probe, { slot: 0 }));
    await drain();
    expect(results[0].resolved).toBe(true);
    // MUTATION (five reads awaited in sequence): 5.
    expect(f.asked).toHaveLength(1);

    f.asked.length = 0;
    emitter.emitImmediate("notices_changed");
    await drain();
    expect(f.asked).toHaveLength(1);
  });

  it("two mounts loading while a write holds the connection share one statement", async () => {
    arrange(f.raw, "all");
    const held = await holdOpen(f.db);
    await mount(React.createElement(TwoMounts));
    await act(() => held.commit());
    await drain();
    // MUTATION (a statement of each mount's own): 2.
    expect(f.asked).toHaveLength(1);
    expect(results[0].resolved).toBe(true);
    expect(results[1].resolved).toBe(true);
    expect([...results[0].seenKeys]).toEqual(["system:n-a", "system:n-b"]);
    expect([...results[1].seenKeys]).toEqual(["system:n-a", "system:n-b"]);
    expect(results[0].notices.map(n => n.key)).toEqual(results[1].notices.map(n => n.key));
    // Each mount holds its own sets: one changing its answer never changes the other's.
    expect(results[0].seenKeys).not.toBe(results[1].seenKeys);

    // The same on an emit both mounts hear, while a write is queued ahead.
    f.asked.length = 0;
    const again = await holdOpen(f.db);
    emitter.emitImmediate("notices_changed");
    await settle();
    await act(() => again.commit());
    await drain();
    expect(f.asked).toHaveLength(1);
  });

  it("the load an emit starts sees what committed before it", async () => {
    arrange(f.raw, "some");
    await mount(React.createElement(Probe, { slot: 0 }));
    await drain();
    // Not listed yet: nothing judged.
    expect(results[0].resolved).toBe(false);
    await f.db.runInTransaction(async tx => {
      await tx.execute(`INSERT INTO account_records_listed (id, listed_ms) VALUES (1, ?)`, [NOW]);
      await tx.execute(
        `INSERT INTO notices_deleted (user_id, notice_key, deleted_at) VALUES (?, ?, 't')`,
        [ME, "system:n-a"],
      );
    });
    emitter.emitImmediate("account_records_listed");
    await drain();
    expect(results[0].resolved).toBe(true);
    expect(results[0].notices.map(n => n.key)).not.toContain("system:n-a");
  });
});
