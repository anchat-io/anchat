/**
 * A private group's block is the account's own `group-block` record, projected into
 * `group_blocks`. The server never lists it, so the blocks reconcile must
 * not weigh it: `held` leaves it out, and a plain server-held group block stays in.
 */
import { BlockRepository } from "@/data/repositories/BlockRepository";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
});
afterEach(() => db.close());

it("held() omits a group block that comes from a record, and keeps a server one", async () => {
  const ins = db.raw.prepare(
    `INSERT INTO group_blocks (user_id, conversation_id, blocked_at, server_seq) VALUES ('me', ?, 't', 5)`,
  );
  ins.run("private-group");
  ins.run("public-group");
  db.raw
    .prepare(
      `INSERT INTO account_records_local (record_id, kind, key, epoch, version, set_at, body, deleted)
       VALUES ('r1', 'group-block', 'private-group', 1, 5, 1, '{"blocked":true}', 0)`,
    )
    .run();
  const repo = new BlockRepository(db as never);
  const held = await db.runInTransaction(tx => repo.held("me", tx as never));
  // MUTATION: without the NOT EXISTS the record's block is weighed and forgotten.
  expect(held.filter(h => h.kind === "GROUP").map(h => h.target)).toEqual(["public-group"]);
});
