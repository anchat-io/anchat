/**
 * A deleted message keeps only its tombstone on the device.
 *
 * Every writer that leaves a message deleted erases its body, its attachment
 * rows (with their sealed file keys) and what hangs off it in its own
 * transaction, owes the attachment files to the erase drain, and owes a WAL
 * checkpoint; an own delete keeps the body until it is confirmed (a refused one
 * is restored). On a real file with `secure_delete` and a checkpoint, a deleted
 * body is in no byte of the database or its WAL (the forensic scan's own
 * canary search).
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MessageRepository } from "@/data/repositories/MessageRepository";
import { eraseDeletedMessage } from "@/data/repositories/deletedMessageErase";
import { CONVERSATION_WIPE_ARMED } from "@/data/repositories/conversationWipes";
import { drainOwedFileErases } from "@/core/use-cases/conversations/fileEraseOwed";
import {
  ERASURE_CHECKPOINT_BUSY_RETRIES,
  ERASURE_CHECKPOINT_DELAY_MS,
  ERASURE_CHECKPOINT_MAX_WAIT_MS,
  ERASURE_CHECKPOINT_OWED,
  ErasureCheckpoint,
} from "@/infrastructure/db/erasureCheckpoint";
import { setMediaAccount } from "@/shared/mediaPaths";
import {
  PUBLIC_DELETE_BULK_OP,
  PUBLIC_DELETE_OP,
  settlePublicDeleteAck,
} from "@/infrastructure/sync/OutboxFlusher";
import { LOCAL_MIGRATIONS, SCHEMA_MIGRATIONS_DDL } from "../../db/migrations/_generated/local";
import { makeTestDb, count, type TestDb } from "../helpers/sqlite";
import { makeLocalDb } from "../helpers/localDb";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const scan: {
  canaryPatterns(c: string): Array<{ encoding: string; bytes: Buffer }>;
  findAll(h: Buffer, n: Buffer): number[];
} = require("../../scripts/forensic/scan-lib.cjs");

const ME = "me";
const T0 = "2026-11-23T10:00:00.000Z";
const BODY = "anc3:sealed-body-of-the-message";

let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
  setMediaAccount(ME);
});
afterEach(() => {
  db.close();
  setMediaAccount(null);
});

function seed(messageId = "m1", over: { sender?: string } = {}): void {
  db.raw
    .prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, metadata,
                             reply_to_message_id, held_content, sent_at, server_seq, created_seq)
       VALUES (?, 'c1', ?, ?, '{"mentioned_user_ids":["bob"]}', 'm0', 'anc3:older-version', ?, 5, 5)`,
    )
    .run(messageId, over.sender ?? "bob", BODY, T0);
  db.raw
    .prepare(
      `INSERT INTO message_attachments (attachment_id, message_id, attachment_type, file_name,
                                        encrypted_file_url, encryption_key, thumbnail_url, client_local_path)
       VALUES (?, ?, 'IMAGE', 'photo.jpg', ?, 'sealed-file-key', ?, ?)`,
    )
    .run(
      `a-${messageId}`,
      messageId,
      `cid-${messageId}`,
      `thumb-${messageId}`,
      `own/${messageId}.jpg`,
    );
  db.raw
    .prepare(
      `INSERT INTO message_reactions (reaction_id, message_id, user_id, emoji, created_at)
       VALUES (?, ?, ?, '👍', ?)`,
    )
    .run(`r-${messageId}`, messageId, ME, T0);
  db.raw
    .prepare(
      `INSERT INTO message_open_state (message_id, state, recorded_at) VALUES (?, 'waiting', ?)`,
    )
    .run(messageId, T0);
  db.raw
    .prepare(
      `INSERT INTO message_receipts (receipt_id, message_id, conversation_id, user_id, status, timestamp)
       VALUES (?, ?, 'c1', ?, 'READ', ?)`,
    )
    .run(`rc-${messageId}`, messageId, ME, T0);
}

const row = (id = "m1") =>
  db.raw.prepare(`SELECT * FROM messages WHERE message_id = ?`).get(id) as Record<string, unknown>;

function expectErased(id = "m1"): void {
  const r = row(id);
  expect(r.deleted_at).not.toBeNull();
  expect(r.encrypted_content).toBe("");
  expect(r.metadata).toBeNull();
  expect(r.held_content).toBeNull();
  expect(r.reply_to_message_id).toBeNull();
  // The tombstone keeps where it stood: the ranges and the version compare read it.
  expect(r.created_seq).toBe(5);
  expect(count(db, "message_attachments", "message_id = ?", [id])).toBe(0);
  expect(count(db, "message_reactions", "message_id = ?", [id])).toBe(0);
  expect(count(db, "message_open_state", "message_id = ?", [id])).toBe(0);
  // Receipts stay: read cursors and unread counts are computed over them.
  expect(count(db, "message_receipts", "message_id = ?", [id])).toBe(1);
  // The files those rows named are owed to the drain, under this account.
  const owed = db.raw.prepare(`SELECT account_id, row_json FROM file_erase_owed`).all() as Array<{
    account_id: string;
    row_json: string;
  }>;
  expect(owed.map(o => o.account_id)).toEqual([ME]);
  expect(JSON.parse(owed[0].row_json)).toEqual(
    expect.objectContaining({
      message_id: id,
      encrypted_file_url: `cid-${id}`,
      thumbnail_url: `thumb-${id}`,
      client_local_path: `own/${id}.jpg`,
    }),
  );
  // And the key that opened the file is in no row.
  expect(JSON.stringify(owed)).not.toContain("sealed-file-key");
}

/** A port whose debt is never durable: the timing specs read the checkpoint alone. */
function port(checkpoint: () => Promise<{ busy: number; log: number; checkpointed: number }>) {
  return { checkpoint, readOwed: async () => null, clearOwed: async () => undefined };
}

