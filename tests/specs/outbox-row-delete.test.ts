/**
 * An outbox row is deleted with the deposit jobs it owns, in the same transaction: the conversation wipe deleted the rows by its own statement and
 * left their jobs behind, where nothing runs them — a copy waiting for a door stayed for
 * good. `deleteOutboxRows` is the one deleter; every `DELETE FROM outbox` in `src/`
 * goes through it.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { deleteOutboxRows, OutboxRepository } from "@/data/repositories/OutboxRepository";
import { makeTestDb, count, type TestDb } from "../helpers/sqlite";

const ME = "me";
let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
});
afterEach(() => db.close());

function row(id: string, parent: string | null = null, status = "PENDING") {
  db.raw
    .prepare(
      `INSERT INTO outbox (outbox_id, op, idempotency_key, payload, status, attempts,
                           conversation_id, parent_outbox_id, enqueued_at, user_id)
       VALUES (?, 'dm.send', ?, '{}', ?, 0, 'c1', ?, '2026-11-21T10:00:00.000Z', ?)`,
    )
    .run(id, `k-${id}`, status, parent, ME);
  db.raw
    .prepare(
      `INSERT INTO deposit_jobs (job_id, outbox_id, recipient_user_id, recipient_device,
                                 mailbox_id, own_copy, not_before_ms, state, awaiting_since_ms)
       VALUES (?, ?, 'bob', 'bob-1', 'mb', 0, 0, 'AWAITING_DOOR', 1)`,
    )
    .run(`job-${id}`, id);
}
const jobs = (id: string) => count(db, "deposit_jobs", "outbox_id = ?", [id]);
const rows = (id: string) => count(db, "outbox", "outbox_id = ?", [id]);

describe("deleteOutboxRows", () => {
  it("deletes the rows it names and their jobs, nothing else", async () => {
    row("a");
    row("b");
    await db.runInTransaction(tx => deleteOutboxRows(tx as never, `outbox_id = ?`, ["a"]));
    expect([rows("a"), jobs("a")]).toEqual([0, 0]);
    expect([rows("b"), jobs("b")]).toEqual([1, 1]);
  });

  it("a transaction that rolls back keeps the rows and their jobs", async () => {
    row("a");
    await expect(
      db.runInTransaction(async tx => {
        await deleteOutboxRows(tx as never, `outbox_id = ?`, ["a"]);
        throw new Error("after the delete");
      }),
    ).rejects.toThrow("after the delete");
    expect([rows("a"), jobs("a")]).toEqual([1, 1]);
  });

  it("a row's tree goes with its jobs (discardTree), and a conversation's rows (deleteByConversationId)", async () => {
    const outbox = new OutboxRepository(db as never, ME);
    row("p");
    row("child", "p");
    row("other");
    await db.runInTransaction(tx => outbox.discardTree("p", tx as never));
    expect([rows("p"), jobs("p"), rows("child"), jobs("child")]).toEqual([0, 0, 0, 0]);
    await db.runInTransaction(tx => outbox.deleteByConversationId("c1", tx as never));
    expect([rows("other"), jobs("other")]).toEqual([0, 0]);
  });

  it("a discard without a transaction deletes both in one", async () => {
    const outbox = new OutboxRepository(db as never, ME);
    row("a");
    await outbox.discard("a");
    expect([rows("a"), jobs("a")]).toEqual([0, 0]);
  });
});

describe("every outbox deleter goes through it", () => {
  const SRC = path.resolve(__dirname, "../../src");
  const files = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) return files(p);
      return /\.(ts|tsx)$/.test(e.name) ? [p] : [];
    });

  it("no `DELETE FROM outbox` outside `deleteOutboxRows`", () => {
    const found: string[] = [];
    for (const file of files(SRC)) {
      const lines = fs.readFileSync(file, "utf8").split("\n");
      lines.forEach((line, i) => {
        const code = line.trim();
        if (code.startsWith("//") || code.startsWith("*")) return;
        if (/DELETE\s+FROM\s+outbox(?![\w])/i.test(line)) {
          found.push(`${path.relative(SRC, file)}:${i + 1}`);
        }
      });
    }
    // MUTATION (a deleter of its own): a second site here — its rows' jobs outlive them.
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/^data\/repositories\/OutboxRepository\.ts:\d+$/);
    const source = fs.readFileSync(path.join(SRC, "data/repositories/OutboxRepository.ts"), "utf8");
    const at = Number(found[0].split(":")[1]);
    const before = source.split("\n").slice(0, at).join("\n");
    expect(before.lastIndexOf("export async function deleteOutboxRows")).toBeGreaterThan(
      before.lastIndexOf("\n}\n"),
    );
  });
});
