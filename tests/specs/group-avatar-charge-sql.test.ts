/**
 * A group avatar's charge follows the group, carried by its owner, EXECUTED
 * (migration 0279).
 *
 * The account that set a group's avatar is charged for it while it may still
 * release it: the group's owner, or a current, accepted owner or admin. Every
 * commit that ends that standing moves the charge to the group's owner in the
 * same commit; a deleted group's rows are charged to nobody. The statement —
 * `oh.GroupAvatarChargeOp` / `oh.GroupAvatarChargesOfUserOp`, written to
 * tests/vectors/group-avatar-charge-ops.json by oramahost's
 * avatarcharge_test.go — runs here against a real SQLite with the server
 * schema. Its place in each commit is held by the function specs
 * (participant-demote-sql, participant-remove-sql, conversation-transfer-owner-sql,
 * conversation-delete-sql) and the functions' Go tests.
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
    JSON.parse(
      readFileSync(join(ROOT, "tests", "vectors", "group-avatar-charge-ops.json"), "utf8"),
    ) as { name: string; ops: Op[] }[]
  ).map(v => [v.name, v.ops]),
);

let db: DatabaseSync;
const run = (ops: Op[]) => {
  for (const op of ops) db.prepare(op.sql).run(...((op.args ?? []) as never[]));
};
const charges = () =>
  db.prepare(`SELECT cid, owner, charged_to FROM avatar_files ORDER BY owner, cid`).all();

function group(id: string, owner: string, deleted = false) {
  db.prepare(
    `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, deleted_at)
     VALUES (?, 'GROUP', ?, 't', 't', ?)`,
  ).run(id, owner, deleted ? "t" : null);
}
function member(
  conv: string,
  user: string,
  role: string,
  opts: { left?: boolean; pending?: boolean } = {},
) {
  db.prepare(
    `INSERT INTO conversation_participants
       (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, left_at)
     VALUES (?, ?, ?, ?, 't', ?, ?)`,
  ).run(
    `${conv}:${user}`,
    conv,
    user,
    role,
    opts.pending ? "PENDING" : "ACCEPTED",
    opts.left ? "t" : null,
  );
}
function charged(cid: string, conv: string, to: string | null) {
  db.prepare(
    `INSERT INTO avatar_files (cid, owner, size_bytes, charged_to) VALUES (?, ?, 1000, ?)`,
  ).run(cid, `conversation:${conv}`, to);
}

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  group("group-1", "owner");
  member("group-1", "owner", "OWNER");
});
afterEach(() => db.close());

describe("A group avatar's charge follows the group", () => {
  test("an admin that left: its charge moves to the owner", () => {
    member("group-1", "user-1", "MEMBER", { left: true });
    charged("cid-a", "group-1", "user-1");

    run(VECTORS["group-1 recharges"]);

    expect(charges()).toEqual([
      { cid: "cid-a", owner: "conversation:group-1", charged_to: "owner" },
    ]);
  });

  test("a demoted admin, still a member: its charge moves to the owner", () => {
    member("group-1", "user-1", "MEMBER");
    charged("cid-a", "group-1", "user-1");

    run(VECTORS["group-1 recharges"]);

    expect(charges()).toEqual([
      { cid: "cid-a", owner: "conversation:group-1", charged_to: "owner" },
    ]);
  });

  test("a current admin and the owner keep what they set", () => {
    // MUTATION: the standing term dropped — every admin's charge is taken
    // from it at the first departure of anyone.
    member("group-1", "user-1", "ADMIN");
    charged("cid-a", "group-1", "user-1");
    charged("cid-b", "group-1", "owner");

    run(VECTORS["group-1 recharges"]);

    expect(charges()).toEqual([
      { cid: "cid-a", owner: "conversation:group-1", charged_to: "user-1" },
      { cid: "cid-b", owner: "conversation:group-1", charged_to: "owner" },
    ]);
  });

  test("an admin whose row is still a pending invitation does not stand", () => {
    member("group-1", "user-1", "ADMIN", { pending: true });
    charged("cid-a", "group-1", "user-1");

    run(VECTORS["group-1 recharges"]);

    expect(charges()).toEqual([
      { cid: "cid-a", owner: "conversation:group-1", charged_to: "owner" },
    ]);
  });

  test("an owner (created_by) whose row has left still carries the charge", () => {
    db.exec(`UPDATE conversation_participants SET left_at = 't' WHERE user_id = 'owner'`);
    charged("cid-b", "group-1", "owner");

    run(VECTORS["group-1 recharges"]);

    expect(charges()).toEqual([
      { cid: "cid-b", owner: "conversation:group-1", charged_to: "owner" },
    ]);
  });

  test("a deleted group's rows are charged to nobody", () => {
    db.exec(`UPDATE conversations SET deleted_at = 't' WHERE conversation_id = 'group-1'`);
    charged("cid-b", "group-1", "owner");

    run(VECTORS["group-1 recharges"]);

    expect(charges()).toEqual([{ cid: "cid-b", owner: "conversation:group-1", charged_to: null }]);
  });

  test("another group's rows and a user's claim are never touched", () => {
    group("group-2", "owner-2");
    member("group-1", "user-1", "MEMBER", { left: true });
    charged("cid-a", "group-2", "user-1");
    db.prepare(`INSERT INTO avatar_files (cid, owner) VALUES ('cid-u', 'user:user-1')`).run();

    run(VECTORS["group-1 recharges"]);

    expect(charges()).toEqual([
      { cid: "cid-a", owner: "conversation:group-2", charged_to: "user-1" },
      { cid: "cid-u", owner: "user:user-1", charged_to: null },
    ]);
  });

  test("a refused write moves nothing", () => {
    member("group-1", "user-1", "MEMBER", { left: true });
    charged("cid-a", "group-1", "user-1");

    run(VECTORS["group-1 recharges, refused"]);

    expect(charges()).toEqual([
      { cid: "cid-a", owner: "conversation:group-1", charged_to: "user-1" },
    ]);
  });

  test("a vanish: every group's row charged to the account goes to that group's owner, or nobody", () => {
    group("group-2", "owner-2");
    group("group-3", "user-1", true);
    member("group-1", "user-1", "ADMIN", { left: true });
    member("group-2", "user-1", "ADMIN", { left: true });
    member("group-2", "user-2", "ADMIN");
    charged("cid-a", "group-1", "user-1");
    charged("cid-b", "group-2", "user-1");
    charged("cid-c", "group-2", "user-2");
    charged("cid-d", "group-3", "user-1");

    // MUTATION: the per-account scope dropped — another admin's charge moves too.
    run(VECTORS["user-1 recharges"]);

    expect(charges()).toEqual([
      { cid: "cid-a", owner: "conversation:group-1", charged_to: "owner" },
      { cid: "cid-b", owner: "conversation:group-2", charged_to: "owner-2" },
      { cid: "cid-c", owner: "conversation:group-2", charged_to: "user-2" },
      { cid: "cid-d", owner: "conversation:group-3", charged_to: null },
    ]);
  });

  test("the moved bytes count in the owner's group photos, and the departed admin's is free", () => {
    member("group-1", "user-1", "MEMBER", { left: true });
    charged("cid-a", "group-1", "user-1");
    const pinned = (u: string) =>
      (
        db
          .prepare(
            `SELECT COALESCE(SUM(size_bytes), 0) AS n FROM avatar_files WHERE charged_to = ? AND owner LIKE 'conversation:%'`,
          )
          .get(u) as { n: number }
      ).n;
    expect([pinned("user-1"), pinned("owner")]).toEqual([1000, 0]);

    run(VECTORS["group-1 recharges"]);

    expect([pinned("user-1"), pinned("owner")]).toEqual([0, 1000]);
  });
});