async function owedGeneration(d: {
  getFresh<T>(sql: string): Promise<T | null>;
}): Promise<number | null> {
  return (
    (await d.getFresh<{ generation: number }>(`SELECT generation FROM erasure_checkpoint_owed`))
      ?.generation ?? null
  );
}

async function owedRaw(raw: DatabaseSync): Promise<number | null> {
  const r = raw.prepare(`SELECT generation FROM erasure_checkpoint_owed`).get() as
    | { generation: number }
    | undefined;
  return r?.generation ?? null;
}

async function until(cond: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await cond()) return;
    await new Promise(r => setImmediate(r));
  }
  throw new Error("condition never held");
}

describe("every writer that leaves a message deleted erases it", () => {
  it("a delete applied from sync (another member, another device, an own delete's settle)", async () => {
    seed();
    const repo = new MessageRepository(db as never);
    await db.runInTransaction(tx => repo.deleteFromSync("m1", T0, 9, tx as never));
    // MUTATION: eraseDeletedMessage not called — the sealed body stays in the row.
    expectErased();
    const topics = db.emitted.map(e => e.topic);
    expect(topics).toContain(CONVERSATION_WIPE_ARMED);
    expect(topics).toContain(ERASURE_CHECKPOINT_OWED);
  });

  it("a stale delete (lost the version compare) still erases a row that is deleted", async () => {
    seed();
    db.raw
      .prepare(`UPDATE messages SET deleted_at = ?, server_seq = 20 WHERE message_id = 'm1'`)
      .run(T0);
    const repo = new MessageRepository(db as never);
    await db.runInTransaction(tx => repo.deleteFromSync("m1", T0, 9, tx as never));
    expectErased();
  });

  it("never erases a live row a stale delete did not reach", async () => {
    seed();
    db.raw.prepare(`UPDATE messages SET server_seq = 20 WHERE message_id = 'm1'`).run();
    const repo = new MessageRepository(db as never);
    await db.runInTransaction(tx => repo.deleteFromSync("m1", T0, 9, tx as never));
    expect(row().encrypted_content).toBe(BODY);
    expect(count(db, "message_attachments")).toBe(1);
  });

  it("a message a snapshot or history page carries already deleted is stored as its tombstone", async () => {
    seed();
    const repo = new MessageRepository(db as never);
    await db.runInTransaction(tx =>
      repo.upsertFromSync(
        {
          message_id: "m1",
          conversation_id: "c1",
          sender_id: "bob",
          encrypted_content: "server-copy",
          content_type: "TEXT",
          encryption_version: 3,
          sent_at: T0,
          deleted_at: T0,
          server_seq: 12,
          created_seq: 5,
          server_timestamp: 1,
          version_id: "v2",
          is_forwarded: false,
          is_edited: false,
        } as never,
        tx as never,
      ),
    );
    // MUTATION: the upsert's erase removed — the server's copy is kept.
    expectErased();
  });

  it("an own delete keeps the body until it is confirmed, and a refusal restores it", async () => {
    seed("m1", { sender: ME });
    const repo = new MessageRepository(db as never);
    await db.runInTransaction(tx => repo.deleteLocal("m1", T0, tx as never));
    expect(row().encrypted_content).toBe(BODY);
    expect(count(db, "message_attachments")).toBe(1);
    await db.runInTransaction(tx => repo.restoreLocal(["m1"], tx as never));
    expect(row().deleted_at).toBeNull();
    expect(row().encrypted_content).toBe(BODY);
  });

  it("an erased row is never restored as an empty message", async () => {
    seed("m1", { sender: ME });
    const repo = new MessageRepository(db as never);
    await db.runInTransaction(tx => repo.deleteLocal("m1", T0, tx as never));
    await db.runInTransaction(tx => repo.deleteFromSync("m1", T0, 9, tx as never));
    await db.runInTransaction(tx => repo.restoreLocal(["m1"], tx as never));
    // MUTATION: restoreLocal without the tombstone guard — a blank message comes back.
    expect(row().deleted_at).not.toBeNull();
  });

  it("refuses by name when files must be owed and no account is bound", async () => {
    seed();
    setMediaAccount(null);
    db.raw.prepare(`UPDATE messages SET deleted_at = ? WHERE message_id = 'm1'`).run(T0);
    await expect(db.runInTransaction(tx => eraseDeletedMessage(tx as never, "m1"))).rejects.toThrow(
      "no media account is bound",
    );
    // Rolled back whole: the rows that name the files are still here.
    expect(count(db, "message_attachments")).toBe(1);
  });

  it("is idempotent: a second erase owes nothing new", async () => {
    seed();
    db.raw.prepare(`UPDATE messages SET deleted_at = ? WHERE message_id = 'm1'`).run(T0);
    await db.runInTransaction(tx => eraseDeletedMessage(tx as never, "m1"));
    db.emitted.length = 0;
    await db.runInTransaction(tx => eraseDeletedMessage(tx as never, "m1"));
    expect(count(db, "file_erase_owed")).toBe(1);
    expect(db.emitted.map(e => e.topic)).not.toContain(ERASURE_CHECKPOINT_OWED);
  });
});

