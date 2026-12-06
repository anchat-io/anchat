/**
 * Folder reordering.
 *
 * A folder's position is its `order`, in the folder's account record, which the
 * strip lists by through its projection's `sort_order`. Reordering is therefore no
 * new state — it is putting the record of each folder that actually moved,
 * atomically, with one change event, and of none that did not.
 *
 * RULE FOR THIS FILE: every assertion traces to an invariant stated in the
 * change or in the source it builds on.
 */
import {
  folderOrderChanges,
  reorderConversationFolders,
} from "@/core/use-cases/conversations/reorderConversationFolders";
import { moveItem } from "@/features/chats/components/FolderStrip/reorder";
import { ConversationFolderRepository } from "@/data/repositories/ConversationFolderRepository";
import type { FolderBody } from "@/data/crypto/v2/accountRecord";
import type { AccountRecords } from "@/infrastructure/records/AccountRecordSync";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeRecords, type RecordsHarness } from "../helpers/accountRecords";

describe("moveItem — where a dragged row lands", () => {
  it("moves a row down, shifting the rows it passes up by one", () => {
    expect(moveItem(["a", "b", "c", "d"], 0, 2)).toEqual(["b", "c", "a", "d"]);
  });

  it("moves a row up, shifting the rows it passes down by one", () => {
    expect(moveItem(["a", "b", "c", "d"], 3, 1)).toEqual(["a", "d", "b", "c"]);
  });

  it("clamps a drag past the bottom to the last slot", () => {
    expect(moveItem(["a", "b", "c"], 0, 99)).toEqual(["b", "c", "a"]);
  });

  it("clamps a drag past the top to the first slot", () => {
    expect(moveItem(["a", "b", "c"], 2, -5)).toEqual(["c", "a", "b"]);
  });

  it("returns the same order when the row is dropped where it started", () => {
    expect(moveItem(["a", "b", "c"], 1, 1)).toEqual(["a", "b", "c"]);
  });
});

describe("folderOrderChanges — what a reorder has to write", () => {
  const folders = (...orders: [string, number][]) =>
    orders.map(([folder_id, sort_order]) => ({ folder_id, sort_order }));
  const writes = (current: ReturnType<typeof folders>, ordered: string[]) =>
    folderOrderChanges(current, ordered).map(c => ({
      folderId: c.folder.folder_id,
      sortOrder: c.sortOrder,
    }));

  it("writes nothing when the order did not change", () => {
    expect(writes(folders(["a", 0], ["b", 1], ["c", 2]), ["a", "b", "c"])).toEqual([]);
  });

  it("does not renumber an unchanged order whose sort_order has gaps", () => {
    expect(writes(folders(["a", 0], ["b", 4], ["c", 9]), ["a", "b", "c"])).toEqual([]);
  });

  it("writes only the folders whose position changed", () => {
    // b and c swap; a stays first.
    expect(writes(folders(["a", 0], ["b", 1], ["c", 2]), ["a", "c", "b"])).toEqual([
      { folderId: "c", sortOrder: 1 },
      { folderId: "b", sortOrder: 2 },
    ]);
  });

  it("renumbers to 0…n-1 once anything moves", () => {
    expect(writes(folders(["a", 0], ["b", 4], ["c", 9]), ["c", "a", "b"])).toEqual([
      { folderId: "c", sortOrder: 0 },
      { folderId: "a", sortOrder: 1 },
      { folderId: "b", sortOrder: 2 },
    ]);
  });

  it("keeps a folder the sheet did not know about, after the ones it ordered", () => {
    // d was created on another device while the sheet was open.
    expect(writes(folders(["a", 0], ["b", 1], ["c", 2], ["d", 3]), ["c", "b", "a"])).toEqual([
      { folderId: "c", sortOrder: 0 },
      { folderId: "a", sortOrder: 2 },
    ]);
  });

  it("ignores an id that is no longer a folder", () => {
    // x was deleted on another device while the sheet was open.
    expect(writes(folders(["a", 0], ["b", 1]), ["b", "x", "a"])).toEqual([
      { folderId: "b", sortOrder: 0 },
      { folderId: "a", sortOrder: 1 },
    ]);
  });

  it("places a folder named twice only once, where it is first named", () => {
    expect(writes(folders(["a", 0], ["b", 1], ["c", 2]), ["b", "a", "b", "c"])).toEqual([
      { folderId: "b", sortOrder: 0 },
      { folderId: "a", sortOrder: 1 },
    ]);
  });
});

