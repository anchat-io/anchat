/**
 * The group rules, held on the client the way the server holds them.
 *
 * - A group's type, its end and its size are not edited. The client's
 *   allowlist does not carry `is_public`, `status` or `max_participants`, and a
 *   caller that names one is told, not dropped quietly (the server refuses each
 *   by name: serverless/conversation-update). `join_allowed_tiers` stays an
 *   editable column here; the owner-only rule is the server's and the screen's.
 * - Promote and demote are the OWNER's alone (participant-promote/-demote):
 *   changeMemberRole refuses an admin before it writes a role or queues a row.
 * - An admission past the cap is refused before anything is written
 *   (`assertGroupHasRoomFor`), by the rule participant-add applies.
 *
 * RULE FOR THIS FILE: every case traces to those decisions.
 */
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: "admin-1" }) },
}));

import { updateConversation } from "@/core/use-cases/conversations/updateConversation";
import { changeMemberRole } from "@/core/use-cases/groups";
import { assertGroupHasRoomFor } from "@/core/use-cases/groups/memberCap";
import {
  ConversationParticipantRepository,
  GroupRoomRepository,
} from "@/data/repositories/ParticipantRoomRepositories";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { canChangeMemberRoles } from "@/domain/group/owner";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const CONV = "conv-1";
let f: LocalDbFixture;

beforeEach(async () => {
  f = await makeLocalDb();
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, is_public, slug, crypto_model)
       VALUES (?, 'GROUP', 'ACTIVE', 'owner', 't', 't', 0, NULL, 'archive')`,
    )
    .run(CONV);
  seed("owner", "OWNER");
  seed("admin-1", "ADMIN");
  seed("member", "MEMBER");
});
afterEach(async () => {
  await f.close();
});

const seed = (user: string, role: string, status = "ACCEPTED", left: string | null = null) =>
  f.raw
    .prepare(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status, server_seq)
       VALUES (?, ?, ?, ?, 't', ?, ?, 1)`,
    )
    .run(`${CONV}:${user}`, CONV, user, role, left, status);

const deps = (as: string) =>
  ({
    db: f.db,
    conversationRepo: new ConversationRepository(f.db as never),
    participantRepo: new ConversationParticipantRepository(f.db as never),
    roomRepo: new GroupRoomRepository(f.db as never),
    outbox: new OutboxRepository(f.db as never, as),
  }) as never;

const outboxOps = () =>
  (f.raw.prepare(`SELECT op FROM outbox ORDER BY rowid`).all() as { op: string }[]).map(r => r.op);
const roleOf = (user: string) =>
  (
    f.raw
      .prepare(
        `SELECT role FROM conversation_participants WHERE conversation_id = ? AND user_id = ?`,
      )
      .get(CONV, user) as { role: string }
  ).role;

describe("what an edit never carries", () => {
  const edit = (updates: Record<string, unknown>) =>
    updateConversation({ conversationId: CONV, updates }, {
      db: f.db,
      conversationRepo: new ConversationRepository(f.db as never),
      outbox: new OutboxRepository(f.db as never, "owner"),
    } as never);

  it.each(["is_public", "status", "max_participants"])(
    "%s is refused by name, alone or beside a legitimate change, and nothing is written or queued",
    async column => {
      // MUTATION: the column back in EDITABLE / the refusal removed — the patch
      // lands without it, or with it, and the server refuses it later.
      await expect(edit({ [column]: 1 })).rejects.toThrow(column);
      await expect(edit({ name: "New", [column]: 1 })).rejects.toThrow(column);
      expect(outboxOps()).toEqual([]);
      expect(
        (f.raw.prepare(`SELECT name FROM conversations`).get() as { name: string | null }).name,
      ).toBeNull();
    },
  );

  it("an undefined value is 'not provided', as before, and does not trip the refusal", async () => {
    await expect(edit({ name: "New", is_public: undefined })).resolves.toMatchObject({
      changes: { name: "New" },
    });
    expect(outboxOps()).toEqual(["conversation.update"]);
  });

  it("the owner's join list and the ordinary columns are still edited", async () => {
    const r = await edit({ join_allowed_tiers: "VIP", slug: "a-link" });
    expect(r?.changes).toEqual({ join_allowed_tiers: "VIP", slug: "a-link" });
  });
});

