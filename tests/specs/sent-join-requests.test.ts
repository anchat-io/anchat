/**
 * A join request this account made to a public group is not listed on the
 * Requests screen: it cannot be taken back (it stays until an admin approves or
 * rejects it), so a row there could stay for good. Its state lives where it was
 * asked: the public groups list and the group's page say "Request sent".
 *
 *   1. THE OPEN REQUEST, on REAL SQLite with the real schema: the predicate of an
 *      open join request reads the account's own participant row, the one the
 *      public groups list reads, so the two cannot disagree. An approved,
 *      rejected or closed request is not open; other people's requests and
 *      invitations never are this account's.
 *   2. HELD AS SOURCE (the screens cannot be rendered in this suite): no screen
 *      offers to take a join request back or lists one the account made; the
 *      waiting button is the same quiet outline on the list and the page; a
 *      message request keeps its Cancel.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  ConversationParticipantRepository,
  OPEN_JOIN_REQUEST_SQL,
} from "@/data/repositories/ParticipantRoomRepositories";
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

/** The account's open join requests, under the production predicate. */
const listed = async (userId = ME) =>
  (
    await db.getAll<{ conversation_id: string }>(
      `SELECT conversation_id FROM conversation_participants
        WHERE user_id = ? AND ${OPEN_JOIN_REQUEST_SQL} ORDER BY conversation_id`,
      [userId],
    )
  ).map(r => r.conversation_id);

const setRow = (conv: string, user: string, set: string) =>
  db.raw
    .prepare(
      `UPDATE conversation_participants SET ${set} WHERE conversation_id = ? AND user_id = ?`,
    )
    .run(conv, user);

