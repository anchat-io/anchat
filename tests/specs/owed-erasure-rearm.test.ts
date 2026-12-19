/**
 * Every erase mark has a job, EXECUTED.
 *
 * A file the server marked to be erased (a clearing's or a vanish's rows,
 * `message_attachments.clearing_key`; an avatar its owner claimed and shows no
 * more, `avatar_files`) is erased by a job owed in the same commit. A job that
 * was lost leaves the file stored for good, so prune-attachments owes it again
 * (serverless/oramahost/rearm.go). The statements are the exact ones it runs,
 * written by serverless/oramahost/clientwrite_vectors_test.go to
 * tests/vectors/client-write-ops.json, run here on a real SQLite with the
 * server schema.
 *
 * What is held: it owes a job only for a mark the server wrote, only where no
 * job is owed for it, once however often it runs, and never for anything else —
 * a row with no mark, a claim its owner still shows, an account's own picture.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");

interface Op {
  kind: "exec" | "query";
  sql: string;
  args?: unknown[];
}
const VECTORS = Object.fromEntries(
  (
    JSON.parse(readFileSync(join(ROOT, "tests", "vectors", "client-write-ops.json"), "utf8")) as {
      name: string;
      ops: Op[];
    }[]
  ).map(v => [v.name, v.ops]),
);
type Row = Record<string, unknown>;

const CLEAR = "storage.clear-attachments";
const RELEASE = "storage.unpin-superseded";

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});

const readClearings = (): string[] =>
  (db.prepare(VECTORS["rearm read clearings"][0].sql).all(20) as Row[]).map(r => String(r.k));
const readReleases = (): string[] =>
  (db.prepare(VECTORS["rearm read releases"][0].sql).all(20) as Row[]).map(r => String(r.owner));

/** Runs a vector's insert with its key (or owner) "K"/"O" put in for `value`. */
const owe = (name: string, from: string, value: string): number => {
  const op = VECTORS[name][0];
  const args = (op.args ?? []).map(a => (typeof a === "string" ? a.split(from).join(value) : a));
  return Number(db.prepare(op.sql).run(...(args as never[])).changes);
};
const oweClearing = (key: string) => owe("rearm owe clearing", "K", key);
const oweRelease = (owner: string) => owe("rearm owe release", "O", owner);

const jobs = (eventType: string) =>
  db
    .prepare(
      `SELECT change_key, part, kind, data, attempts FROM fanout_owed WHERE kind = 'job' AND event_type = ? ORDER BY change_key`,
    )
    .all(eventType) as Row[];

const attachment = (id: string, clearingKey: string | null, unpinnedAt: number | null = null) =>
  db
    .prepare(
      `INSERT INTO message_attachments (attachment_id, message_id, attachment_type, file_id, clearing_key, unpinned_at)
       VALUES (?, 'm1', 'IMAGE', ?, ?, ?)`,
    )
    .run(id, `file-${id}`, clearingKey, unpinnedAt);

const claim = (cid: string, owner: string) =>
  db.prepare(`INSERT INTO avatar_files (cid, owner) VALUES (?, ?)`).run(cid, owner);