describe("reorderConversationFolders", () => {
  const USER = "user-1";
  const NOW = "2026-09-15T12:00:00.000Z";
  let f: LocalDbFixture;
  let h: RecordsHarness;

  beforeEach(async () => {
    f = await makeLocalDb();
    h = makeRecords(f, { userId: USER, now: () => Date.parse(NOW) });
    for (const [id, name, order] of [
      ["a", "Work", 0],
      ["b", "Family", 1],
      ["c", "Crypto", 2],
    ] as const) {
      seedFolder(id, name, order);
    }
  });
  afterEach(async () => {
    await f.close();
  });

  function seedFolder(id: string, name: string, order: number, owner = USER) {
    f.raw
      .prepare(
        `INSERT INTO conversation_folders (folder_id, user_id, name, sort_order, updated_at) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, owner, name, order, "2026-09-01T00:00:00.000Z");
  }

  const deps = (records: AccountRecords = h.sync) => ({
    db: f.db,
    folderRepo: new ConversationFolderRepository(),
    records,
    now: () => new Date(NOW),
  });

  const orders = () =>
    f.raw
      .prepare(
        `SELECT folder_id, name, sort_order FROM conversation_folders WHERE user_id = ? ORDER BY sort_order`,
      )
      .all(USER) as { folder_id: string; name: string; sort_order: number }[];

  /** The folder records put, in the order they were put (one queued put each). */
  const put = async () => {
    const rows = f.raw.prepare(`SELECT op, payload, user_id FROM outbox ORDER BY rowid`).all() as {
      op: string;
      payload: string;
      user_id: string;
    }[];
    const out: { op: string; folder: string; body: FolderBody; user: string }[] = [];
    for (const r of rows) {
      const id = (JSON.parse(r.payload) as { record_id: string }).record_id;
      const held = await h.repo.find(id, "fresh");
      out.push({ op: r.op, folder: held!.key, body: held!.body as FolderBody, user: r.user_id });
    }
    return out;
  };

  it("stores the new order and puts one record per folder that moved", async () => {
    await reorderConversationFolders({ userId: USER, orderedFolderIds: ["c", "a", "b"] }, deps());

    expect(orders().map(o => o.folder_id)).toEqual(["c", "a", "b"]);
    // Names ride along untouched: a folder's record is one value, so a reorder
    // that carried the wrong name would rename the folder everywhere.
    expect(orders().map(o => o.name)).toEqual(["Crypto", "Work", "Family"]);

    const sent = await put();
    expect(sent.map(s => s.op)).toEqual([
      "account-record.put",
      "account-record.put",
      "account-record.put",
    ]);
    expect(sent.map(s => [s.folder, s.body.name, s.body.order])).toEqual([
      ["c", "Crypto", 0],
      ["a", "Work", 1],
      ["b", "Family", 2],
    ]);
    expect(sent.every(s => s.user === USER)).toBe(true);
  });

  it("puts nothing for folders that kept their place", async () => {
    await reorderConversationFolders({ userId: USER, orderedFolderIds: ["a", "c", "b"] }, deps());

    expect((await put()).map(s => s.folder)).toEqual(["c", "b"]);
  });

  it("writes nothing at all when the order is unchanged", async () => {
    await reorderConversationFolders({ userId: USER, orderedFolderIds: ["a", "b", "c"] }, deps());

    expect(await put()).toEqual([]);
    expect(orders().map(o => o.sort_order)).toEqual([0, 1, 2]);
  });

  it("keeps a folder created elsewhere at the end of the stored order", async () => {
    // The sheet was opened before d existed, so its order never names d.
    seedFolder("d", "Travel", 3);

    await reorderConversationFolders({ userId: USER, orderedFolderIds: ["c", "b", "a"] }, deps());

    expect(orders().map(o => o.folder_id)).toEqual(["c", "b", "a", "d"]);
    expect((await put()).map(s => s.folder)).toEqual(["c", "a"]);
  });

  it("leaves another account's folder alone even when its id is in the order", async () => {
    // Accounts share the device database; the order handed in is only ever
    // matched against the caller's own folders.
    seedFolder("z", "Theirs", 7, "user-2");

    await reorderConversationFolders(
      { userId: USER, orderedFolderIds: ["z", "c", "a", "b"] },
      deps(),
    );

    expect(orders().map(o => o.folder_id)).toEqual(["c", "a", "b"]);
    expect(
      f.raw
        .prepare(`SELECT user_id, name, sort_order FROM conversation_folders WHERE folder_id = 'z'`)
        .get(),
    ).toEqual({ user_id: "user-2", name: "Theirs", sort_order: 7 });
    expect((await put()).map(s => s.folder)).toEqual(["c", "a", "b"]);
  });

  it("stores nothing when a write fails part-way — the strip is never half reordered", async () => {
    let calls = 0;
    const failingSecond: AccountRecords = {
      put: (kind, key, body, tx) => {
        calls++;
        if (calls === 2) throw new Error("record write failed");
        return h.sync.put(kind, key, body, tx);
      },
      read: (kind, key, tx) => h.sync.read(kind, key, tx),
      list: (kind, tx) => h.sync.list(kind, tx),
    };

    await expect(
      reorderConversationFolders(
        { userId: USER, orderedFolderIds: ["c", "a", "b"] },
        deps(failingSecond),
      ),
    ).rejects.toThrow("record write failed");

    expect(orders().map(o => [o.folder_id, o.sort_order])).toEqual([
      ["a", 0],
      ["b", 1],
      ["c", 2],
    ]);
    expect(await put()).toEqual([]);
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM account_records_local`).get()).toEqual({
      n: 0,
    });
  });

  it("announces the change once, however many folders moved", async () => {
    let reloads = 0;
    const off = f.emitter.on(`conversation_folders_changed:${USER}`, () => {
      reloads++;
    });

    await reorderConversationFolders({ userId: USER, orderedFolderIds: ["c", "a", "b"] }, deps());
    // Events fire after the commit, on the next turn.
    await new Promise(resolve => setImmediate(resolve));
    off();

    // MUTATION (announce per record instead of once per transaction): 3.
    // One event per folder reloaded the strip once per folder, each on a read
    // connection that can still return the pre-write order.
    expect(reloads).toBe(1);
  });
});