describe("a public group's own delete is erased on the server's answer", () => {
  it("the answer's confirmed ids are erased in the ack's transaction; the later event is a no-op", async () => {
    seed("m1", { sender: ME });
    seed("m2", { sender: ME });
    const repo = new MessageRepository(db as never);
    await db.runInTransaction(async tx => {
      await repo.deleteLocal("m1", T0, tx as never);
      await repo.deleteLocal("m2", T0, tx as never);
    });
    const settled = settlePublicDeleteAck(
      PUBLIC_DELETE_BULK_OP,
      { message_ids: ["m1", "m2"] },
      { deleted: ["m1"], already_deleted: [] },
    );
    expect(settled).toEqual(expect.objectContaining({ confirmed: ["m1"], rejected: ["m2"] }));
    await db.runInTransaction(async tx => {
      await repo.restoreLocal(settled.rejected, tx as never);
      await repo.eraseConfirmedDeletes(settled.confirmed, tx as never);
    });
    // MUTATION: the ack erases nothing — the body waits for message.deleted by sync.
    expectErased("m1");
    // The refused one is back, whole.
    expect(row("m2").deleted_at).toBeNull();
    expect(row("m2").encrypted_content).toBe(BODY);
    // The server's event, later: the row is erased already, only its version moves.
    db.emitted.length = 0;
    await db.runInTransaction(tx => repo.deleteFromSync("m1", T0, 9, tx as never));
    expectErased("m1");
    expect(row("m1").server_seq).toBe(9);
    expect(db.emitted.map(e => e.topic)).not.toContain(ERASURE_CHECKPOINT_OWED);
  });

  it("an answer it cannot read erases and restores nothing", () => {
    expect(
      settlePublicDeleteAck(PUBLIC_DELETE_BULK_OP, { message_ids: ["m1"] }, { deleted: ["m1"] }),
    ).toEqual(expect.objectContaining({ confirmed: [], rejected: [], unreadable: true }));
    expect(settlePublicDeleteAck(PUBLIC_DELETE_OP, { message_id: "m1" }, {})).toEqual(
      expect.objectContaining({ confirmed: [], unreadable: true }),
    );
  });

  it("the single delete's answer — deleted now or already — confirms its message", () => {
    for (const ack of [
      { message_id: "m1", deleted_at: T0 },
      { message_id: "m1", already_deleted: true },
    ]) {
      expect(settlePublicDeleteAck(PUBLIC_DELETE_OP, { message_id: "m1" }, ack).confirmed).toEqual([
        "m1",
      ]);
    }
  });

  it("a row a restore brought back is never erased by a late confirmation", async () => {
    seed("m1", { sender: ME });
    const repo = new MessageRepository(db as never);
    await db.runInTransaction(tx => repo.eraseConfirmedDeletes(["m1"], tx as never));
    expect(row("m1").encrypted_content).toBe(BODY);
  });
});

