/**
 * A private group's block is the account's own `group-block` record. Settings'
 * Unblock lifts THAT record, and the Blocked Groups list shows the record even when its
 * projected row is missing (the public groups' unblock deleted the row,
 * the record stayed, and every later invitation was "blocked" with nothing left to unblock).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BlockRepository } from "@/data/repositories/BlockRepository";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

let f: LocalDbFixture;
beforeEach(async () => {
  f = await makeLocalDb();
});
afterEach(async () => {
  await f.close();
});

const record = (key: string, body: object, deleted = 0) =>
  f.raw
    .prepare(
      `INSERT INTO account_records_local (record_id, kind, key, epoch, version, set_at, body, deleted)
       VALUES (?, 'group-block', ?, 1, 1, 1, ?, ?)`,
    )
    .run(`r-${key}`, key, JSON.stringify(body), deleted);

it("lists a private block whose projected row is gone, once, with its name", async () => {
  record("g-private", { blocked: true, name: "Club" });
  record("g-lifted", { blocked: false });
  const list = await new BlockRepository(f.db as never).listBlockedGroups("me");
  // MUTATION: `group_blocks` alone — a private block with no row can never be unblocked.
  expect(list.map(g => [g.conversation_id, g.name])).toEqual([["g-private", "Club"]]);
});

it("Settings' Unblock lifts a private group's record, before the public groups' path", () => {
  const screen = readFileSync(
    join(
      __dirname,
      "..",
      "..",
      "src",
      "features",
      "settings",
      "screens",
      "BlockedGroupsScreen.tsx",
    ),
    "utf8",
  );
  // MUTATION: the public groups' path for a private group — the block is never lifted.
  expect(screen).toMatch(
    /if \(await isPrivateGroupBlocked\(flows, conversationId\)\) \{\s*await unblockPrivateGroup\(flows, \{ conversationId \}\);\s*return;\s*\}\s*await unblockGroupUseCase\(/,
  );
});
