/**
 * The friend profile's Groups tab: the groups this account and a
 * friend are both in, read from this device's participant rows alone
 * (`ConversationParticipantRepository.listGroupsInCommon`), against the REAL local
 * schema.
 *
 * What it owes:
 *   - groups only (a DM or a room is not a group in common), not deleted;
 *   - both memberships ACCEPTED and not left (an invitation, a join request, a
 *     departure is not "in");
 *   - nothing erased from this device: the same answer as
 *     `isConversationClosed` for every candidate;
 *   - a hidden member list says nothing of who is in it, unless this account is its
 *     owner or an admin;
 *   - and its read hook draws no infra as `none`, never as "no groups".
 */
import * as React from "react";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { isConversationClosed } from "@/data/repositories/conversationWipes";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

jest.mock("@/infrastructure/CompositionRoot", () =>
  jest.requireActual("@/infrastructure/infraSingleton"),
);

const { renderToString } = jest.requireActual("react-dom/server") as {
  renderToString(element: React.ReactElement): string;
};

const T = "2026-11-01T00:00:00.000Z";
const ME = "me";
const PEER = "peer";

let db: TestDb;
let repo: ConversationParticipantRepository;
beforeEach(() => {
  db = makeTestDb();
  repo = new ConversationParticipantRepository(db);
});
afterEach(() => db.close());

function conversation(
  id: string,
  opts: {
    type?: "GROUP" | "DIRECT" | "CHANNEL";
    deleted?: boolean;
    hidden?: boolean;
    last?: string | null;
    name?: string;
  } = {},
): void {
  db.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, name, created_by,
                                  created_at, updated_at, deleted_at, member_list_hidden,
                                  last_message_at)
       VALUES (?, ?, ?, 'me', ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      opts.type ?? "GROUP",
      opts.name ?? id,
      T,
      T,
      opts.deleted ? T : null,
      opts.hidden ? 1 : 0,
      opts.last === undefined ? T : opts.last,
    );
}

function member(
  conv: string,
  user: string,
  opts: {
    status?: "ACCEPTED" | "PENDING" | "DECLINED" | null;
    left?: boolean;
    role?: "OWNER" | "ADMIN" | "MEMBER";
    seq?: number | null;
  } = {},
): void {
  db.raw
    .prepare(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role,
                                              acceptance_status, joined_at, left_at, server_seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `${conv}:${user}`,
      conv,
      user,
      opts.role ?? "MEMBER",
      opts.status === undefined ? "ACCEPTED" : opts.status,
      T,
      opts.left ? T : null,
      opts.seq ?? null,
    );
}

function both(conv: string): void {
  member(conv, ME);
  member(conv, PEER);
}

const ids = async () =>
  (await repo.listGroupsInCommon(ME, PEER)).map(g => g.conversation_id).sort();