describe("an open join request, as the public groups list reads it", () => {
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

  it("drops a request the server closed (a ban, a deleted group, an older device's cancel)", async () => {
    group("g1");
    row("g1", ME);
    setRow("g1", ME, `left_at = '${LATER}'`);
    // MUTATION: `left_at IS NULL` dropped — the closed request stays listed.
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
    // MUTATION: `requested_by = user_id` dropped — the invitation counts as a request this account made.
    expect(await listed()).toEqual([]);
  });

  it("agrees with the public groups list's read of the same row, state by state", async () => {
    // The public groups list reads `participantRepo.find(group, me)` and shows
    // "Request sent" for a PENDING row that is not left; for a request this
    // account made, the open-request predicate holds the same groups.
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

describe("the screen and the hook, held as source", () => {
  const read = (rel: string) => readFileSync(join(__dirname, "../../src", rel), "utf8");

  it("no screen or hook takes a join request back", () => {
    // MUTATION: the withdraw back — a cancel and a request a second apart ring every admin again.
    expect(read("presentation/hooks/useJoinRequest.ts")).not.toMatch(/cancelRequestToJoin/);
    expect(read("presentation/hooks/useMessageRequests.ts")).not.toMatch(/withdrawJoinRequest/);
    expect(() => read("core/use-cases/groups/withdrawJoinRequest.ts")).toThrow();
    expect(read("features/chats/components/PublicGroupsModal.tsx")).not.toMatch(/onCancelRequest/);
    expect(read("app/g/[slug].tsx")).not.toMatch(/handleCancelRequest/);
    // The hook that asks queues no self remove: a withdrawal is gone.
    expect(read("presentation/hooks/useJoinRequest.ts")).not.toMatch(/cancel-join/);
  });

  it("while a request waits, its button is a state that says so and cannot be pressed", () => {
    const link = read("app/g/[slug].tsx");
    // MUTATION: pressable while pending — a second tap sends nothing and alerts "already pending".
    expect(link).toMatch(/disabled=\{isPending && !locked\}/);
    expect(link).toContain('isPending ? "Request sent" : "Request to Join"');
    const list = read("features/chats/components/PublicGroupsModal.tsx");
    expect(list).toContain('buttonLabel = "Request sent";');
    // The app press primitive carries the prop, so the wait is dimmed as on the page.
    expect(list).toMatch(/<Pressable[^>]*?disabled=\{membership === "PENDING"\}/);
    expect(list).toMatch(/if \(membership === "PENDING"\) return;/);
  });

  it("the hook holds no join request the account made: Sent is the message requests only", () => {
    const hook = read("presentation/hooks/useMessageRequests.ts");
    // MUTATION: the own join requests read back — a row nobody can take back stays for good.
    expect(hook).not.toMatch(
      /OWN_JOIN_REQUESTS_SQL|sentJoinRequests|SentJoinRequest|PARTICIPANTS_CHANGED/,
    );
    expect(hook).toContain("pendingSentCount: pendingSentRequests.length,");
    expect(() => read("data/sql/ownJoinRequests.ts")).toThrow();
    expect(hook).toMatch(
      /totalPendingCount:\s*pendingDirectRequests\.length \+ pendingGroupRequests\.length \+ incomingJoinRequests\.length,/,
    );
  });

  it("the Requests screen draws no join request the account made", () => {
    const screen = read("features/chats/screens/MessageRequestsScreen.tsx");
    expect(screen).not.toContain("sentJoinRequests");
    expect(screen).not.toContain("isGroup");
    expect(screen).not.toContain("Cancel your request to join");
    const card = read("features/chats/components/SentRequestCard/SentRequestCard.tsx");
    expect(card).not.toContain("Waiting for approval");
    expect(card).not.toContain("isGroup");
  });

  it("the list's waiting button is the page's: outline, theme text, dimmed by the disabled press", () => {
    const list = read("features/chats/components/PublicGroupsModal.tsx");
    const link = read("app/g/[slug].tsx");
    // MUTATION: the orange tint back — the two doors into a group draw the wait apart.
    expect(list).not.toMatch(/FF9500/);
    expect(list).toContain('membership === "PENDING" && styles.pendingButton');
    // The dim is the app press primitive's disabled opacity, the page's own.
    expect(list).toMatch(/import \{[^}]*\bPressable\b[^}]*\} from "@\/ui\/motion";/);
    const outline =
      /pendingButton: \{[^}]*backgroundColor: "transparent",\s*borderWidth: 1,\s*borderColor: theme\.colors\.border,/;
    expect(list).toMatch(outline);
    expect(link).toMatch(outline);
  });

  it("Open is the secondary button; Request to Join keeps the primary", () => {
    const list = read("features/chats/components/PublicGroupsModal.tsx");
    // MUTATION: Open drawn cyan — a member's row reads like a request.
    expect(list).toContain('membership === "ACTIVE" && styles.openButton');
    expect(list).toMatch(
      /openButton: \{\s*backgroundColor: theme\.colors\.surface,\s*borderWidth: 1,\s*borderColor: theme\.colors\.border,/,
    );
    expect(list).toMatch(/actionButton: \{[^}]*backgroundColor: theme\.colors\.primary,/);
  });

  it("a message request keeps its Cancel", () => {
    const screen = read("features/chats/screens/MessageRequestsScreen.tsx");
    // MUTATION: the message request's Cancel removed with the group's.
    expect(screen).toContain("Cancel your message request to ${recipientName}?");
    expect(read("presentation/hooks/useMessageRequests.ts")).toContain("cancelSentRequest");
  });
});

describe("a group the account was in before, left, and asked to join again", () => {
  // The public groups list draws the group from `discovery.search-groups`; the
  // request lays that same card on the local row (useJoinRequest), and the
  // request's own screens read it there. Leaving the group arms the erase of its local copy;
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

  /** The group's public card on this device. */
  const card = () =>
    db.get<{ name: string | null; avatar_url: string | null }>(
      `SELECT name, public_avatar_cid AS avatar_url FROM conversations
        WHERE conversation_id = 'g-left'`,
    );

  it("asked again after the erase ran: the request lays the group's public card", async () => {
    wasMember();
    await left();
    expect((await erase()).wiped).toBe(1);
    await askAgain();
    expect(await card()).toEqual({ name: "Climbers", avatar_url: "bafy-climbers" });
  });

  it("asked again before the erase ran: the group's public card is kept", async () => {
    wasMember();
    await left();
    await askAgain();
    expect((await erase()).wiped).toBe(1);
    // MUTATION: the erase clears the public card under an open request — the group has no name.
    expect(await card()).toEqual({ name: "Climbers", avatar_url: "bafy-climbers" });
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
  });
});
