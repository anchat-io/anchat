/**
 * The signed prekey purge asks the server for the shares of SERVER groups only.
 *
 * Before a retired signed prekey is deleted, the purge proves nothing can still name it:
 * it pulls each active group's shares from the server (`pullShares`). Its list was every
 * active group, private groups included. A private group lives on devices only
 * (`seq_domain = 'author'`): the server holds no row for it, the pull was refused
 * "not a participant", and the refusal went to the membership convergence, whose
 * device-only guard logged `outbox.server_op_for_device_only_conversation` on every pass.
 * A private group's sender keys reach this device by deposit, which the purge's
 * `drainMailbox` already proves, so it has no server share to pull.
 *
 * RULE FOR THIS FILE: the list runs the real repository against real local SQLite.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const ME = "user-me";

let db: TestDb;
let repo: ConversationRepository;

async function conversation(
  id: string,
  type: "GROUP" | "DIRECT",
  domain: "server" | "author",
  member: { left?: boolean; status?: string | null } = {},
): Promise<void> {
  await db.execute(
    `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, seq_domain)
     VALUES (?, ?, ?, 't0', 't0', ?)`,
    [id, type, ME, domain],
  );
  await db.execute(
    `INSERT INTO conversation_participants (conversation_id, user_id, joined_at, left_at, acceptance_status)
     VALUES (?, ?, 't0', ?, ?)`,
    [id, ME, member.left ? "t1" : null, member.status === undefined ? "ACCEPTED" : member.status],
  );
}

beforeEach(() => {
  db = makeTestDb();
  repo = new ConversationRepository(db as never);
});
afterEach(() => db.close());

describe("the groups whose shares the server serves", () => {
  it("lists active server groups and leaves out private groups", async () => {
    await conversation("public-group", "GROUP", "server");
    await conversation("private-group", "GROUP", "author");
    await conversation("left-group", "GROUP", "server", { left: true });
    await conversation("pending-group", "GROUP", "server", { status: "PENDING" });
    await conversation("dm", "DIRECT", "author");

    // Not vacuous: the list of every group still names the private one.
    expect((await repo.listActiveGroupIdsForUser(ME)).sort()).toEqual([
      "private-group",
      "public-group",
    ]);
    // MUTATION: without `seq_domain = 'server'` the private group is pulled from the
    // server again, and refused.
    expect(await repo.listActiveServerGroupIdsForUser(ME)).toEqual(["public-group"]);
  });

  it("the purge is wired to the server groups", () => {
    const root = readFileSync(
      join(__dirname, "../../src/infrastructure/CompositionRoot.ts"),
      "utf8",
    );
    const wiring = root.slice(root.indexOf("activeGroupIds: async () =>"));
    // MUTATION: the purge reading listActiveGroupIdsForUser again.
    expect(wiring.slice(0, 300)).toContain("conversationRepo.listActiveServerGroupIdsForUser(userId)");
  });
});