describe("the erase drain deletes the files the erased rows named", () => {
  it("the cache entry, the thumbnail and the own copy — and spends the debt", async () => {
    seed();
    const repo = new MessageRepository(db as never);
    await db.runInTransaction(tx => repo.deleteFromSync("m1", T0, 9, tx as never));
    const removed: string[] = [];
    const forgotten: string[] = [];
    const result = await drainOwedFileErases({
      db: db as never,
      mediaAccount: () => ME,
      filesOf: (r: {
        encrypted_file_url: string | null;
        thumbnail_url: string | null;
        client_local_path: string | null;
      }) => ({
        blob: {
          paths: r.client_local_path ? [r.client_local_path] : [],
          cacheKeys: [r.encrypted_file_url, r.thumbnail_url].filter((k): k is string => !!k),
        },
        message: { paths: [], cacheKeys: [] },
      }),
      removeFile: async (p: string) => void removed.push(p),
      forgetCacheKeys: async (keys: string[]) => void forgotten.push(...keys),
    } as never);
    expect(result).toEqual({ erased: 1, pending: 0 });
    expect(removed).toEqual(["own/m1.jpg"]);
    expect(forgotten.sort()).toEqual(["cid-m1", "thumb-m1"]);
    expect(count(db, "file_erase_owed")).toBe(0);
  });
});

