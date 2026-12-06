/**
 * Folder reloads show committed state and never move the screen backwards.
 *
 * On device, a reload started by a change event resolved AFTER the reload that
 * followed the same write, carrying the rows from before it — a deleted folder
 * stayed on screen until the server echoed the delete back. Two rules close
 * that: a result applies only if its read started after the one already shown,
 * and a read sees committed rows only.
 *
 * RULE FOR THIS FILE: every assertion traces to an invariant stated in the
 * change or in the source it builds on.
 */
import { createLatestGate, runLatest } from "@/shared/latestOnly";
import { readConversationFolders } from "@/core/use-cases/conversations/readConversationFolders";
import { saveConversationFolder } from "@/core/use-cases/conversations";
import { ConversationFolderRepository } from "@/data/repositories/ConversationFolderRepository";
import type { FolderBody } from "@/data/crypto/v2/accountRecord";
import { makeRecords } from "../helpers/accountRecords";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

describe("runLatest — the screen never moves backwards", () => {
  /** A read whose result the test releases when it chooses. */
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (err: Error) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it("drops an earlier read that resolves after a later one has applied", async () => {
    // The device order: the event's read started first and finished last.
    const gate = createLatestGate();
    const shown: string[] = [];
    const earlier = deferred<string>();
    const later = deferred<string>();

    const first = runLatest(
      gate,
      () => earlier.promise,
      v => shown.push(v),
    );
    const second = runLatest(
      gate,
      () => later.promise,
      v => shown.push(v),
    );
    later.resolve("after delete");
    await second;
    earlier.resolve("before delete");
    await first;

    expect(shown).toEqual(["after delete"]);
  });

  it("keeps an earlier read's result when the later read fails", async () => {
    const gate = createLatestGate();
    const shown: string[] = [];
    const earlier = deferred<string>();
    const later = deferred<string>();

    const first = runLatest(
      gate,
      () => earlier.promise,
      v => shown.push(v),
    );
    const second = runLatest(
      gate,
      () => later.promise,
      v => shown.push(v),
    );
    earlier.resolve("after delete");
    await first;
    later.reject(new Error("read failed"));
    await expect(second).rejects.toThrow("read failed");

    expect(shown).toEqual(["after delete"]);
  });

  it("applies each read that resolves in the order it started", async () => {
    const gate = createLatestGate();
    const shown: string[] = [];
    const earlier = deferred<string>();
    const later = deferred<string>();

    const first = runLatest(
      gate,
      () => earlier.promise,
      v => shown.push(v),
    );
    const second = runLatest(
      gate,
      () => later.promise,
      v => shown.push(v),
    );
    earlier.resolve("one");
    await first;
    later.resolve("two");
    await second;

    expect(shown).toEqual(["one", "two"]);
  });

  it("does not apply a read in flight when the gate is invalidated", async () => {
    const gate = createLatestGate();
    const shown: string[] = [];
    const read = deferred<string>();

    const run = runLatest(
      gate,
      () => read.promise,
      v => shown.push(v),
    );
    gate.invalidate();
    read.resolve("previous account");

    expect(await run).toBe(false);
    expect(shown).toEqual([]);
  });

  it("applies a read started after the gate was invalidated", async () => {
    // The next user's first load, after leaving made everything in flight stale.
    const gate = createLatestGate();
    const shown: string[] = [];
    const before = deferred<string>();
    const after = deferred<string>();

    const stale = runLatest(
      gate,
      () => before.promise,
      v => shown.push(v),
    );
    gate.invalidate();
    const fresh = runLatest(
      gate,
      () => after.promise,
      v => shown.push(v),
    );
    before.resolve("previous account");
    after.resolve("current account");
    await Promise.all([stale, fresh]);

    expect(shown).toEqual(["current account"]);
  });

  it("does not apply a result that is no longer wanted", async () => {
    const gate = createLatestGate();
    const shown: string[] = [];

    const applied = await runLatest(
      gate,
      async () => "previous account",
      v => shown.push(v),
      () => false,
    );

    expect(applied).toBe(false);
    expect(shown).toEqual([]);
  });

  it("a declined result does not block an earlier read that resolves after it", async () => {
    // A late read for the previous user starts after the new user's read.
    const gate = createLatestGate();
    const shown: string[] = [];
    const current = deferred<string>();

    const forCurrent = runLatest(
      gate,
      () => current.promise,
      v => shown.push(v),
    );
    await runLatest(
      gate,
      async () => "previous account",
      v => shown.push(v),
      () => false,
    );
    current.resolve("current account");
    await forCurrent;

    expect(shown).toEqual(["current account"]);
  });

  it("passes a failed read's error to the caller", async () => {
    const gate = createLatestGate();

    await expect(
      runLatest(
        gate,
        () => Promise.reject(new Error("read failed")),
        () => undefined,
      ),
    ).rejects.toThrow("read failed");
  });
});