describe("a public group's photo is one photo on every surface", () => {
  const edit = (updates: Record<string, unknown>) =>
    updateConversation({ conversationId: CONV, updates }, {
      db: f.db,
      conversationRepo: new ConversationRepository(f.db as never),
      outbox: new OutboxRepository(f.db as never, "owner"),
    } as never);
  const makePublicWithPhoto = () =>
    f.raw
      .prepare(
        `UPDATE conversations SET is_public = 1, avatar_url = 'QmOld', public_avatar_cid = 'QmOld' WHERE conversation_id = ?`,
      )
      .run(CONV);
  const row = () =>
    f.raw
      .prepare(`SELECT avatar_url, public_avatar_cid FROM conversations WHERE conversation_id = ?`)
      .get(CONV) as { avatar_url: string | null; public_avatar_cid: string | null };

  it("removing the photo clears the public copy too, locally and in the queued change", async () => {
    makePublicWithPhoto();
    // MUTATION: the avatar mirror dropped — the list keeps the removed photo.
    const r = await edit({ avatar_url: null });
    expect(r?.changes).toEqual({ avatar_url: null, public_avatar_cid: null });
    expect(row()).toEqual({ avatar_url: null, public_avatar_cid: null });
  });

  it("a new photo is mirrored when the caller names only avatar_url; one it names itself is kept", async () => {
    makePublicWithPhoto();
    expect((await edit({ avatar_url: "QmNew" }))?.changes).toEqual({
      avatar_url: "QmNew",
      public_avatar_cid: "QmNew",
    });
    expect(
      (await edit({ avatar_url: "ipfs://QmNew2", public_avatar_cid: "QmNew2" }))?.changes,
    ).toEqual({ avatar_url: "ipfs://QmNew2", public_avatar_cid: "QmNew2" });
  });

  it("a group that is not public gets no public copy", async () => {
    // MUTATION: the is_public check dropped.
    expect((await edit({ avatar_url: null }))?.changes).toEqual({ avatar_url: null });
  });
});

describe("promote and demote are the owner's alone", () => {
  const change = (as: string, target: string, newRole: "ADMIN" | "MEMBER") =>
    changeMemberRole(
      { conversationId: CONV, adminUserId: as, targetUserId: target, newRole },
      deps(as),
    );

  it("an ADMIN is refused before any role is written or row queued", async () => {
    // MUTATION: isAdminOrOwner back in changeMemberRole — the admin promotes
    // locally, the server answers AUTH_FORBIDDEN, and the screen said "Success".
    await expect(change("admin-1", "member", "ADMIN")).rejects.toMatchObject({
      code: "NOT_ALLOWED",
    });
    await expect(change("admin-1", "admin-1", "MEMBER")).rejects.toMatchObject({
      code: "NOT_ALLOWED",
    });
    expect(roleOf("member")).toBe("MEMBER");
    expect(outboxOps()).toEqual([]);
  });

  it("the OWNER promotes and demotes: the role is written and the op queued", async () => {
    await change("owner", "member", "ADMIN");
    expect(roleOf("member")).toBe("ADMIN");
    await change("owner", "member", "MEMBER");
    expect(roleOf("member")).toBe("MEMBER");
    expect(outboxOps()).toEqual(["participant.promote", "participant.demote"]);
  });

  it("the owner is named by created_by, not by the row's role", async () => {
    // A stale OWNER row on an admin, and the owner's own row gone stale as MEMBER.
    f.raw
      .prepare(`UPDATE conversation_participants SET role = 'OWNER' WHERE user_id = 'admin-1'`)
      .run();
    f.raw
      .prepare(`UPDATE conversation_participants SET role = 'MEMBER' WHERE user_id = 'owner'`)
      .run();

    // MUTATION: the rule read off the participant row.
    await expect(change("admin-1", "member", "ADMIN")).rejects.toMatchObject({
      code: "NOT_ALLOWED",
    });
    await expect(change("owner", "member", "ADMIN")).resolves.toBeUndefined();
  });

  it("canChangeMemberRoles: the owner of a GROUP only", () => {
    const group = { conversation_type: "GROUP", created_by: "owner" };
    expect(canChangeMemberRoles(group, "owner")).toBe(true);
    expect(canChangeMemberRoles(group, "admin-1")).toBe(false);
    expect(
      canChangeMemberRoles({ conversation_type: "CHANNEL", created_by: "owner" }, "owner"),
    ).toBe(false);
    expect(canChangeMemberRoles(null, "owner")).toBe(false);
  });
});