describe("an erasure owes a WAL checkpoint", () => {
  it("LocalDb runs one after the owing commit, and never hands the topic to the emitter", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] });
    const f = await makeLocalDb();
    try {
      const checkpoint = jest.spyOn(f.db, "checkpointTruncate");
      const heard: string[] = [];
      f.emitter.on(ERASURE_CHECKPOINT_OWED, () => void heard.push("owed"));
      await f.db.runInTransaction(async tx => {
        tx.emit(ERASURE_CHECKPOINT_OWED);
        tx.emit(ERASURE_CHECKPOINT_OWED);
      });
      expect(checkpoint).not.toHaveBeenCalled();
      // The debt committed with the erasure: one row.
      expect(await owedGeneration(f.db)).toBe(1);
      jest.advanceTimersByTime(ERASURE_CHECKPOINT_DELAY_MS);
      await until(() => checkpoint.mock.calls.length > 0);
      // MUTATION: the topic passed through and nothing owed — no checkpoint.
      expect(checkpoint).toHaveBeenCalledTimes(1);
      expect(heard).toEqual([]);
      // A completed checkpoint spends the debt.
      await until(async () => (await owedGeneration(f.db)) === null);
    } finally {
      jest.useRealTimers();
      await f.close();
    }
  });

  it("a stream of erasures that never pauses is checkpointed within the bound", async () => {
    let now = 0;
    const pending: Array<{ fn: () => void; at: number }> = [];
    const runs: number[] = [];
    const cp = new ErasureCheckpoint(
      port(async () => {
        runs.push(now);
        return { busy: 0, log: 0, checkpointed: 0 };
      }),
      {
        set: (fn, ms) => {
          const t = { fn, at: now + ms };
          pending.push(t);
          return t;
        },
        clear: h => void pending.splice(pending.indexOf(h as never), 1),
        now: () => now,
      },
    );
    for (now = 0; now <= ERASURE_CHECKPOINT_MAX_WAIT_MS; now += 1000) {
      for (const t of pending.filter(p => p.at <= now)) {
        pending.splice(pending.indexOf(t), 1);
        t.fn();
      }
      cp.owe();
      await cp.settled();
    }
    expect(runs.length).toBeGreaterThanOrEqual(1);
    expect(runs[0]).toBeLessThanOrEqual(ERASURE_CHECKPOINT_MAX_WAIT_MS);
  });

  it("a checkpoint a reader keeps busy is owed again, a bounded number of times", async () => {
    let calls = 0;
    const timers: Array<() => void> = [];
    const cp = new ErasureCheckpoint(
      port(async () => {
        calls += 1;
        return { busy: 1, log: 3, checkpointed: 0 };
      }),
      { set: fn => timers.push(fn), clear: () => undefined, now: () => 0 },
    );
    cp.owe();
    while (timers.length > 0) {
      timers.shift()!();
      await cp.settled();
    }
    expect(calls).toBe(ERASURE_CHECKPOINT_BUSY_RETRIES + 1);
  });
});