describe("readConversationFolders", () => {
  const USER = "user-1";
  let f: LocalDbFixture;

  beforeEach(async () => {
    f = await makeLocalDb();
  });
  afterEach(async () => {
    await f.close();
  });

  const repo = () => new ConversationFolderRepository();
  const read = () => readConversationFolders(USER, { db: f.db, folderRepo: repo() });

  /**
   * A transaction that writes a folder and an item, then waits to be let go.
   * `written` resolves once both rows are in but not yet committed.
   */
  function openWrite(outcome: "commit" | "rollback") {
    let letGo!: () => void;
    let markWritten!: () => void;
    const held = new Promise<void>(r => (letGo = r));
    const written = new Promise<void>(r => (markWritten = r));
    const done = f.db
      .runInTransaction(async tx => {
        await tx.execute(
          `INSERT INTO conversation_folders (folder_id, user_id, name, sort_order, updated_at) VALUES ('a', ?, 'Work', 0, 't')`,
          [USER],
        );
        await tx.execute(
          `INSERT INTO conversation_folder_items (conversation_id, user_id, folder_id, folder_pinned, updated_at) VALUES ('c1', ?, 'a', 0, 't')`,
          [USER],
        );
        markWritten();
        await held;
        if (outcome === "rollback") throw new Error("write failed");
      })
      .catch(() => undefined);
    return { letGo, written, done };
  }

  it("waits for a write in progress and returns what it committed", async () => {
    const write = openWrite("commit");
    const snapshot = read();
    write.letGo();
    await write.done;

    const { folders, items } = await snapshot;
    expect(folders.map(x => x.folder_id)).toEqual(["a"]);
    expect(items.map(x => x.conversation_id)).toEqual(["c1"]);
  });

  it("never returns rows from a write that rolls back", async () => {
    const write = openWrite("rollback");
    // Asked while the rows are written but uncommitted: the moment a read that
    // skips the transaction lock would return them.
    await write.written;
    const snapshot = read();
    write.letGo();
    await write.done;

    expect(await snapshot).toEqual({ folders: [], items: [] });
  });

  it("lists folders in strip order", async () => {
    for (const [id, name, order] of [
      ["b", "Family", 1],
      ["a", "Work", 0],
    ] as const) {
      f.raw
        .prepare(
          `INSERT INTO conversation_folders (folder_id, user_id, name, sort_order, updated_at) VALUES (?, ?, ?, ?, 't')`,
        )
        .run(id, USER, name, order);
    }

    expect((await read()).folders.map(x => x.folder_id)).toEqual(["a", "b"]);
  });
});

describe("saveConversationFolder without a position", () => {
  const USER = "user-1";
  let f: LocalDbFixture;

  beforeEach(async () => {
    f = await makeLocalDb();
  });
  afterEach(async () => {
    await f.close();
  });

  it("gives two folders created back to back different places at the end", async () => {
    const h = makeRecords(f, { userId: USER });
    const deps = {
      db: f.db,
      folderRepo: new ConversationFolderRepository(),
      records: h.sync,
    };

    await Promise.all([
      saveConversationFolder({ folderId: "a", userId: USER, name: "Work" }, deps),
      saveConversationFolder({ folderId: "b", userId: USER, name: "Family" }, deps),
    ]);

    const rows = f.raw
      .prepare(`SELECT folder_id, sort_order FROM conversation_folders ORDER BY sort_order`)
      .all() as { folder_id: string; sort_order: number }[];
    expect(rows.map(r => r.sort_order)).toEqual([0, 1]);
    // The records the two creates put carry the same two places.
    const held = (await h.sync.list("folder")).map(r => [r.key, (r.body as FolderBody).order]);
    expect(held.sort()).toEqual([
      ["a", 0],
      ["b", 1],
    ]);
  });
});