describe("an admission past the cap is refused before it is written", () => {
  const add = (ids: string[], ownerTier: "FREE" | "PREMIUM" | null) =>
    assertGroupHasRoomFor(
      { conversationId: CONV, userIds: ids, ownerTier },
      { participantRepo: new ConversationParticipantRepository(f.db as never) },
    );

  beforeEach(() => {
    // owner, admin-1, member + two more = 5 seated (the Free cap).
    seed("m4", "MEMBER");
    seed("m5", "MEMBER");
  });

  it("a Free owner's full group refuses one more, with the cap's own code", async () => {
    // MUTATION: the check dropped, or run only against the server.
    await expect(add(["new-1"], "FREE")).rejects.toMatchObject({ code: "TIER_GATE_MEMBER_CAP" });
  });

  it("counts the seats of the batch, a re-invite of a current member takes none, a duplicate counts once", async () => {
    seed("pending-1", "MEMBER", "PENDING"); // present, not seated
    await expect(add(["member", "pending-1"], "FREE")).resolves.toBeUndefined();
    await expect(add(["new-1", "new-1"], "FREE")).rejects.toMatchObject({
      code: "TIER_GATE_MEMBER_CAP",
    });
  });

  it("counts a member who left as a new seat, and does not count them as seated", async () => {
    f.raw.prepare(`UPDATE conversation_participants SET left_at = 't' WHERE user_id = 'm5'`).run();
    await expect(add(["new-1"], "FREE")).resolves.toBeUndefined(); // 4 seated + 1
    await expect(add(["m5"], "FREE")).resolves.toBeUndefined(); // rejoining takes the free seat
    // MUTATION: a row that left counted as present — its seat taken twice over.
    await expect(add(["m5", "new-1"], "FREE")).rejects.toMatchObject({
      code: "TIER_GATE_MEMBER_CAP",
    });
    await expect(add(["new-1", "new-2"], "FREE")).rejects.toMatchObject({
      code: "TIER_GATE_MEMBER_CAP",
    });
  });

  it("a paid owner's group has no cap of its plan's", async () => {
    await expect(add(["a", "b", "c"], "PREMIUM")).resolves.toBeUndefined();
  });

  it("an owner whose plan this device does not know is not taken for Free: the server decides", async () => {
    // MUTATION: null read as FREE.
    await expect(add(["a", "b", "c"], null)).resolves.toBeUndefined();
  });

  // A public group holds up to 1024 accepted members,
  // whatever the plan — the server's group_max_members, named apart.
  describe("a public group's ceiling", () => {
    /** Accepted members until the group holds `n` (five are seeded). */
    const fillTo = (n: number) =>
      f.raw.exec(`WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ${n - 5})
        INSERT INTO conversation_participants
          (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, server_seq)
        SELECT '${CONV}:F' || i, '${CONV}', 'F' || i, 'MEMBER', 't', 'ACCEPTED', 1 FROM k`);

    it("1022 seated and two new fit; 1023 and two do not, with the ceiling's own code and number", async () => {
      fillTo(1022);
      await expect(add(["a", "b"], "PREMIUM")).resolves.toBeUndefined();
      seed("one-more", "MEMBER"); // 1023 seated
      // MUTATION: the ceiling dropped, or said as the plan's cap (an upgrade offered for it).
      await expect(add(["a", "b"], "PREMIUM")).rejects.toMatchObject({
        code: "GROUP_MAX_MEMBERS_REACHED",
        limit: 1024,
      });
    });

    it("holds when this device does not know the owner's plan: the ceiling needs none", async () => {
      fillTo(1024);
      // MUTATION: the early return on an unknown plan kept before the ceiling.
      await expect(add(["a"], null)).rejects.toMatchObject({ code: "GROUP_MAX_MEMBERS_REACHED" });
    });
  });
});
