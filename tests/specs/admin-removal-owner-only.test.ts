/**
 * An admin is removed by the group's owner alone.
 *
 * The server refuses another admin's removal of one in its commit
 * (serverless/participant-remove, oh.AdminRemovalAuthority), as it refuses an
 * admin's demotion and ban. The client mirrors it: the member sheet offers no
 * "Remove from Group" on an admin to anyone but the owner (canRemoveMember),
 * removeMember refuses before anything is queued (CANNOT_REMOVE_ADMIN), and a
 * refusal that still reaches the outbox is named.
 */
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: "admin-1" }) },
}));

import { removeMember } from "@/core/use-cases/groups";
import {
  ConversationParticipantRepository,
  GroupRoomRepository,
} from "@/data/repositories/ParticipantRoomRepositories";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { canRemoveMember, ONLY_OWNER_REMOVES_ADMIN, NOT_AN_ADMIN } from "@/domain/group/owner";
import { installGroupFlows } from "@/core/use-cases/groups/groupFlowsRuntime";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { CONV as PRIVATE_CONV, world } from "../helpers/groupFixtures";
import { heldAs, queuedChanges } from "../helpers/privateGroupRuntime";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const CONV = "conv-1";
const GROUP = { conversation_type: "GROUP", created_by: "owner" };

let f: LocalDbFixture;

const seed = (user: string, role: string) =>
  f.raw
    .prepare(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status, server_seq)
       VALUES (?, ?, ?, ?, 't', NULL, 'ACCEPTED', 1)`,
    )
    .run(`${CONV}:${user}`, CONV, user, role);

beforeEach(async () => {
  f = await makeLocalDb();
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
       VALUES (?, 'GROUP', 'ACTIVE', 'owner', 't', 't', 'archive')`,
    )
    .run(CONV);
  seed("owner", "OWNER");
  seed("admin-1", "ADMIN");
  seed("admin-2", "ADMIN");
  seed("member", "MEMBER");
});
afterEach(async () => {
  await f.close();
});

const remove = (actor: string, target: string) =>
  removeMember({ conversationId: CONV, adminUserId: actor, targetUserId: target }, {
    db: f.db,
    conversationRepo: new ConversationRepository(f.db as never),
    participantRepo: new ConversationParticipantRepository(f.db as never),
    roomRepo: new GroupRoomRepository(f.db as never),
    outbox: new OutboxRepository(f.db as never, actor),
  } as never);

const queued = () =>
  (f.raw.prepare(`SELECT op FROM outbox WHERE op = 'participant.remove'`).all() as { op: string }[])
    .length;

describe("removeMember", () => {
  it("refuses an admin's removal of another admin, and queues nothing", async () => {
    // MUTATION: the target's role not asked — the server refuses what was queued.
    await expect(remove("admin-1", "admin-2")).rejects.toMatchObject({
      code: "CANNOT_REMOVE_ADMIN",
    });
    expect(queued()).toBe(0);
  });

  it("lets the owner remove an admin", async () => {
    await expect(remove("owner", "admin-2")).resolves.toMatchObject({
      outboxId: expect.any(String),
    });
    expect(queued()).toBe(1);
  });

  it("lets an admin remove a member", async () => {
    await expect(remove("admin-1", "member")).resolves.toMatchObject({
      outboxId: expect.any(String),
    });
  });
});

// A PRIVATE group has no server to refuse: the same rule is its log's, judged by the author's
// own device before the change is queued (groupRules.ts, the `remove` link), so the refusal is
// the same and it writes nothing: no change, no outbox row.
describe("removeMember in a private group: the same rule, through the link flows", () => {
  let db: TestDb;
  beforeEach(() => {
    db = makeTestDb();
  });
  afterEach(() => {
    installGroupFlows(null);
    db.close();
  });

  const holdAs = async (actor: string) => installGroupFlows(await heldAs(db, actor, world().chain));
  const removeAs = (actor: string, target: string) =>
    removeMember({ conversationId: PRIVATE_CONV, adminUserId: actor, targetUserId: target }, {
      db,
    } as never);
  const written = () => ({
    outbox: (db.raw.prepare(`SELECT COUNT(*) AS n FROM outbox`).get() as { n: number }).n,
    changes: queuedChanges(db).length,
  });

  it("refuses an admin's removal of another admin, and writes nothing", async () => {
    // MUTATION: the `remove` rule's owner clause dropped in groupRules.ts.
    await holdAs("adm");
    const before = written();
    await expect(removeAs("adm", "adm2")).rejects.toMatchObject({
      reason: "GROUP_ADMIN_REMOVAL_BY_NON_OWNER",
    });
    expect(written()).toEqual(before);
  });

  it("lets the owner remove an admin, as one change on the log", async () => {
    await holdAs("own");
    const before = written();
    await removeAs("own", "adm2");
    expect(written().changes).toBe(before.changes + 1);
    expect(queuedChanges(db).at(-1)).toMatchObject({ kind: "remove", userIds: ["adm2"] });
    expect(
      (db.raw.prepare(`SELECT op FROM outbox`).all() as { op: string }[]).every(
        r => r.op === "grp.log-append",
      ),
    ).toBe(true);
  });

  it("lets an admin remove a member", async () => {
    await holdAs("adm");
    await expect(removeAs("adm", "mem")).resolves.toEqual({ outboxId: null });
  });
});

describe("canRemoveMember, the sheet's rule", () => {
  const can = (
    actor: string,
    actorRole: string | null,
    target: string,
    targetRole: string | null,
  ) =>
    canRemoveMember(
      GROUP,
      { userId: actor, role: actorRole },
      { userId: target, role: targetRole },
    );

  it("an admin removes a member, never another admin nor the owner", () => {
    expect(can("admin-1", "ADMIN", "member", "MEMBER")).toBe(true);
    // MUTATION: the admin clause dropped — the sheet offers what the server refuses.
    expect(can("admin-1", "ADMIN", "admin-2", "ADMIN")).toBe(false);
    expect(can("admin-1", "ADMIN", "owner", "OWNER")).toBe(false);
  });

  it("the owner removes an admin", () => {
    expect(can("owner", "OWNER", "admin-2", "ADMIN")).toBe(true);
  });

  it("a member removes nobody", () => {
    expect(can("member", "MEMBER", "admin-2", "MEMBER")).toBe(false);
    expect(can("member", null, "admin-2", "MEMBER")).toBe(false);
  });

  it("names the server's reasons as the server spells them", () => {
    expect([NOT_AN_ADMIN, ONLY_OWNER_REMOVES_ADMIN]).toEqual([
      "not_an_admin",
      "only_owner_removes_admin",
    ]);
  });
});