const group = (id: string, avatarCid: string | null, deleted = false) =>
  db
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, avatar_url, deleted_at)
       VALUES (?, 'ARCHIVE', 'u', 'x', 'x', ?, ?)`,
    )
    .run(id, avatarCid, deleted ? "x" : null);

const ownedJob = (key: string, eventType: string, part = "") =>
  db
    .prepare(
      `INSERT INTO fanout_owed (change_key, part, topic, kind, event_type, data, ids, armed_at)
       VALUES (?, ?, 'job', 'job', ?, 'null', 'null', 0)`,
    )
    .run(key, part, eventType);

describe("a clearing whose job was lost", () => {
  test("is read, and owed its job once: under its own key, with no data", () => {
    attachment("a1", "clear:K1");
    attachment("a2", "clear:K1");

    expect(readClearings()).toEqual(["clear:K1"]);
    expect(oweClearing("clear:K1")).toBe(1);

    // The job erases the rows that carry the key, and releases no claim (data null).
    expect(jobs(CLEAR)).toEqual([
      { change_key: "clear:K1", part: "rearmed", kind: "job", data: "null", attempts: 0 },
    ]);
    // Owed: no longer read.
    expect(readClearings()).toEqual([]);
  });

  test("a row with no mark is never read", () => {
    attachment("a1", null);
    // MUTATION: `clearing_key IS NOT NULL` dropped — every attachment's file
    // would be owed an erase.
    expect(readClearings()).toEqual([]);
  });

  test("a row already released keeps no mark, and is never read", () => {
    // The release commit clears the key with unpinned_at (jobs.go).
    attachment("a1", null, 1);
    expect(readClearings()).toEqual([]);
  });

  test("a clearing whose job is still owed is left to it", () => {
    attachment("a1", "clear:K1");
    ownedJob("clear:K1", CLEAR);

    // MUTATION: the read's NOT EXISTS dropped.
    expect(readClearings()).toEqual([]);
    // MUTATION: the insert's NOT EXISTS dropped — a second job.
    expect(oweClearing("clear:K1")).toBe(0);
    expect(jobs(CLEAR)).toHaveLength(1);
  });

  test("two runs, or two at once, owe one job", () => {
    attachment("a1", "clear:K1");
    expect(oweClearing("clear:K1")).toBe(1);
    expect(oweClearing("clear:K1")).toBe(0);
    expect(jobs(CLEAR)).toHaveLength(1);
  });

  test("a mark released between the read and the insert owes nothing", () => {
    attachment("a1", "clear:K1");
    expect(readClearings()).toEqual(["clear:K1"]);
    db.exec(`UPDATE message_attachments SET clearing_key = NULL, unpinned_at = 1`);

    // MUTATION: the insert's EXISTS dropped — a job for a key nothing carries.
    expect(oweClearing("clear:K1")).toBe(0);
    expect(jobs(CLEAR)).toEqual([]);
  });

  test("a key no row carries owes nothing, whatever names it", () => {
    attachment("a1", "clear:K1");
    expect(oweClearing("clear:made-up")).toBe(0);
    expect(jobs(CLEAR)).toEqual([]);
  });

  test("the job of another kind under the same key does not count as the clearing's", () => {
    attachment("a1", "clear:K1");
    ownedJob("clear:K1", RELEASE, "user:x");
    expect(readClearings()).toEqual(["clear:K1"]);
  });
});

describe("an avatar release whose job was lost", () => {
  test("a released account picture is read for its account, and owed once", () => {
    claim("cidA", "release:user:U1");

    expect(readReleases()).toEqual(["user:U1"]);
    expect(oweRelease("user:U1")).toBe(1);
    const owed = jobs(RELEASE);
    expect(owed).toHaveLength(1);
    expect(owed[0]).toMatchObject({ part: "user:U1", data: '{"owner":"user:U1"}' });
    // The key is a digest: the sweep says it when the job fails, and no account
    // id goes into a log.
    expect(String(owed[0].change_key)).toMatch(/^rearm:[0-9a-f]{64}$/);
    expect(oweRelease("user:U1")).toBe(0);
    expect(readReleases()).toEqual([]);
  });

  test("an account's own picture is never read: it is what the account shows", () => {
    claim("cidA", "user:U1");
    // MUTATION: the `user:` rule dropped — every account's picture erased.
    expect(readReleases()).toEqual([]);
    expect(oweRelease("user:U1")).toBe(0);
  });

  test("a group's picture it still shows is never read", () => {
    group("g1", "ipfs://cidG");
    claim("cidG", "conversation:g1");
    expect(readReleases()).toEqual([]);
    expect(oweRelease("conversation:g1")).toBe(0);
  });

  test("a deleted group's picture, and a group's replaced one, are read", () => {
    group("g1", "ipfs://cidNew");
    claim("cidOld", "conversation:g1");
    group("g2", "ipfs://cidG2", true);
    claim("cidG2", "conversation:g2");

    expect(readReleases()).toEqual(["conversation:g1", "conversation:g2"]);
  });

  test("an owner whose release job is still owed is left to it", () => {
    claim("cidA", "release:user:U1");
    ownedJob("some-write", RELEASE, "user:U1");

    expect(readReleases()).toEqual([]);
    expect(oweRelease("user:U1")).toBe(0);
  });

  test("an owner that shows its picture again before the insert owes nothing", () => {
    group("g1", "ipfs://cidNew");
    claim("cidOld", "conversation:g1");
    expect(readReleases()).toEqual(["conversation:g1"]);
    db.exec(`UPDATE conversations SET avatar_url = 'ipfs://cidOld' WHERE conversation_id = 'g1'`);

    // MUTATION: the insert's guard dropped.
    expect(oweRelease("conversation:g1")).toBe(0);
  });

  test("an owner with no claim owes nothing, whatever names it", () => {
    claim("cidA", "release:user:U1");
    expect(oweRelease("user:someone-else")).toBe(0);
    expect(jobs(RELEASE)).toEqual([]);
  });
});