describe("the checkpoint debt survives a kill", () => {
  it("a debt left by a run that died before its checkpoint runs at the next open", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] });
    const raw = new DatabaseSync(":memory:");
    const first = await makeLocalDb({ raw });
    try {
      await first.db.runInTransaction(async tx => tx.emit(ERASURE_CHECKPOINT_OWED));
      // Killed inside the timer: the instance goes, its timer with it.
      first.db.releaseHandles();
      expect(await owedRaw(raw)).toBe(1);
      const second = await makeLocalDb({ raw });
      const checkpoint = jest.spyOn(second.db, "checkpointTruncate");
      // MUTATION: no resume at the open — the debt sits in its row and nothing runs it.
      jest.advanceTimersByTime(ERASURE_CHECKPOINT_DELAY_MS);
      await until(() => checkpoint.mock.calls.length > 0);
      await until(async () => (await owedRaw(raw)) === null);
    } finally {
      jest.useRealTimers();
      raw.close();
    }
  });

  it("a debt an erasure owed while the checkpoint ran is not spent by it", async () => {
    let generation: number | null = 1;
    const cleared: number[] = [];
    const timers: Array<() => void> = [];
    const cp = new ErasureCheckpoint(
      {
        readOwed: async () => generation,
        checkpoint: async () => {
          // An erasure commits while the checkpoint runs: the generation moves.
          generation = 2;
          return { busy: 0, log: 0, checkpointed: 0 };
        },
        clearOwed: async g => {
          cleared.push(g);
          if (generation === g) generation = null;
        },
      },
      { set: fn => timers.push(fn), clear: () => undefined, now: () => 0 },
    );
    cp.owe();
    timers.shift()!();
    await cp.settled();
    // MUTATION: the generation read after the checkpoint — the later erasure's debt spent unrun.
    expect(cleared).toEqual([1]);
    expect(generation).toBe(2);
  });

  it("every deleting path owes it in its own transaction", async () => {
    const f = await makeLocalDb();
    try {
      const repo = new MessageRepository(f.db as never);
      await f.db.execute(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
         VALUES ('u1', 'c1', 'me', 'anc3:never-sent', ?)`,
        [T0],
      );
      await f.db.runInTransaction(tx => repo.removeUndelivered("u1", tx));
      // MUTATION: removeUndelivered emits nothing — the never-sent body's pages stay in the WAL.
      expect(await owedGeneration(f.db)).toBe(1);
    } finally {
      await f.close();
    }
  });
});

describe("on a real file, a deleted body is in no byte of the database or its WAL", () => {
  const CANARY = "fc1015-dm-deleted-walnut-canary";
  const dirs: string[] = [];
  afterAll(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));

  async function deleteOnFile(secureDelete: boolean): Promise<Buffer> {
    const dir = mkdtempSync(join(tmpdir(), "erase-"));
    dirs.push(dir);
    const path = join(dir, "db.sqlite");
    const raw = new DatabaseSync(path);
    raw.exec("PRAGMA journal_mode = WAL");
    raw.exec(SCHEMA_MIGRATIONS_DDL);
    for (const m of LOCAL_MIGRATIONS) raw.exec(m.sql);
    raw.exec(`PRAGMA secure_delete = ${secureDelete ? "ON" : "OFF"}`);
    // Folded once, so the canary lands in the database file proper first.
    const body = `anc3:${CANARY}:${"x".repeat(200)}`;
    raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
         VALUES ('m1', 'c1', 'bob', ?, ?)`,
      )
      .run(body, T0);
    raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const tx = {
      get: async (sql: string, args: unknown[] = []) =>
        (raw.prepare(sql).get(...(args as never[])) as unknown) ?? null,
      getAll: async (sql: string, args: unknown[] = []) =>
        raw.prepare(sql).all(...(args as never[])) as unknown[],
      execute: async (sql: string, args: unknown[] = []) => ({
        rowsAffected: Number(raw.prepare(sql).run(...(args as never[])).changes),
      }),
      emit: () => undefined,
    };
    raw.exec("BEGIN");
    await tx.execute(`UPDATE messages SET deleted_at = ? WHERE message_id = 'm1'`, [T0]);
    await eraseDeletedMessage(tx as never, "m1");
    raw.exec("COMMIT");
    raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    raw.close();
    const wal = `${path}-wal`;
    return Buffer.concat([
      readFileSync(path),
      existsSync(wal) ? readFileSync(wal) : Buffer.alloc(0),
    ]);
  }

  const hits = (bytes: Buffer) =>
    scan.canaryPatterns(CANARY).flatMap(p => scan.findAll(bytes, p.bytes));

  it("with secure_delete and the owed checkpoint: gone", async () => {
    expect(hits(await deleteOnFile(true))).toEqual([]);
  });

  it("the search can see it: without secure_delete the old bytes stay in the file", async () => {
    // The control: the same delete with the PRAGMA off leaves the canary in a free
    // part of the page — so the empty answer above is the PRAGMA's, not the scan's.
    expect(hits(await deleteOnFile(false)).length).toBeGreaterThan(0);
  });
});
