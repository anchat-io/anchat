/**
 * A join request this account made to a public group is listed under Sent on the
 * Requests screen, beside the message requests it sent, until an admin answers it
 * or the account withdraws it.
 *
 *   1. THE LIST, on REAL SQLite with the real schema: `OWN_JOIN_REQUESTS_SQL`
 *      reads the account's own participant row, the one the public groups list
 *      reads, so the two cannot disagree. An approved, rejected or withdrawn
 *      request is gone; other people's requests and invitations never show.
 *   2. WITHDRAW: the public groups list's cancel and the Requests screen's
 *      Withdraw are one write (`withdrawJoinRequestWithin`): the row marked left
 *      and a self `participant.remove` queued. From the Requests screen it is
 *      written only while the request is still open, so a tap that lands after
 *      an approval never leaves the group.
 *   3. HELD AS SOURCE (the screen cannot be rendered in this suite): the Sent
 *      section draws the rows with the group's name, "Waiting for approval" and
 *      a "Cancel Request" asked first.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { OWN_JOIN_REQUESTS_SQL } from "@/data/sql/ownJoinRequests";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import {
  withdrawJoinRequestWithin,
  withdrawOpenJoinRequestWithin,
} from "@/core/use-cases/groups/withdrawJoinRequest";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { GroupDepartureOwedRepository } from "@/data/repositories/GroupDepartureOwedRepository";
import { isConversationClosed } from "@/data/repositories/conversationWipes";
import { applyParticipantRemoved } from "@/infrastructure/sync/applyHandlers/groupsRooms";
import { drainConversationWipes } from "@/core/use-cases/conversations/wipeConversation";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const NOW = "2026-12-01T10:00:00.000Z";
const LATER = "2026-12-01T10:05:00.000Z";
const ME = "user-me";
const OTHER = "user-other";
const OWNER = "user-owner";

let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
});
afterEach(() => db.close());

function group(
  id: string,
  over: { name?: string; avatar?: string | null; publicAvatar?: string | null } = {},
) {
  db.raw
    .prepare(
      `INSERT INTO conversations
         (conversation_id, conversation_type, created_by, created_at, updated_at, is_public, name, avatar_url, public_avatar_cid)
       VALUES (?, 'GROUP', ?, ?, ?, 1, ?, ?, ?)`,
    )
    .run(
      id,
      OWNER,
      NOW,
      NOW,
      over.name ?? `Group ${id}`,
      over.avatar ?? null,
      over.publicAvatar ?? null,
    );
}

function row(
  conv: string,
  user: string,
  over: Partial<{
    role: string;
    acceptance_status: string;
    requested_by: string | null;
    invited_by: string | null;
    left_at: string | null;
  }> = {},
) {
  const r = {
    role: "MEMBER",
    acceptance_status: "PENDING",
    requested_by: user,
    invited_by: null,
    left_at: null,
    ...over,
  };
  db.raw
    .prepare(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, left_at, invited_by, requested_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `${conv}:${user}`,
      conv,
      user,
      r.role,
      r.acceptance_status,
      NOW,
      r.left_at,
      r.invited_by,
      r.requested_by,
    );
}

const listed = async (userId = ME) =>
  (await db.getAll<{ conversation_id: string }>(OWN_JOIN_REQUESTS_SQL, [userId])).map(
    r => r.conversation_id,
  );

const setRow = (conv: string, user: string, set: string) =>
  db.raw
    .prepare(
      `UPDATE conversation_participants SET ${set} WHERE conversation_id = ? AND user_id = ?`,
    )
    .run(conv, user);

function recorder() {
  const queued: Array<{ op: string; payload: unknown }> = [];
  return {
    queued,
    deps: {
      participantRepo: new ConversationParticipantRepository(db as never),
      outbox: {
        enqueue: async (_tx: unknown, op: { op: string; payload: unknown }) => {
          queued.push({ op: op.op, payload: op.payload });
          return { outbox_id: `ob-${queued.length}` };
        },
      },
    },
  };
}

describe("the Sent list's join requests", () => {
  it("lists the account's own pending join request, with the group's name and avatar", async () => {
    group("g1", { name: "Hikers", avatar: "ipfs://private", publicAvatar: "bafy-public" });
    row("g1", ME);

    const rows = await db.getAll<Record<string, unknown>>(OWN_JOIN_REQUESTS_SQL, [ME]);
    // MUTATION: the read dropped from the hook, or the predicate narrowed — the row is missing.
    expect(rows).toEqual([
      {
        conversation_id: "g1",
        name: "Hikers",
        // The public avatar first, as the public groups list draws it.
        avatar_url: "bafy-public",
        requested_at: NOW,
      },
    ]);
  });

  it("falls back to the group's own avatar when it has no public one", async () => {
    group("g1", { avatar: "ipfs://own", publicAvatar: "" });
    row("g1", ME);
    const [r] = await db.getAll<{ avatar_url: string }>(OWN_JOIN_REQUESTS_SQL, [ME]);
    expect(r.avatar_url).toBe("ipfs://own");
  });

  it("drops a request once it is approved", async () => {
    group("g1");
    row("g1", ME);
    expect(await listed()).toEqual(["g1"]);
    setRow("g1", ME, `acceptance_status = 'ACCEPTED'`);
    // MUTATION: `acceptance_status = 'PENDING'` dropped — a member still "waits for approval".
    expect(await listed()).toEqual([]);
  });

  it("drops a request once it is rejected", async () => {
    group("g1");
    row("g1", ME);
    // A rejection lays the row DECLINED and left.
    setRow("g1", ME, `acceptance_status = 'DECLINED', left_at = '${LATER}'`);
    expect(await listed()).toEqual([]);
  });

  it("drops a request that is DECLINED even before its left mark arrives", async () => {
    group("g1");
    row("g1", ME);
    setRow("g1", ME, `acceptance_status = 'DECLINED'`);
    expect(await listed()).toEqual([]);
  });

  it("drops a request once it is withdrawn", async () => {
    group("g1");
    row("g1", ME);
    const { deps } = recorder();
    await withdrawJoinRequestWithin(
      db.tx() as never,
      { conversationId: "g1", userId: ME, at: LATER },
      deps as never,
    );
    // MUTATION: `left_at IS NULL` dropped — the withdrawn request stays listed.
    expect(await listed()).toEqual([]);
  });

  it("never lists another account's request, even to the group's admin", async () => {
    group("g1");
    row("g1", ME, { role: "OWNER", acceptance_status: "ACCEPTED", requested_by: null });
    row("g1", OTHER);
    // MUTATION: `user_id = ?` dropped — the admin sees someone else's request as their own.
    expect(await listed()).toEqual([]);
    // It is that account's own request, listed on its phone.
    expect(await listed(OTHER)).toEqual(["g1"]);
  });

  it("never lists an invitation: that waits for the account's answer, not an admin's", async () => {
    group("g1");
    row("g1", ME, { requested_by: null, invited_by: OWNER });
    // MUTATION: `requested_by = user_id` dropped — the invitation shows under Sent too.
    expect(await listed()).toEqual([]);
  });

  it("never lists a deleted group", async () => {
    group("g1");
    row("g1", ME);
    db.raw
      .prepare(`UPDATE conversations SET deleted_at = ? WHERE conversation_id = 'g1'`)
      .run(LATER);
    expect(await listed()).toEqual([]);
  });

  it("agrees with the public groups list's read of the same row, state by state", async () => {
    // The public groups list reads `participantRepo.find(group, me)` and offers
    // "Cancel request" for a PENDING row that is not left; for a request this
    // account made, the Sent list holds the same groups.
    const states: Array<[string, Parameters<typeof row>[2]]> = [
      ["open", {}],
      ["approved", { acceptance_status: "ACCEPTED" }],
      ["rejected", { acceptance_status: "DECLINED", left_at: LATER }],
      ["withdrawn", { left_at: LATER }],
    ];
    const repo = new ConversationParticipantRepository(db as never);
    for (const [id, over] of states) {
      group(id);
      row(id, ME, over);
    }
    const publicListPending: string[] = [];
    for (const [id] of states) {
      const r = await repo.find(id, ME);
      if (r && !r.left_at && r.acceptance_status === "PENDING") publicListPending.push(id);
    }
    expect(publicListPending).toEqual(["open"]);
    expect(await listed()).toEqual(publicListPending);
  });
});

describe("withdrawing from the Requests screen", () => {
  it("marks the row left and queues the same self remove as the public groups list", async () => {
    group("g1");
    row("g1", ME);
    const { deps, queued } = recorder();
    const done = await withdrawOpenJoinRequestWithin(
      db.tx() as never,
      { conversationId: "g1", userId: ME, at: LATER },
      deps as never,
    );
    expect(done).toBe(true);
    expect(queued).toEqual([
      {
        op: "participant.remove",
        payload: { conversation_id: "g1", target_user_id: ME, removed_at: LATER },
      },
    ]);
    expect(await listed()).toEqual([]);
    // The hook re-reads on this.
    expect(db.emitted.map(e => e.topic)).toContain("conversations_changed");
  });

  it("writes nothing when the request was approved before the tap: the account stays a member", async () => {
    group("g1");
    row("g1", ME, { acceptance_status: "ACCEPTED" });
    const { deps, queued } = recorder();
    const done = await withdrawOpenJoinRequestWithin(
      db.tx() as never,
      { conversationId: "g1", userId: ME, at: LATER },
      deps as never,
    );
    // MUTATION: the open-request guard dropped — a late tap removes a new member.
    expect(done).toBe(false);
    expect(queued).toEqual([]);
    const r = await new ConversationParticipantRepository(db as never).find("g1", ME);
    expect(r?.left_at).toBeNull();
  });

  it("writes nothing for an invitation (that is declined, not withdrawn)", async () => {
    group("g1");
    row("g1", ME, { requested_by: null, invited_by: OWNER });
    const { deps, queued } = recorder();
    expect(
      await withdrawOpenJoinRequestWithin(
        db.tx() as never,
        { conversationId: "g1", userId: ME, at: LATER },
        deps as never,
      ),
    ).toBe(false);
    expect(queued).toEqual([]);
  });
});

describe("the screen and the hook, held as source", () => {
  const read = (rel: string) => readFileSync(join(__dirname, "../../src", rel), "utf8");

  it("the public groups list's cancel and the screen's withdraw are one write", () => {
    // MUTATION: a second copy of the cancel — the two drift apart.
    expect(read("presentation/hooks/useJoinRequest.ts")).toContain("withdrawJoinRequestWithin(");
    expect(read("presentation/hooks/useMessageRequests.ts")).toContain(
      "withdrawOpenJoinRequestWithin(",
    );
  });

  it("the hook reads the list from the shared query and counts it in Sent, not in the badge", () => {
    const hook = read("presentation/hooks/useMessageRequests.ts");
    expect(hook).toContain("OWN_JOIN_REQUESTS_SQL");
    expect(hook).toContain(
      "pendingSentCount: pendingSentRequests.length + sentJoinRequests.length",
    );
    expect(hook).toMatch(
      /totalPendingCount:\s*pendingDirectRequests\.length \+ pendingGroupRequests\.length \+ incomingJoinRequests\.length,/,
    );
  });

  it("the Sent section draws each with the group's name, a group avatar and a Cancel Request asked first", () => {
    const screen = read("features/chats/screens/MessageRequestsScreen.tsx");
    expect(screen).toContain("sentJoinRequests.map(");
    expect(screen).toMatch(
      /recipientName=\{groupName\}[\s\S]*?avatarUrl=\{request\.group_avatar_url\}[\s\S]*?isGroup/,
    );
    expect(screen).toContain("Cancel your request to join ${groupName}?");
    const card = read("features/chats/components/SentRequestCard/SentRequestCard.tsx");
    expect(card).toContain('isGroup ? "Waiting for approval" : "Waiting for response"');
    expect(card).toContain("Cancel Request");
  });
});

describe("a group the account was in before, left, and asked to join again", () => {
  // The public groups list draws the group from `discovery.search-groups`; the
  // request lays that same card on the local row (useJoinRequest), and the Sent
  // list reads it there. Leaving the group arms the erase of its local copy;
  // when the request is written before that erase runs, the erase must not take
  // the card the request just laid.
  const CARD = {
    conversation_id: "g-left",
    conversation_type: "GROUP",
    name: "Climbers",
    description: "d",
    public_description: "pd",
    avatar_url: null,
    public_avatar_cid: "bafy-climbers",
    is_public: 1,
    crypto_model: "archive",
    join_allowed_tiers: "",
    slug: "climbers",
    status: "ACTIVE",
    created_by: OWNER,
    created_at: NOW,
    updated_at: NOW,
    last_message_at: null,
  };

  function wasMember() {
    db.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, name, description, public_avatar_cid, slug, is_public, created_by, created_at, updated_at, last_message_at, background_id, avatar_encryption_key, server_seq)
         VALUES ('g-left', 'GROUP', 'Climbers', 'd', 'bafy-climbers', 'climbers', 1, ?, ?, ?, ?, 'bg-1', 'k-1', 3)`,
      )
      .run(OWNER, NOW, NOW, NOW);
    db.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at, server_seq)
         VALUES ('g-left:me', 'g-left', ?, 'ACCEPTED', ?, 4)`,
      )
      .run(ME, NOW);
  }

  /** The server's word that this account left: the membership closed, the erase armed. */
  const left = () =>
    db.runInTransaction(tx =>
      applyParticipantRemoved({
        participantRepo: new ConversationParticipantRepository(db as never),
        departureOwed: new GroupDepartureOwedRepository(db as never),
        selfUserId: () => ME,
        noteMembershipEnded: () => undefined,
      } as never)(
        { conversation_id: "g-left", user_id: ME, left_at: NOW, server_seq: 5 },
        tx as never,
        { topic: `user/${ME}/feed`, seq: 5, type: "participant.removed-self" } as never,
      ),
    );

  /** The rows `useJoinRequest.requestToJoinGroup` writes, with the discovery card. */
  const askAgain = () =>
    db.runInTransaction(async tx => {
      if (await isConversationClosed(tx as never, "g-left")) {
        await new ConversationRepository(db as never).upsertFromSync(CARD as never, tx as never);
      }
      await new ConversationParticipantRepository(db as never).insertLocal(
        {
          participant_id: "g-left:me",
          conversation_id: "g-left",
          user_id: ME,
          role: "MEMBER",
          acceptance_status: "PENDING",
          joined_at: LATER,
          left_at: null,
          invited_by: null,
          requested_by: ME,
          last_read_at: null,
        },
        tx as never,
      );
    });

  const erase = () =>
    drainConversationWipes({
      db: db as never,
      outbox: new OutboxRepository(db as never, ME),
      filesOf: () => ({
        blob: { paths: [], cacheKeys: [] },
        message: { paths: [], cacheKeys: [] },
        refused: 0,
      }),
      mediaAccount: () => ME,
      removeFile: async () => undefined,
      forgetCacheKeys: async () => undefined,
      unsubscribe: () => undefined,
      forgetFromMemory: () => undefined,
      dismissNotifications: async () => undefined,
    } as never);

  const sent = () =>
    db.getAll<{ conversation_id: string; name: string | null; avatar_url: string | null }>(
      OWN_JOIN_REQUESTS_SQL,
      [ME],
    );

  it("asked again after the erase ran: the request lays the card and Sent shows its name", async () => {
    wasMember();
    await left();
    expect((await erase()).wiped).toBe(1);
    await askAgain();
    expect(await sent()).toEqual([
      expect.objectContaining({ name: "Climbers", avatar_url: "bafy-climbers" }),
    ]);
  });

  it("asked again before the erase ran: Sent still shows the group's name and avatar", async () => {
    wasMember();
    await left();
    await askAgain();
    expect((await erase()).wiped).toBe(1);
    // MUTATION: the erase clears the public card under an open request — Sent says "Group".
    expect(await sent()).toEqual([
      expect.objectContaining({ name: "Climbers", avatar_url: "bafy-climbers" }),
    ]);
    // What only a member holds is erased as before.
    const row = await db.get<Record<string, unknown>>(
      `SELECT background_id, avatar_encryption_key, last_message_at
         FROM conversations WHERE conversation_id = 'g-left'`,
    );
    expect(row).toEqual({
      background_id: null,
      avatar_encryption_key: null,
      last_message_at: null,
    });
  });

  it("left and not asking again: the erase clears the name as before", async () => {
    wasMember();
    await left();
    await erase();
    const row = await db.get<{ name: string | null; slug: string | null }>(
      `SELECT name, slug FROM conversations WHERE conversation_id = 'g-left'`,
    );
    expect(row).toEqual({ name: null, slug: null });
    expect(await sent()).toEqual([]);
  });
});