describe("listGroupsInCommon", () => {
  it("lists a group both are accepted, current members of, with what its row draws", async () => {
    conversation("g1", { name: "Film Club" });
    both("g1");
    const rows = await repo.listGroupsInCommon(ME, PEER);
    expect(rows).toEqual([
      {
        conversation_id: "g1",
        name: "Film Club",
        avatar_url: null,
        public_avatar_cid: null,
        is_public: 0,
        last_message_at: T,
      },
    ]);
  });

  it("a NULL acceptance status reads as accepted (the server's COALESCE)", async () => {
    conversation("g1");
    member("g1", ME, { status: null });
    member("g1", PEER, { status: null });
    expect(await ids()).toEqual(["g1"]);
  });

  it("is not a DM, not a room, not a deleted group", async () => {
    conversation("dm", { type: "DIRECT" });
    both("dm");
    conversation("room", { type: "CHANNEL" });
    both("room");
    conversation("gone", { deleted: true });
    both("gone");
    // MUTATION: the type filter dropped — the DM and the room join the list.
    expect(await ids()).toEqual([]);
  });

  it.each([
    ["the peer's invitation", PEER, { status: "PENDING" as const }],
    ["the peer declined", PEER, { status: "DECLINED" as const }],
    ["the peer left", PEER, { left: true }],
    ["my invitation", ME, { status: "PENDING" as const }],
    ["I left", ME, { left: true }],
  ])("%s: not in common", async (_label, who, opts) => {
    conversation("g1");
    member("g1", who, opts);
    member("g1", who === ME ? PEER : ME);
    expect(await ids()).toEqual([]);
  });

  it("a group only one of them is in is not in common", async () => {
    conversation("g1");
    member("g1", ME);
    conversation("g2");
    member("g2", PEER);
    expect(await ids()).toEqual([]);
  });

  it("nothing erased from this device: the same answer as isConversationClosed", async () => {
    conversation("open");
    both("open");
    // A standing wipe for my membership at its seq, the membership closed: erased.
    conversation("erased");
    member("erased", ME, { seq: 5 });
    member("erased", PEER);
    db.raw
      .prepare(
        `INSERT INTO conversation_wipes (conversation_id, user_id, reason, member_seq, armed_at)
         VALUES ('erased', 'me', 'removed', 5, ?)`,
      )
      .run(T);
    db.raw
      .prepare(`UPDATE conversation_participants SET left_at = ? WHERE participant_id = ?`)
      .run(T, "erased:me");
    // Re-admitted since (the seq moved, the row current): the old wipe no longer holds.
    conversation("rejoined");
    member("rejoined", ME, { seq: 9 });
    member("rejoined", PEER);
    db.raw
      .prepare(
        `INSERT INTO conversation_wipes (conversation_id, user_id, reason, member_seq, armed_at)
         VALUES ('rejoined', 'me', 'removed', 5, ?)`,
      )
      .run(T);
    // A wipe whose membership row is gone: erased, whatever else holds.
    conversation("orphan");
    both("orphan");
    db.raw
      .prepare(
        `INSERT INTO conversation_wipes (conversation_id, user_id, reason, member_seq, armed_at)
         VALUES ('orphan', 'someone-else', 'deleted', NULL, ?)`,
      )
      .run(T);

    for (const id of ["open", "rejoined", "orphan"]) {
      const closed = await isConversationClosed(db, id);
      const listed = (await ids()).includes(id);
      // MUTATION: the NOT EXISTS on conversation_wipes removed — "orphan" is listed
      // while isConversationClosed says it is erased.
      expect([id, listed]).toEqual([id, !closed]);
    }
    expect(await isConversationClosed(db, "orphan")).toBe(true);
    expect(await ids()).toEqual(["open", "rejoined"]);
  });

  it("a hidden member list says nothing, unless I am its owner or an admin", async () => {
    conversation("hidden", { hidden: true });
    member("hidden", ME);
    member("hidden", PEER);
    conversation("hidden-admin", { hidden: true });
    member("hidden-admin", ME, { role: "ADMIN" });
    member("hidden-admin", PEER);
    conversation("hidden-owner", { hidden: true });
    member("hidden-owner", ME, { role: "OWNER" });
    member("hidden-owner", PEER);
    // MUTATION: the member_list_hidden clause dropped — "hidden" is listed.
    expect(await ids()).toEqual(["hidden-admin", "hidden-owner"]);
  });

  it("newest activity first, a group with none last, then by name", async () => {
    conversation("old", { last: "2026-01-01T00:00:00.000Z" });
    conversation("new", { last: "2026-10-01T00:00:00.000Z" });
    conversation("quiet-b", { last: null, name: "B" });
    conversation("quiet-a", { last: null, name: "A" });
    for (const g of ["old", "new", "quiet-b", "quiet-a"]) both(g);
    const order = (await repo.listGroupsInCommon(ME, PEER)).map(g => g.conversation_id);
    expect(order).toEqual(["new", "old", "quiet-a", "quiet-b"]);
  });

  it("asks nothing for oneself", async () => {
    conversation("g1");
    member("g1", ME);
    expect(await repo.listGroupsInCommon(ME, ME)).toEqual([]);
  });
});

describe("useGroupsInCommon", () => {
  it("draws no infra as none, never as an empty list (and does not throw)", () => {
    // Imported here so the CompositionRoot mock above is in place.
    const { useGroupsInCommon } = jest.requireActual(
      "@/presentation/hooks/useGroupsInCommon",
    ) as typeof import("@/presentation/hooks/useGroupsInCommon");
    let seen: unknown = null;
    function Probe() {
      seen = useGroupsInCommon(ME, PEER).state;
      return null;
    }
    renderToString(React.createElement(Probe));
    expect(seen).toEqual({ status: "none" });
  });

  it("reads again on every participant change and every conversation change", () => {
    const { GROUPS_IN_COMMON_TOPICS } = jest.requireActual(
      "@/presentation/hooks/useGroupsInCommon",
    ) as typeof import("@/presentation/hooks/useGroupsInCommon");
    expect([...GROUPS_IN_COMMON_TOPICS].sort()).toEqual(
      ["conversations_changed", "participants_changed"].sort(),
    );
  });
});
