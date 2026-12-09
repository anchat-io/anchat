/**
 * Leaving a conversation wipes it from the device, through the real apply
 * handler, the real arming and the real erase, on real SQLite.
 *
 * What has to hold:
 *   - the erase is armed only by the server's word, and only when it landed: a
 *     replayed old removal after a re-invite erases nothing;
 *   - a second leave after a re-join erases the second stay too, though the tap
 *     already wrote `left_at`; and until the server confirms it, what arrives
 *     is still stored (a refused leave loses nothing);
 *   - a re-invite (before the erase, or while its files go) keeps the
 *     membership that began, and still erases what the ended one held;
 *   - a blob another conversation also holds is left to it;
 *   - neither backfill writer stores (or opens) anything for an erased one;
 *   - every row of the conversation goes, its files first; the conversation
 *     row stays as a tombstone, and the rooms of a group go with it;
 *   - a file that cannot be deleted leaves the erase armed and the rows there;
 *   - a late replay stores nothing; a re-invite opens it again;
 *   - a DM whose other side vanished is erased once, not on every boot.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { encodeGroupPayload } from "@/data/crypto/v2/groupEnvelope";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { GroupDepartureOwedRepository } from "@/data/repositories/GroupDepartureOwedRepository";
import { senderKeyReconcileGate } from "@/infrastructure/sync/senderKeyReconcileGate";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import {
  ConversationParticipantRepository,
  GroupRoomRepository,
} from "@/data/repositories/ParticipantRoomRepositories";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { ENDS_MEMBERSHIP_KEY } from "@/data/repositories/endsMembership";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import { OwnDeviceListedRepository } from "@/data/repositories/OwnDeviceListedRepository";
import { CallHistoryRepository } from "@/data/repositories/PendingTxCallHistoryRepositories";
import { applyParticipantRemoved } from "@/infrastructure/sync/applyHandlers/groupsRooms";
import { applyConversationOwnerChanged } from "@/infrastructure/sync/applyHandlers/conversations";
import { applyGroupBlocked } from "@/infrastructure/sync/applyHandlers/requestsBlocks";
import { BlockRepository } from "@/data/repositories/BlockRepository";
import { purgeUserLocally } from "@/infrastructure/sync/applyHandlers/account";
import { eraseDm } from "@/core/use-cases/dm/dmRelation";
import {
  CONVERSATION_WIPE_ARMED,
  MESSAGES_PURGED,
  armConversationWipe,
  isConversationClosed,
} from "@/data/repositories/conversationWipes";
import {
  drainConversationWipes,
  drainOwedNotificationDismissals,
  type WipeAttachmentRow,
} from "@/core/use-cases/conversations/wipeConversation";
import {
  drainOwedAvatarErases,
  drainOwedFileErases,
} from "@/core/use-cases/conversations/fileEraseOwed";

const ME = "me";
const T0 = "2026-10-02T10:00:00.000Z";
/** When a snapshot page was asked for, against `armed_at` (this run's clock). */
const ASKED_LATER = "2999-01-01T00:00:00.000Z";
const ASKED_EARLIER = "2000-01-01T00:00:00.000Z";

let f: LocalDbFixture;
let removed: string[];
let unsubscribed: string[];
/** The conversations whose posted notifications the drain took down, with their rows at the time. */
let dismissed: { id: string; rowsLeft: number }[];
/** The OS refuses every dismissal while set. */
let dismissRefused: boolean;
/** Every membership end a removal noted for the call stack. */
let membershipEnded: string[];

beforeEach(async () => {
  f = await makeLocalDb();
  removed = [];
  unsubscribed = [];
  dismissed = [];
  dismissRefused = false;
  membershipEnded = [];
});
afterEach(() => f.close());

function seedConversation(id: string, type: "GROUP" | "DIRECT" | "CHANNEL", members: string[]) {
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, name, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(id, type, `name-${id}`, members[0], T0, T0);
  for (const user of members) {
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at, server_seq)
         VALUES (?, ?, ?, ?, 1)`,
      )
      .run(`${id}:${user}`, id, user, T0);
  }
  const msg = `m-${id}`;
  f.raw
    .prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
       VALUES (?, ?, ?, 'x', ?)`,
    )
    .run(msg, id, members[members.length - 1], T0);
  f.raw
    .prepare(
      `INSERT INTO message_attachments (attachment_id, message_id, attachment_type, file_name, encrypted_file_url, client_local_path)
       VALUES (?, ?, 'IMAGE', 'a.jpg', ?, ?)`,
    )
    .run(`a-${id}`, msg, `ipfs://cid-${id}`, `own/${id}.jpg`);
  f.raw
    .prepare(
      `INSERT INTO message_reactions (reaction_id, message_id, user_id, emoji, created_at)
       VALUES (?, ?, ?, '👍', ?)`,
    )
    .run(`r-${id}`, msg, ME, T0);
  f.raw
    .prepare(
      `INSERT INTO sender_keys (conversation_id, sender_user_id, sender_device_id, epoch, sealed_state, updated_at)
       VALUES (?, ?, 'd1', 1, 'sealed', ?)`,
    )
    .run(id, members[members.length - 1], T0);
  f.raw
    .prepare(`INSERT INTO local_sync_state (topic, last_seq) VALUES (?, 9)`)
    .run(`conversation/${id}`);
}

function seedRoom(groupId: string, roomConv: string, members: string[]) {
  seedConversation(roomConv, "CHANNEL", members);
  f.raw
    .prepare(
      `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
       VALUES (?, ?, ?, 'room', ?, ?)`,
    )
    .run(`room-${roomConv}`, roomConv, groupId, members[0], T0);
}

const count = (sql: string, ...args: unknown[]) =>
  (f.raw.prepare(sql).get(...(args as never[])) as { n: number }).n;

const rowsOf = (id: string) =>
  count(`SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?`, id) +
  count(
    `SELECT COUNT(*) AS n FROM message_attachments WHERE message_id IN (SELECT message_id FROM messages WHERE conversation_id = ?) OR attachment_id = ?`,
    id,
    `a-${id}`,
  ) +
  count(`SELECT COUNT(*) AS n FROM message_reactions WHERE reaction_id = ?`, `r-${id}`) +
  count(`SELECT COUNT(*) AS n FROM sender_keys WHERE conversation_id = ?`, id) +
  count(`SELECT COUNT(*) AS n FROM local_sync_state WHERE topic = ?`, `conversation/${id}`);

function deps(overrides: Partial<Parameters<typeof drainConversationWipes>[0]> = {}) {
  return {
    db: f.db,
    outbox: new OutboxRepository(f.db as never, ME),
    filesOf: (row: WipeAttachmentRow) => ({
      blob: {
        paths: [
          `cache/${row.encrypted_file_url}`,
          ...(row.thumbnail_url ? [`cache/${row.thumbnail_url}`] : []),
        ],
        cacheKeys: [
          row.encrypted_file_url ?? "",
          ...(row.thumbnail_url ? [row.thumbnail_url] : []),
        ],
      },
      message: {
        paths: row.client_local_path ? [row.client_local_path] : [],
        cacheKeys: [],
      },
      refused: 0,
    }),
    mediaAccount: () => ME,
    removeFile: async (p: string) => void removed.push(p),
    forgetCacheKeys: async () => undefined,
    unsubscribe: (t: string) => void unsubscribed.push(t),
    forgetFromMemory: () => undefined,
    dismissNotifications: async (id: string) => {
      if (dismissRefused) throw new Error("the OS refused");
      dismissed.push({ id, rowsLeft: rowsOf(id) });
    },
    ...overrides,
  };
}

const reinvite = (conversationId: string, seq: number) =>
  f.raw
    .prepare(
      `UPDATE conversation_participants SET left_at = NULL, server_seq = ?
       WHERE conversation_id = ? AND user_id = ?`,
    )
    .run(seq, conversationId, ME);

/** The tap: `left_at` written before the server answers, no seq (markLeftLocal). */
const tapLeave = (conversationId: string) =>
  f.db.runInTransaction(tx =>
    new ConversationParticipantRepository(f.db as never).markLeftLocal(conversationId, ME, T0, tx),
  );

const liveMessage = (id: string, conversationId: string, seq: number) =>
  f.db.runInTransaction(tx =>
    new MessageRepository(f.db as never).upsertFromSync(
      {
        message_id: id,
        conversation_id: conversationId,
        sender_id: "bob",
        encrypted_content: "x",
        content_type: "TEXT",
        encryption_version: 3,
        sent_at: T0,
        server_seq: seq,
      } as never,
      tx,
    ),
  );

const hasMessage = (id: string) =>
  count(`SELECT COUNT(*) AS n FROM messages WHERE message_id = ?`, id) === 1;

const removal = (conversationId: string, userId: string, seq: number) =>
  f.db.runInTransaction(tx =>
    applyParticipantRemoved({
      participantRepo: new ConversationParticipantRepository(f.db as never),
      departureOwed: new GroupDepartureOwedRepository(f.db as never),
      selfUserId: () => ME,
      noteMembershipEnded: (c: string) => membershipEnded.push(c),
    } as never)(
      { conversation_id: conversationId, user_id: userId, left_at: T0, server_seq: seq },
      tx,
      { topic: `user/${ME}/feed`, seq, type: "participant.removed-self" } as never,
    ),
  );

it("removed from a group: everything of it and of its rooms goes, the tombstone stays", async () => {
  seedConversation("g1", "GROUP", [ME, "bob"]);
  seedRoom("g1", "r1", [ME, "bob"]);
  seedConversation("other", "GROUP", [ME, "bob"]);

  await removal("g1", ME, 5);
  // The named notice of the end of this account's partyhood in a Space there: once, for the group.
  expect(membershipEnded).toEqual(["g1"]);
  const result = await drainConversationWipes(deps());

  expect(result).toEqual({ wiped: 2, reopened: 0, pending: 0, failed: 0 });
  expect(rowsOf("g1")).toBe(0);
  expect(rowsOf("r1")).toBe(0);
  expect(rowsOf("other")).toBeGreaterThan(0); // untouched
  // Files first, by name from the rows.
  expect(removed).toEqual(
    expect.arrayContaining(["cache/ipfs://cid-g1", "own/g1.jpg", "own/r1.jpg"]),
  );
  // The tombstone: the row stays, its name does not; only my closed membership.
  const tomb = f.raw
    .prepare(`SELECT name FROM conversations WHERE conversation_id = 'g1'`)
    .get() as { name: string | null };
  expect(tomb.name).toBeNull();
  expect(
    count(`SELECT COUNT(*) AS n FROM conversation_participants WHERE conversation_id = 'g1'`),
  ).toBe(1);
  expect(count(`SELECT COUNT(*) AS n FROM group_rooms`)).toBe(0);
  expect(unsubscribed).toEqual(expect.arrayContaining(["conversation/g1", "conversation/r1"]));
});

it("removed from a group: a sibling's group secret kept for its follow goes with it", async () => {
  seedConversation("g1", "GROUP", [ME, "bob"]);
  seedConversation("other", "GROUP", [ME, "bob"]);
  for (const conv of ["g1", "other"]) {
    f.raw
      .prepare(
        `INSERT INTO group_log_sibling_follows (conversation_id, from_device_id, sealed, received_ms)
         VALUES (?, 'd2', 'sealed', 1)`,
      )
      .run(conv);
  }
  await removal("g1", ME, 5);
  await drainConversationWipes(deps());
  // MUTATION: not in ROW_ERASE — a re-join's group is followed from the erased membership's secret.
  expect(
    count(`SELECT COUNT(*) AS n FROM group_log_sibling_follows WHERE conversation_id = 'g1'`),
  ).toBe(0);
  expect(
    count(`SELECT COUNT(*) AS n FROM group_log_sibling_follows WHERE conversation_id = 'other'`),
  ).toBe(1);
});

const settleCard = (conversationId: string) =>
  f.raw
    .prepare(
      `INSERT INTO group_cards_out (conversation_id, visible, profile_epoch, newest_key_id)
       VALUES (?, 1, 3, 'key')`,
    )
    .run(conversationId);

it("removed from a group: what was settled for this account's card there goes with it", async () => {
  seedConversation("g1", "GROUP", [ME, "bob"]);
  seedConversation("other", "GROUP", [ME, "bob"]);
  settleCard("g1");
  settleCard("other");
  await removal("g1", ME, 5);
  await drainConversationWipes(deps());
  // MUTATION: not in ROW_ERASE — the server dropped the row with the membership,
  // and after a return the inputs equal what was settled: the card is never written again.
  expect(count(`SELECT COUNT(*) AS n FROM group_cards_out WHERE conversation_id = 'g1'`)).toBe(0);
  expect(count(`SELECT COUNT(*) AS n FROM group_cards_out WHERE conversation_id = 'other'`)).toBe(
    1,
  );
});

it("re-invited before the erase ran: what the ended membership settled for the card goes, so the return writes it again", async () => {
  seedConversation("g1", "GROUP", [ME, "bob"]);
  seedConversation("other", "GROUP", [ME, "bob"]);
  settleCard("g1");
  settleCard("other");
  await removal("g1", ME, 5);
  reinvite("g1", 9);
  expect(await drainConversationWipes(deps())).toMatchObject({ reopened: 1, wiped: 0 });
  // MUTATION: not in PAST_ERASE — the membership that began since finds its card
  // settled, and a newcomer never reads this account's name from the group.
  expect(count(`SELECT COUNT(*) AS n FROM group_cards_out WHERE conversation_id = 'g1'`)).toBe(0);
  expect(count(`SELECT COUNT(*) AS n FROM group_cards_out WHERE conversation_id = 'other'`)).toBe(
    1,
  );
});

const knowLink = (conversationId: string) => {
  f.raw
    .prepare(
      `INSERT INTO archive_keys (conversation_id, key_id, sealed_key, created_at)
       VALUES (?, 'newer', 'sealed', '2026-11-02T12:00:00.000Z')`,
    )
    .run(conversationId);
  f.raw
    .prepare(
      `INSERT INTO archive_key_links_out (conversation_id, key_id, prev_key_id)
       VALUES (?, 'newer', 'older')`,
    )
    .run(conversationId);
};

it("removed from a group: the links between its archive keys this device knew of go with the keys", async () => {
  seedConversation("g1", "GROUP", [ME, "bob"]);
  seedConversation("other", "GROUP", [ME, "bob"]);
  knowLink("g1");
  knowLink("other");
  await removal("g1", ME, 5);
  await drainConversationWipes(deps());
  // MUTATION: not in ROW_ERASE — a group joined again is believed linked by pairs
  // of keys this device no longer holds.
  expect(
    count(`SELECT COUNT(*) AS n FROM archive_key_links_out WHERE conversation_id = 'g1'`),
  ).toBe(0);
  expect(
    count(`SELECT COUNT(*) AS n FROM archive_key_links_out WHERE conversation_id = 'other'`),
  ).toBe(1);
});

it("re-invited before the erase ran: the keys are kept, and so is what is known of their links", async () => {
  seedConversation("g1", "GROUP", [ME, "bob"]);
  knowLink("g1");
  await removal("g1", ME, 5);
  reinvite("g1", 9);
  expect(await drainConversationWipes(deps())).toMatchObject({ reopened: 1, wiped: 0 });
  expect(count(`SELECT COUNT(*) AS n FROM archive_keys WHERE conversation_id = 'g1'`)).toBe(1);
  // A link is the group's row and stays on the server when its writer leaves.
  // MUTATION: in PAST_ERASE — every return reads the server again for links it
  // already saw standing.
  expect(
    count(`SELECT COUNT(*) AS n FROM archive_key_links_out WHERE conversation_id = 'g1'`),
  ).toBe(1);
});

const fromPackage = (conversationId: string) => {
  f.raw
    .prepare(
      `INSERT INTO archive_key_era_claims (conversation_id, key_id, group_state_hash, claimed_by_user_id, created_at)
       VALUES (?, 'k', 'h', ?, 't')`,
    )
    .run(conversationId, ME);
  f.raw
    .prepare(`INSERT INTO archive_open_owed (conversation_id, created_at) VALUES (?, 't')`)
    .run(conversationId);
};

it("removed from a group: what an own device's key package left there goes with it", async () => {
  seedConversation("g1", "GROUP", [ME, "bob"]);
  seedConversation("other", "GROUP", [ME, "bob"]);
  fromPackage("g1");
  fromPackage("other");
  await removal("g1", ME, 5);
  await drainConversationWipes(deps());
  // MUTATION: the claims not in ROW_ERASE — a group joined again judges an era of a key the
  //   device no longer holds.
  expect(
    count(`SELECT COUNT(*) AS n FROM archive_key_era_claims WHERE conversation_id = 'g1'`),
  ).toBe(0);
  // MUTATION: the owed open not in ROW_ERASE — the arrival waits on a chat that no longer exists.
  expect(count(`SELECT COUNT(*) AS n FROM archive_open_owed WHERE conversation_id = 'g1'`)).toBe(0);
  expect(
    count(`SELECT COUNT(*) AS n FROM archive_key_era_claims WHERE conversation_id = 'other'`),
  ).toBe(1);
  expect(count(`SELECT COUNT(*) AS n FROM archive_open_owed WHERE conversation_id = 'other'`)).toBe(
    1,
  );
});

it("removed from a group: who muted whom in its Spaces goes with it, the camera decisions too", async () => {
  seedConversation("g1", "GROUP", [ME, "bob"]);
  seedConversation("other", "GROUP", [ME, "bob"]);
  for (const [space, conv] of [
    ["sp-g1", "g1"],
    ["sp-other", "other"],
  ]) {
    f.raw
      .prepare(
        `INSERT INTO spaces (space_id, conversation_id, host_user_id, host_tier, started_at)
         VALUES (?, ?, 'bob', 'PREMIUM', ?)`,
      )
      .run(space, conv, T0);
    f.raw
      .prepare(
        `INSERT INTO space_mutes (space_id, user_id, muted, changed_at, by_user_id)
         VALUES (?, ?, 1, ?, 'bob')`,
      )
      .run(space, ME, T0);
    f.raw
      .prepare(
        `INSERT INTO space_video_mutes (space_id, user_id, muted, changed_at, by_user_id)
         VALUES (?, ?, 1, ?, 'bob')`,
      )
      .run(space, ME, T0);
  }

  await removal("g1", ME, 5);
  await drainConversationWipes(deps());

  // MUTATION: space_mutes left out of the erase — an erased (or duress-wiped)
  // group keeps the record of who muted whom.
  expect(count(`SELECT COUNT(*) AS n FROM space_mutes WHERE space_id = 'sp-g1'`)).toBe(0);
  expect(count(`SELECT COUNT(*) AS n FROM space_mutes WHERE space_id = 'sp-other'`)).toBe(1);
  // MUTATION: space_video_mutes left out of the erase — an erased
  // (or duress-wiped) group keeps the record of whose camera a moderator
  // turned off.
  expect(count(`SELECT COUNT(*) AS n FROM space_video_mutes WHERE space_id = 'sp-g1'`)).toBe(0);
  expect(count(`SELECT COUNT(*) AS n FROM space_video_mutes WHERE space_id = 'sp-other'`)).toBe(1);
});

it("someone else removed: nothing is armed", async () => {
  seedConversation("g1", "GROUP", [ME, "bob"]);
  await removal("g1", "bob", 5);
  // MUTATION: noted for anyone's removal — a member leaving ends everyone's Space.
  expect(membershipEnded).toEqual([]);
  expect(await drainConversationWipes(deps())).toEqual({
    wiped: 0,
    reopened: 0,
    pending: 0,
    failed: 0,
  });
  expect(rowsOf("g1")).toBeGreaterThan(0);
});

it("a replayed old removal after a re-invite erases nothing", async () => {
  seedConversation("g1", "GROUP", [ME, "bob"]);
  // Re-invited at seq 9: my membership is current under a newer seq.
  f.raw.prepare(`UPDATE conversation_participants SET server_seq = 9 WHERE user_id = ?`).run(ME);
  await removal("g1", ME, 5); // the old removal, replayed
  // MUTATION: noted on a replay — a Space joined since the re-invite ends.
  expect(membershipEnded).toEqual([]);
  expect(await drainConversationWipes(deps())).toEqual({
    wiped: 0,
    reopened: 0,
    pending: 0,
    failed: 0,
  });
  expect(rowsOf("g1")).toBeGreaterThan(0);
});

it("a file that cannot be deleted leaves the erase armed and every row in place", async () => {
  seedConversation("g1", "GROUP", [ME, "bob"]);
  await removal("g1", ME, 5);
  const stuck = await drainConversationWipes(
    deps({
      removeFile: async () => {
        throw new Error("refused");
      },
    }),
  );
  expect(stuck).toEqual({ wiped: 0, reopened: 0, pending: 1, failed: 0 });
  expect(rowsOf("g1")).toBeGreaterThan(0);

  expect(await drainConversationWipes(deps())).toEqual({
    wiped: 1,
    reopened: 0,
    pending: 0,
    failed: 0,
  });
  expect(rowsOf("g1")).toBe(0);
});

// On a phone, a private group's notification outlived the group's erase, and its
// tap opened the erased chat, empty. The erase owes the conversation's notifications a dismissal
// from its own commit (migration 0261), and the drain run after it — and at launch —
// pays it, once the rows are gone, and only then.
const owedDismissals = () =>
  count(
    `SELECT COUNT(*) AS n FROM conversation_wipes
      WHERE wiped_at IS NOT NULL AND notifications_dismissed_at IS NULL`,
  );

it("an erase owes its notifications in its commit; the drain takes them down, its rooms' too", async () => {
  seedConversation("g1", "GROUP", [ME, "bob"]);
  seedRoom("g1", "r1", [ME, "bob"]);
  seedConversation("other", "GROUP", [ME, "bob"]);
  await removal("g1", ME, 5);

  await drainConversationWipes(deps());
  // The app killed here: nothing was dismissed, and the debt is on disk.
  // MUTATION: the erase's UPDATE not resetting `notifications_dismissed_at` — nothing is owed.
  expect(owedDismissals()).toBe(2);
  expect(dismissed).toEqual([]);

  // The next launch's drain.
  expect(await drainOwedNotificationDismissals(deps())).toEqual({ dismissed: 2, failed: 0 });
  expect(dismissed.map(d => d.id).sort()).toEqual(["g1", "r1"]);
  expect(dismissed.every(d => d.rowsLeft === 0)).toBe(true);
  expect(owedDismissals()).toBe(0);
  // Paid once: a later drain asks the OS for nothing.
  expect(await drainOwedNotificationDismissals(deps())).toEqual({ dismissed: 0, failed: 0 });
});

it("a dismissal the OS refused stays owed, named, and is paid by the next drain", async () => {
  seedConversation("g1", "GROUP", [ME, "bob"]);
  await removal("g1", ME, 5);
  await drainConversationWipes(deps());

  dismissRefused = true;
  // MUTATION: stamped before the OS answered — the refusal leaves the notification for good.
  expect(await drainOwedNotificationDismissals(deps())).toEqual({ dismissed: 0, failed: 1 });
  expect(owedDismissals()).toBe(1);

  dismissRefused = false;
  expect(await drainOwedNotificationDismissals(deps())).toEqual({ dismissed: 1, failed: 0 });
  expect(dismissed.map(d => d.id)).toEqual(["g1"]);
});

it("an erase that did not finish, or a re-invite that reopened it, owes nothing; a new end owes again", async () => {
  seedConversation("g1", "GROUP", [ME, "bob"]);
  await removal("g1", ME, 5);
  await drainConversationWipes(
    deps({
      removeFile: async () => {
        throw new Error("refused");
      },
    }),
  );
  // MUTATION: owed before the outcome is known — a chat still held loses its notifications.
  expect(owedDismissals()).toBe(0);

  seedConversation("g2", "GROUP", [ME, "bob"]);
  await removal("g2", ME, 5);
  reinvite("g2", 9);
  const r = await drainConversationWipes(deps());
  expect(r.reopened).toBeGreaterThan(0);
  await drainOwedNotificationDismissals(deps());
  expect(dismissed.map(d => d.id)).toEqual(["g1"]);

  // g1 re-joined and left again: its new erase owes its notifications again.
  reinvite("g1", 9);
  await removal("g1", ME, 12);
  await drainConversationWipes(deps());
  expect(owedDismissals()).toBe(1);
});

it("a late replay stores nothing; a re-invite opens it again", async () => {
  seedConversation("g1", "GROUP", [ME, "bob"]);
  await removal("g1", ME, 5);
  await drainConversationWipes(deps());

  const messages = new MessageRepository(f.db as never);
  const late = {
    message_id: "late",
    conversation_id: "g1",
    sender_id: "bob",
    encrypted_content: "x",
    content_type: "TEXT",
    encryption_version: 3,
    sent_at: T0,
    server_seq: 4,
  };
  await f.db.runInTransaction(tx => messages.upsertFromSync(late as never, tx));
  expect(count(`SELECT COUNT(*) AS n FROM messages WHERE message_id = 'late'`)).toBe(0);

  // Re-invited: my membership is current again, under a newer seq.
  reinvite("g1", 9);
  expect(await f.db.runInTransaction(tx => isConversationClosed(tx, "g1"))).toBe(false);
  await f.db.runInTransaction(tx =>
    messages.upsertFromSync({ ...late, message_id: "after" } as never, tx),
  );
  expect(count(`SELECT COUNT(*) AS n FROM messages WHERE message_id = 'after'`)).toBe(1);
});

/** A message of the membership that began after the re-invite, with its own file and one it shares. */
function newMembershipContent(conversationId: string) {
  f.raw
    .prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, server_seq)
       VALUES ('new-msg', ?, 'bob', 'x', '2999-01-01T00:00:00.000Z', 12)`,
    )
    .run(conversationId);
  // A forward of the old blob, and a file of its own.
  f.raw
    .prepare(
      `INSERT INTO message_attachments (attachment_id, message_id, attachment_type, file_name, encrypted_file_url)
       VALUES ('a-new-shared', 'new-msg', 'IMAGE', 'a.jpg', ?), ('a-new-own', 'new-msg', 'IMAGE', 'b.jpg', 'ipfs://cid-new')`,
    )
    .run(`ipfs://cid-${conversationId}`);
  f.raw
    .prepare(
      `INSERT INTO outbox (outbox_id, op, idempotency_key, payload, status, attempts, conversation_id, enqueued_at, user_id)
       VALUES ('ob-accept', 'message-request.accept', 'k', '{}', 'PENDING', 0, ?, '2999-01-01T00:00:00.000Z', ?),
              ('ob-old-send', 'message.create', 'k-old', '{}', 'PENDING', 0, ?, ?, ?)`,
    )
    .run(conversationId, ME, conversationId, T0, ME);
  // The local chain, as it stood before the departure.
  f.raw
    .prepare(
      `INSERT INTO group_state_links (conversation_id, seq, link_blob, author_user_id, author_sig, created_at)
       VALUES (?, 0, 'blob', ?, 'sig', ?)`,
    )
    .run(conversationId, ME, T0);
  // A departure debt from before the erase, and one the new membership owes.
  f.raw
    .prepare(
      `INSERT INTO group_departure_owed (conversation_id, user_id, recorded_at)
       VALUES (?, 'old-leaver', ?), (?, 'new-leaver', '2999-01-01T00:00:00.000Z')`,
    )
    .run(conversationId, T0, conversationId);
}

it("re-invited before the erase ran: what the ended membership held goes, nothing of the new one", async () => {
  // A re-invite that arrived before the erase kept the
  // old content for good — and a device offline across both always would.
  seedConversation("g1", "GROUP", [ME, "bob"]);
  seedRoom("g1", "room-1", [ME, "bob"]);
  await removal("g1", ME, 5);
  // The acceptance mirrors the member back into the rooms too.
  reinvite("g1", 9);
  reinvite("room-1", 9);
  newMembershipContent("g1");
  // An old message edited after the departure: its seq moved, its first did not.
  f.raw
    .prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, server_seq, created_seq)
       VALUES ('edited-old', 'g1', 'bob', 'x', '2999-01-01T00:00:00.000Z', 20, 3)`,
    )
    .run();

  expect(await drainConversationWipes(deps())).toMatchObject({ reopened: 2, wiped: 0 });

  // The ended membership: its message and all that hangs on it, its keys,
  // where the sync stood.
  expect(hasMessage("m-g1")).toBe(false);
  expect(hasMessage("edited-old")).toBe(false);
  expect(count(`SELECT COUNT(*) AS n FROM message_attachments WHERE attachment_id = 'a-g1'`)).toBe(
    0,
  );
  expect(count(`SELECT COUNT(*) AS n FROM message_reactions WHERE reaction_id = 'r-g1'`)).toBe(0);
  // Its keys stay: the new membership's are among them, and a share accepted is
  // gone from the server.
  expect(count(`SELECT COUNT(*) AS n FROM sender_keys WHERE conversation_id = 'g1'`)).toBe(1);
  expect(count(`SELECT COUNT(*) AS n FROM outbox WHERE outbox_id = 'ob-old-send'`)).toBe(0);
  // The chain goes: it ends before the departure, and must be fetched afresh.
  expect(count(`SELECT COUNT(*) AS n FROM group_state_links WHERE conversation_id = 'g1'`)).toBe(0);
  expect(count(`SELECT COUNT(*) AS n FROM group_departure_owed WHERE conversation_id = 'g1'`)).toBe(
    1,
  );
  expect(count(`SELECT COUNT(*) AS n FROM local_sync_state WHERE topic = 'conversation/g1'`)).toBe(
    0,
  );
  expect(removed).toContain("own/g1.jpg");
  // The membership that began since: its message, its files (and the blob it
  // shares with the old one), its outbox, the group's name and rooms.
  expect(hasMessage("new-msg")).toBe(true);
  expect(removed).not.toContain("cache/ipfs://cid-new");
  expect(removed).not.toContain("cache/ipfs://cid-g1");
  expect(count(`SELECT COUNT(*) AS n FROM outbox WHERE outbox_id = 'ob-accept'`)).toBe(1);
  expect(
    count(
      `SELECT COUNT(*) AS n FROM conversations WHERE conversation_id = 'g1' AND name = 'name-g1'`,
    ),
  ).toBe(1);
  expect(count(`SELECT COUNT(*) AS n FROM group_rooms WHERE parent_group_id = 'g1'`)).toBe(1);
  // Spent: a later drain does not erase again.
  expect(count(`SELECT COUNT(*) AS n FROM conversation_wipes WHERE conversation_id = 'g1'`)).toBe(
    0,
  );
  expect(unsubscribed).not.toContain("conversation/g1");
});

/**
 * A contact vanished: the DM's erase is armed by the vanish's
 * applier (`erasePeerVanished` → `eraseDm`), then the account's traces go
 * (`purgeUserLocally`). The purge itself erases no DM any more.
 */
const peerVanished = (uid: string, conversationId: string) =>
  f.db.runInTransaction(async tx => {
    await eraseDm(tx as never, { selfUserId: ME, conversationId, reason: "peer_vanished" });
    await purgeUserLocally(uid, T0, tx, ME);
  });

it("a DM whose other side vanished is erased whole, once — not again on every boot", async () => {
  seedConversation("dm", "DIRECT", [ME, "eve"]);
  f.raw
    .prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
       VALUES ('mine', 'dm', ?, 'x', ?)`,
    )
    .run(ME, T0);

  // MUTATION: the vanish's applier not arming the erase → nothing is wiped.
  const heardByOpenChat: string[] = [];
  const off = f.emitter.on("participants_changed:dm", () => heardByOpenChat.push("meta"));
  await peerVanished("eve", "dm");
  await new Promise(r => setTimeout(r, 0));
  // The open chat hears the close itself, before the drain runs.
  // MUTATION: eraseDm telling only the list — the chat stays open until the drain.
  expect(heardByOpenChat.length).toBeGreaterThan(0);
  const heardAtClose = heardByOpenChat.length;
  expect(await drainConversationWipes(deps())).toEqual({
    wiped: 1,
    reopened: 0,
    pending: 0,
    failed: 0,
  });
  // My own messages too.
  expect(count(`SELECT COUNT(*) AS n FROM messages WHERE conversation_id = 'dm'`)).toBe(0);
  // The open chat of it hears the erase and leaves.
  // MUTATION: only the list and the messages told — the chat stays open and empty.
  await new Promise(r => setTimeout(r, 0));
  off();
  // And the erase itself tells it again.
  expect(heardByOpenChat.length).toBeGreaterThan(heardAtClose);
  // And the vanished peer's photo — the purge used to delete its row before the
  // erase could name the file from it.
  expect(removed).toContain("cache/ipfs://cid-dm");

  // The boot re-purge replays it: nothing is armed again.
  await f.db.runInTransaction(tx => purgeUserLocally("eve", T0, tx, ME));
  expect(await drainConversationWipes(deps())).toEqual({
    wiped: 0,
    reopened: 0,
    pending: 0,
    failed: 0,
  });
});

it("an end replayed after the erase (a catch-up from zero) arms nothing again", async () => {
  seedConversation("g1", "GROUP", [ME, "bob"]);
  const deleted = () =>
    f.db.runInTransaction(async tx =>
      armConversationWipe(tx, {
        conversationId: "g1",
        userId: ME,
        reason: "deleted",
        markSelfLeft: true,
      }),
    );
  expect(await deleted()).toBe(true);
  expect(await drainConversationWipes(deps())).toEqual({
    wiped: 1,
    reopened: 0,
    pending: 0,
    failed: 0,
  });
  expect(await deleted()).toBe(false);
  expect(await drainConversationWipes(deps())).toEqual({
    wiped: 0,
    reopened: 0,
    pending: 0,
    failed: 0,
  });
});

it("leave, re-join, leave again from the same device: the second stay is erased too", async () => {
  seedConversation("g1", "GROUP", [ME, "bob"]);
  await tapLeave("g1");
  await removal("g1", ME, 5);
  expect(await drainConversationWipes(deps())).toEqual({
    wiped: 1,
    reopened: 0,
    pending: 0,
    failed: 0,
  });

  reinvite("g1", 9);
  await liveMessage("second-stay", "g1", 10);
  expect(hasMessage("second-stay")).toBe(true);

  // Tapped leave again; the server has not answered yet. What arrives meanwhile
  // is still stored: if the server refuses the leave, nothing was lost.
  await tapLeave("g1");
  expect(await f.db.runInTransaction(tx => isConversationClosed(tx, "g1"))).toBe(false);
  await liveMessage("while-pending", "g1", 11);
  expect(hasMessage("while-pending")).toBe(true);

  // The server confirms.
  await removal("g1", ME, 12);
  expect(await drainConversationWipes(deps())).toEqual({
    wiped: 1,
    reopened: 0,
    pending: 0,
    failed: 0,
  });
  expect(count(`SELECT COUNT(*) AS n FROM messages WHERE conversation_id = 'g1'`)).toBe(0);
  expect(await f.db.runInTransaction(tx => isConversationClosed(tx, "g1"))).toBe(true);
});

it("a re-invite that commits while the files are being deleted: the past goes, the membership stays", async () => {
  seedConversation("g1", "GROUP", [ME, "bob"]);
  await removal("g1", ME, 5);
  const result = await drainConversationWipes(
    deps({
      removeFile: async (p: string) => {
        removed.push(p);
        reinvite("g1", 9);
      },
    }),
  );
  expect(result).toEqual({ wiped: 0, reopened: 1, pending: 0, failed: 0 });
  expect(hasMessage("m-g1")).toBe(false);
  expect(
    count(
      `SELECT COUNT(*) AS n FROM conversations WHERE conversation_id = 'g1' AND name = 'name-g1'`,
    ),
  ).toBe(1);
  expect(count(`SELECT COUNT(*) AS n FROM conversation_wipes`)).toBe(0);
});

it("a blob another conversation also holds is left to it", async () => {
  seedConversation("g1", "GROUP", [ME, "bob"]);
  seedConversation("g2", "GROUP", [ME, "bob"]);
  // g2 holds a forward of g1's attachment: the same CID.
  f.raw
    .prepare(
      `UPDATE message_attachments SET encrypted_file_url = 'ipfs://cid-g1' WHERE attachment_id = 'a-g2'`,
    )
    .run();
  await removal("g1", ME, 5);
  await drainConversationWipes(deps());
  expect(rowsOf("g1")).toBe(0);
  expect(removed).not.toContain("cache/ipfs://cid-g1");
  // This message's own copy is its own, shared blob or not.
  expect(removed).toContain("own/g1.jpg");
});

describe("the backfill writers", () => {
  const backfillInfra = () => {
    const opened: string[] = [];
    const subscribed: string[] = [];
    const infra = {
      db: f.db,
      messageRepo: new MessageRepository(f.db as never),
      // g1 is a group: its rows come by the server plane and open in the group
      // reader (a DM's never ride it).
      directCrypto: { sealForSelf: async (text: string) => text },
      groupCrypto: {
        open: async () => {
          opened.push("open");
          return { ok: false as const, reason: "awaiting-key" };
        },
      },
      syncEngine: { subscribeTopic: (t: string) => void subscribed.push(t) },
      emitter: { emit: () => undefined, emitImmediate: () => undefined },
      enqueueSenderKeyPull: () => undefined,
      messageOpenStateRepo: { record: async () => undefined, clear: async () => undefined },
      deliveryAcks: { note: async () => undefined },
      attachmentRepo: { upsertFromSync: async () => undefined },
    };
    return { infra: infra as never, opened, subscribed };
  };
  const page = (id: string) => ({
    message_id: id,
    sender_id: "bob",
    encrypted_content: encodeGroupPayload({
      context: {
        suite: CURRENT_SUITE.id,
        groupId: "g1",
        epoch: 1,
        senderUserId: "bob",
        senderDeviceId: "bob-phone",
        messageNumber: 1,
      },
      ciphertext: new Uint8Array([1, 2, 3]),
      signature: new Uint8Array(64),
    } as never),
    encryption_version: 5,
    sent_at: T0,
    server_seq: 20,
    version_id: "a".repeat(32),
  });

  it("a history page of an erased conversation opens and stores nothing", async () => {
    seedConversation("g1", "GROUP", [ME, "bob"]);
    await removal("g1", ME, 5);
    await drainConversationWipes(deps());
    const { infra, opened } = backfillInfra();
    const { applyMessageHistoryPage } = await import("@/infrastructure/sync/backfillSnapshot");
    expect(
      await applyMessageHistoryPage(infra, "g1", {
        messages: [page("h1")],
        from_seq: 0,
        to_seq: 9,
      }),
    ).toBe(0);
    expect(opened).toEqual([]);
    expect(hasMessage("h1")).toBe(false);
  });

  it("a snapshot of an erased conversation writes nothing of it and does not subscribe", async () => {
    seedConversation("g1", "GROUP", [ME, "bob"]);
    await removal("g1", ME, 5);
    await drainConversationWipes(deps());
    const { infra, opened, subscribed } = backfillInfra();
    const { applyBackfillPage, newHeldRows, finishSnapshotRun } =
      await import("@/infrastructure/sync/backfillSnapshot");
    const held = newHeldRows();
    const pageInfra = {
      ...(infra as object),
      conversationRepo: new ConversationRepository(f.db as never),
      participantRepo: new ConversationParticipantRepository(f.db as never),
      departureOwed: new GroupDepartureOwedRepository(f.db as never),
      syncStateRepo: { setLastSeq: async () => undefined },
    } as never;
    await applyBackfillPage(
      {
        conversations: [{ conversation_id: "g1", conversation_type: "GROUP", name: "back" }],
        messages: [{ ...page("s1"), conversation_id: "g1" }],
        participants: [
          { conversation_id: "g1", user_id: ME, left_at: T0, server_seq: 5 }, // still out
        ],
        cursor: null,
      } as never,
      infra,
      ME,
      ASKED_LATER,
      newHeldRows(),
    );
    expect(opened).toEqual([]);
    expect(hasMessage("s1")).toBe(false);
    expect(subscribed).toEqual([]);
    const tomb = f.raw
      .prepare(`SELECT name FROM conversations WHERE conversation_id = 'g1'`)
      .get() as { name: string | null };
    expect(tomb.name).toBeNull();
  });

  it("a snapshot that carries a re-join opens it again — its messages land before the membership does", async () => {
    seedConversation("g1", "GROUP", [ME, "bob"]);
    await removal("g1", ME, 5);
    await drainConversationWipes(deps());
    const { infra, opened, subscribed } = backfillInfra();
    const { applyBackfillPage, newHeldRows, finishSnapshotRun } =
      await import("@/infrastructure/sync/backfillSnapshot");
    const held = newHeldRows();
    const pageInfra = {
      ...(infra as object),
      conversationRepo: new ConversationRepository(f.db as never),
      participantRepo: new ConversationParticipantRepository(f.db as never),
      departureOwed: new GroupDepartureOwedRepository(f.db as never),
      syncStateRepo: { setLastSeq: async () => undefined },
    } as never;
    await applyBackfillPage(
      {
        conversations: [{ conversation_id: "g1", conversation_type: "GROUP", name: "back" }],
        messages: [{ ...page("s1"), conversation_id: "g1" }],
        participants: [
          {
            participant_id: "g1:me",
            conversation_id: "g1",
            user_id: ME,
            role: "MEMBER",
            acceptance_status: "ACCEPTED",
            joined_at: T0,
            left_at: null,
            // The server row's own column, NOT the axis the local removal
            // wrote (5): a re-join is read from the snapshot as the server's
            // present word, not compared by seq.
            ghost_trail_exempt: 0,
            server_seq: 1,
          },
        ],
        cursor: null,
      } as never,
      pageInfra,
      ME,
      ASKED_LATER,
      held,
    );
    // Subscribed when the run ends, its cursor seeded.
    await finishSnapshotRun(pageInfra, held);
    expect(opened).toHaveLength(1);
    expect(hasMessage("s1")).toBe(true);
    expect(subscribed).toEqual(["conversation/g1"]);
    // The row the snapshot carries is the server's word that this account is
    // ACCEPTED, at that row's seq (migration 0171): the participant
    // loop does not move a seq below the removal's, so the reopen states it.
    expect(await senderKeyReconcileGate(f.db as never, "g1", ME)).toEqual({ start: true });
    const back = f.raw
      .prepare(`SELECT name FROM conversations WHERE conversation_id = 'g1'`)
      .get() as { name: string | null };
    expect(back.name).toBe("back");
    // The tombstone goes with the re-join: a later tap-leave does not close it
    // before the server answers.
    expect(count(`SELECT COUNT(*) AS n FROM conversation_wipes`)).toBe(0);
    await tapLeave("g1");
    expect(await f.db.runInTransaction(tx => isConversationClosed(tx, "g1"))).toBe(false);
  });

  const snapshotWith = async (own: Record<string, unknown>, askedAt: string) => {
    const { infra, opened } = backfillInfra();
    const { applyBackfillPage, newHeldRows } =
      await import("@/infrastructure/sync/backfillSnapshot");
    await applyBackfillPage(
      {
        conversations: [{ conversation_id: "g1", conversation_type: "GROUP", name: "back" }],
        messages: [{ ...page("s1"), conversation_id: "g1" }],
        participants: [
          { conversation_id: "g1", user_id: ME, ghost_trail_exempt: 0, server_seq: 1, ...own },
        ],
        cursor: null,
      } as never,
      {
        ...(infra as object),
        conversationRepo: new ConversationRepository(f.db as never),
        participantRepo: new ConversationParticipantRepository(f.db as never),
        departureOwed: new GroupDepartureOwedRepository(f.db as never),
        syncStateRepo: { setLastSeq: async () => undefined },
      } as never,
      ME,
      askedAt,
      newHeldRows(),
    );
    return opened;
  };

  it("a snapshot page asked for before the erase was armed reopens nothing", async () => {
    seedConversation("g1", "GROUP", [ME, "bob"]);
    await removal("g1", ME, 5);
    const opened = await snapshotWith(
      { acceptance_status: "ACCEPTED", left_at: null },
      ASKED_EARLIER,
    );
    expect(opened).toEqual([]);
    expect(hasMessage("s1")).toBe(false);
    expect(await f.db.runInTransaction(tx => isConversationClosed(tx, "g1"))).toBe(true);
  });

  const roleOfMe = () =>
    (
      f.raw
        .prepare(
          `SELECT role FROM conversation_participants WHERE conversation_id = 'g1' AND user_id = ?`,
        )
        .get(ME) as { role: string }
    ).role;

  it("a pending invitation replaces the admin role the closed row still held", async () => {
    seedConversation("g1", "GROUP", [ME, "bob"]);
    await removal("g1", ME, 5);
    await drainConversationWipes(deps());
    f.raw
      .prepare(
        `UPDATE conversation_participants SET role = 'ADMIN' WHERE conversation_id = 'g1' AND user_id = ?`,
      )
      .run(ME);

    await snapshotWith(
      {
        participant_id: "g1:me",
        acceptance_status: "PENDING",
        left_at: null,
        invited_by: "bob",
        role: "MEMBER",
        joined_at: T0,
      },
      ASKED_LATER,
    );

    expect(roleOfMe()).toBe("MEMBER");
  });

  it("a re-join the snapshot carries takes the role the server holds, not the one the closed row held", async () => {
    seedConversation("g1", "GROUP", [ME, "bob"]);
    await removal("g1", ME, 5);
    await drainConversationWipes(deps());
    f.raw
      .prepare(
        `UPDATE conversation_participants SET role = 'ADMIN' WHERE conversation_id = 'g1' AND user_id = ?`,
      )
      .run(ME);

    await snapshotWith(
      {
        participant_id: "g1:me",
        acceptance_status: "ACCEPTED",
        left_at: null,
        role: "MEMBER",
        joined_at: T0,
        // The row's own seq, older than the local removal's: only the reopen
        // writes the role here, never the seq-gated upsert after it.
        server_seq: 1,
      },
      ASKED_LATER,
    );

    expect(roleOfMe()).toBe("MEMBER");
  });

  it("a re-join row with no role is a malformed snapshot: it throws, naming the writer and the conversation, and writes nothing", async () => {
    seedConversation("g1", "GROUP", [ME, "bob"]);
    await removal("g1", ME, 5);
    await drainConversationWipes(deps());

    await expect(
      snapshotWith(
        { participant_id: "g1:me", acceptance_status: "ACCEPTED", left_at: null },
        ASKED_LATER,
      ),
    ).rejects.toThrow(/\(reopen\).*conversation g1.*no role/);

    expect(await f.db.runInTransaction(tx => isConversationClosed(tx, "g1"))).toBe(true);
    expect(hasMessage("s1")).toBe(false);
  });

  it("an invitation row with no role is a malformed snapshot: it throws, and the transaction writes nothing", async () => {
    seedConversation("g1", "GROUP", [ME, "bob"]);
    await removal("g1", ME, 5);
    await drainConversationWipes(deps());
    const before = roleOfMe();

    await expect(
      snapshotWith(
        { participant_id: "g1:me", acceptance_status: "PENDING", left_at: null, invited_by: "bob" },
        ASKED_LATER,
      ),
    ).rejects.toThrow(/\(invited\).*conversation g1.*no role/);

    expect(roleOfMe()).toBe(before);
    const pending = f.raw
      .prepare(
        `SELECT acceptance_status FROM conversation_participants WHERE conversation_id = 'g1' AND user_id = ?`,
      )
      .get(ME) as { acceptance_status: string } | undefined;
    expect(pending?.acceptance_status).not.toBe("PENDING");
  });

  /** A snapshot page of a conversation this device has no erase for, with these participant rows. */
  const snapshotOfParticipants = async (rows: Record<string, unknown>[]) => {
    const { infra } = backfillInfra();
    const { applyBackfillPage, newHeldRows } =
      await import("@/infrastructure/sync/backfillSnapshot");
    await applyBackfillPage(
      {
        conversations: [{ conversation_id: "g2", conversation_type: "GROUP", name: "fresh" }],
        messages: [],
        participants: rows.map(r => ({
          conversation_id: "g2",
          ghost_trail_exempt: 0,
          server_seq: 1,
          ...r,
        })),
        cursor: null,
      } as never,
      {
        ...(infra as object),
        conversationRepo: new ConversationRepository(f.db as never),
        participantRepo: new ConversationParticipantRepository(f.db as never),
        departureOwed: new GroupDepartureOwedRepository(f.db as never),
        syncStateRepo: { setLastSeq: async () => undefined },
      } as never,
      ME,
      ASKED_LATER,
      newHeldRows(),
    );
  };
  const rowOf = (user: string) =>
    f.raw
      .prepare(
        `SELECT role, acceptance_status FROM conversation_participants WHERE conversation_id = 'g2' AND user_id = ?`,
      )
      .get(user) as { role: string; acceptance_status: string } | undefined;
  const member = (user: string, over: Record<string, unknown> = {}) => ({
    participant_id: `g2:${user}`,
    user_id: user,
    role: "MEMBER",
    acceptance_status: "ACCEPTED",
    joined_at: T0,
    left_at: null,
    ...over,
  });

  it("a participant row with no role is a malformed snapshot: it throws, and no MEMBER is made up", async () => {
    await expect(
      snapshotOfParticipants([member("bob"), member("carol", { role: undefined })]),
    ).rejects.toThrow(/\(participants\).*conversation g2.*no role/);

    expect(rowOf("bob")).toBeUndefined();
    expect(rowOf("carol")).toBeUndefined();
  });

  it("a participant row with no participant_id is a malformed snapshot: it throws, naming what is missing", async () => {
    await expect(
      snapshotOfParticipants([member("bob", { participant_id: undefined })]),
    ).rejects.toThrow(/\(participants\).*conversation g2.*no participant_id/);
  });

  it("a participant row with no user_id is a malformed snapshot: it throws, naming what is missing", async () => {
    await expect(snapshotOfParticipants([member("bob", { user_id: undefined })])).rejects.toThrow(
      /\(participants\).*conversation g2.*no user_id/,
    );
  });

  it("a status the server says as '' (NULL there) is ACCEPTED here, as is an absent one", async () => {
    await snapshotOfParticipants([
      member("bob", { acceptance_status: "" }),
      member("carol", { acceptance_status: undefined }),
      member("dave", { acceptance_status: "PENDING" }),
    ]);

    expect(rowOf("bob")?.acceptance_status).toBe("ACCEPTED");
    expect(rowOf("carol")?.acceptance_status).toBe("ACCEPTED");
    expect(rowOf("dave")?.acceptance_status).toBe("PENDING");
  });

  it("a re-join row whose status is '' is a re-join (ACCEPTED), not a closed conversation", async () => {
    seedConversation("g1", "GROUP", [ME, "bob"]);
    await removal("g1", ME, 5);
    await drainConversationWipes(deps());

    const opened = await snapshotWith(
      {
        participant_id: "g1:me",
        acceptance_status: "",
        left_at: null,
        role: "MEMBER",
        joined_at: T0,
      },
      ASKED_LATER,
    );

    expect(opened).toHaveLength(1);
    expect(await f.db.runInTransaction(tx => isConversationClosed(tx, "g1"))).toBe(false);
  });

  it("a snapshot naming this user a pending invitee shows the invitation and nothing else", async () => {
    seedConversation("g1", "GROUP", [ME, "bob"]);
    // The row stood confirmed before the removal (migration 0171).
    f.raw
      .prepare(
        `UPDATE conversation_participants SET accepted_seq = 3 WHERE conversation_id = 'g1' AND user_id = ?`,
      )
      .run(ME);
    await removal("g1", ME, 5);
    await drainConversationWipes(deps());
    const opened = await snapshotWith(
      {
        participant_id: "g1:me",
        acceptance_status: "PENDING",
        left_at: null,
        invited_by: "bob",
        role: "MEMBER",
        joined_at: T0,
      },
      ASKED_LATER,
    );
    expect(opened).toEqual([]);
    expect(hasMessage("s1")).toBe(false);
    const invite = f.raw
      .prepare(
        `SELECT c.name, p.left_at, p.acceptance_status, p.invited_by
         FROM conversations c JOIN conversation_participants p
           ON p.conversation_id = c.conversation_id AND p.user_id = ?
         WHERE c.conversation_id = 'g1'`,
      )
      .get(ME);
    expect(invite).toEqual({
      name: "back",
      left_at: null,
      acceptance_status: "PENDING",
      invited_by: "bob",
    });
    expect(await f.db.runInTransaction(tx => isConversationClosed(tx, "g1"))).toBe(true);
    // An invitation is not an acceptance: nothing is asked of the server for it,
    // and no acceptance of the closed row's earlier life stands on it.
    expect(
      f.raw
        .prepare(
          `SELECT accepted_seq FROM conversation_participants WHERE conversation_id = 'g1' AND user_id = ?`,
        )
        .get(ME),
    ).toEqual({ accepted_seq: null });
    expect(await senderKeyReconcileGate(f.db as never, "g1", ME)).toMatchObject({
      start: false,
      why: "not_accepted",
    });
  });
});

describe("arming only on the server's applied word", () => {
  const participants = () => new ConversationParticipantRepository(f.db as never);
  const convDeps = () =>
    ({
      conversationRepo: new ConversationRepository(f.db as never),
      participantRepo: participants(),
      departureOwed: new GroupDepartureOwedRepository(f.db as never),
      blockRepo: { deleteForConversation: async () => undefined },
      roomRepo: { deleteLocal: async () => undefined },
      outboxRepo: { deleteByConversationId: async () => undefined },
      selfUserId: () => ME,
    }) as never;
  const ownerChanged = (topic: string, seq: number) =>
    f.db.runInTransaction(tx =>
      applyConversationOwnerChanged(convDeps())(
        {
          conversation_id: "g1",
          new_owner_user_id: "bob",
          old_owner_user_id: ME,
          server_timestamp: 1,
        },
        tx,
        { topic, seq, type: "conversation.owner-changed" } as never,
      ),
    );
  const armed = () => count(`SELECT COUNT(*) AS n FROM conversation_wipes WHERE wiped_at IS NULL`);

  it("a stale removal redelivered while a tap-leave is pending arms nothing", async () => {
    seedConversation("g1", "GROUP", [ME, "bob"]);
    await removal("g1", ME, 5);
    await drainConversationWipes(deps());
    reinvite("g1", 9);
    await tapLeave("g1");
    await removal("g1", ME, 5); // the old one, again
    expect(armed()).toBe(0);
  });

  it("an owner hand-over read from a user feed arms nothing; from the conversation's own topic it does", async () => {
    seedConversation("g1", "GROUP", [ME, "bob"]);
    await ownerChanged(`user/${ME}/feed`, 400); // the feed's own counter
    expect(armed()).toBe(0);
    // The feed's counter was not written onto the membership's axis.
    expect(
      count(
        `SELECT server_seq AS n FROM conversation_participants WHERE conversation_id = 'g1' AND user_id = ?`,
        ME,
      ),
    ).toBe(1);

    reinvite("g1", 9);
    await ownerChanged("conversation/g1", 12);
    expect(armed()).toBe(1);
  });

  const stampedOwnerChanged = (seq: number, feedSeq: number) =>
    f.db.runInTransaction(tx =>
      applyConversationOwnerChanged(convDeps())(
        {
          conversation_id: "g1",
          new_owner_user_id: "bob",
          old_owner_user_id: ME,
          server_timestamp: 1,
          server_seq: seq, // stamped by conversation-transfer-owner v4
        },
        tx,
        { topic: `user/${ME}/feed`, seq: feedSeq, type: "conversation.owner-changed" } as never,
      ),
    );

  it("a stamped owner hand-over read from the feed arms the erase; its replay after a re-invite does not", async () => {
    seedConversation("g1", "GROUP", [ME, "bob"]);
    await stampedOwnerChanged(7, 400);
    expect(armed()).toBe(1);
    await drainConversationWipes(deps());

    reinvite("g1", 9);
    await stampedOwnerChanged(7, 400); // the same event, replayed
    expect(armed()).toBe(0);
    expect(await f.db.runInTransaction(tx => isConversationClosed(tx, "g1"))).toBe(false);
  });

  it("blocking a group arms nothing: its event is the block's, never the membership's", async () => {
    seedConversation("g1", "GROUP", [ME, "bob"]);
    await f.db.runInTransaction(tx =>
      applyGroupBlocked({
        blockRepo: new BlockRepository(f.db as never),
        selfUserId: () => ME,
      } as never)(
        {
          v: 3,
          user_id: ME,
          conversation_id: "g1",
          blocked_at: T0,
          server_seq: 77,
        },
        tx,
        { topic: `user/${ME}/blocks`, seq: 77, type: "group.blocked" } as never,
      ),
    );
    expect(armed()).toBe(0);
  });

  it("a re-request written before the erase ran does not cancel it, and the erase leaves the request alone", async () => {
    seedConversation("g1", "GROUP", [ME, "bob"]);
    await removal("g1", ME, 5);
    // The optimistic re-request: current, PENDING, same seq.
    f.raw
      .prepare(
        `UPDATE conversation_participants SET left_at = NULL, acceptance_status = 'PENDING'
         WHERE conversation_id = 'g1' AND user_id = ?`,
      )
      .run(ME);
    expect(await drainConversationWipes(deps())).toEqual({
      wiped: 1,
      reopened: 0,
      pending: 0,
      failed: 0,
    });
    expect(count(`SELECT COUNT(*) AS n FROM messages WHERE conversation_id = 'g1'`)).toBe(0);
    const own = f.raw
      .prepare(
        `SELECT left_at, acceptance_status FROM conversation_participants
         WHERE conversation_id = 'g1' AND user_id = ?`,
      )
      .get(ME) as { left_at: string | null; acceptance_status: string };
    expect(own).toEqual({ left_at: null, acceptance_status: "PENDING" });
  });

  it("a purge naming this account itself arms nothing on its DMs", async () => {
    seedConversation("dm", "DIRECT", [ME, "eve"]);
    await f.db.runInTransaction(tx => purgeUserLocally(ME, T0, tx, ME));
    expect(armed()).toBe(0);
  });

  it("a drain that outlived its account's stack names no file and waits", async () => {
    seedConversation("g1", "GROUP", [ME, "bob"]);
    await removal("g1", ME, 5);
    expect(await drainConversationWipes(deps({ mediaAccount: () => "someone-else" }))).toEqual({
      wiped: 0,
      reopened: 0,
      pending: 1,
      failed: 0,
    });
    expect(removed).toEqual([]);
    expect(rowsOf("g1")).toBeGreaterThan(0);
  });
});

describe("what a sender chose cannot reach another conversation's things", () => {
  it("a thumbnail naming another conversation's CID leaves that conversation's blob alone", async () => {
    seedConversation("g1", "GROUP", [ME, "bob"]);
    seedConversation("y", "GROUP", [ME, "carol"]);
    f.raw
      .prepare(
        `UPDATE message_attachments SET thumbnail_url = 'ipfs://cid-y' WHERE attachment_id = 'a-g1'`,
      )
      .run();
    const forgotten: string[] = [];
    await removal("g1", ME, 5);
    await drainConversationWipes(
      deps({ forgetCacheKeys: async keys => void forgotten.push(...keys) }),
    );
    expect(rowsOf("g1")).toBe(0);
    // What only this conversation named goes; what the other one also names stays.
    expect(removed).toContain("cache/ipfs://cid-g1");
    expect(removed).toContain("own/g1.jpg");
    expect(removed).not.toContain("cache/ipfs://cid-y");
    expect(forgotten).toContain("ipfs://cid-g1");
    expect(forgotten).not.toContain("ipfs://cid-y");
  });
});

describe("what is erased does not stay in the file", () => {
  it("the write connection overwrites deleted rows, and the WAL can be folded in between transactions", async () => {
    const mode = await f.db.getFresh<{ secure_delete: number }>("PRAGMA secure_delete");
    expect(mode?.secure_delete).toBe(1);
    const cp = await f.db.checkpointTruncate();
    expect(cp).toEqual(
      expect.objectContaining({ busy: expect.any(Number), checkpointed: expect.any(Number) }),
    );
  });
});

describe("a snapshot's calls and rooms of an erased conversation", () => {
  const run = async () => {
    const { applyBackfillPage, newHeldRows } =
      await import("@/infrastructure/sync/backfillSnapshot");
    const held = newHeldRows();
    const infra = {
      db: f.db,
      messageRepo: new MessageRepository(f.db as never),
      conversationRepo: new ConversationRepository(f.db as never),
      participantRepo: new ConversationParticipantRepository(f.db as never),
      departureOwed: new GroupDepartureOwedRepository(f.db as never),
      callHistoryRepo: new CallHistoryRepository(f.db as never),
      ownDeviceListedRepo: new OwnDeviceListedRepository(),
      syncStateRepo: { setLastSeq: async () => undefined },
      syncEngine: { subscribeTopic: () => undefined },
      emitter: { emit: () => undefined },
      enqueueSenderKeyPull: () => undefined,
      messageOpenStateRepo: { record: async () => undefined, clear: async () => undefined },
      deliveryAcks: { note: async () => undefined },
      attachmentRepo: { upsertFromSync: async () => undefined },
    } as never;
    // Page 0: the user-global sets — a room of the erased group (a call is in no
    // snapshot: the call history is local to the device).
    await applyBackfillPage(
      {
        group_rooms: [
          { room_id: "room-x", conversation_id: "rx", parent_group_id: "g1", name: "secret" },
        ],
        conversations: [],
        cursor: 1,
      } as never,
      infra,
      ME,
      ASKED_LATER,
      held,
    );
    return { applyBackfillPage, held, infra };
  };
  const rooms = () => count(`SELECT COUNT(*) AS n FROM group_rooms WHERE room_id = 'room-x'`);

  it("are held, not written, while it stays erased", async () => {
    seedConversation("g1", "GROUP", [ME, "bob"]);
    await removal("g1", ME, 5);
    await drainConversationWipes(deps());
    const { held } = await run();
    expect(rooms()).toBe(0);
    expect(held.rooms).toHaveLength(1);
  });

  it("land when a later page of the same run carries the re-join", async () => {
    seedConversation("g1", "GROUP", [ME, "bob"]);
    await removal("g1", ME, 5);
    await drainConversationWipes(deps());
    const { applyBackfillPage, held, infra } = await run();
    await applyBackfillPage(
      {
        conversations: [{ conversation_id: "g1", conversation_type: "GROUP", name: "back" }],
        participants: [
          {
            participant_id: "g1:me",
            conversation_id: "g1",
            user_id: ME,
            role: "MEMBER",
            acceptance_status: "ACCEPTED",
            joined_at: T0,
            left_at: null,
            ghost_trail_exempt: 0,
            server_seq: 1,
          },
        ],
        cursor: null,
      } as never,
      infra,
      ME,
      ASKED_LATER,
      held,
    );
    expect(rooms()).toBe(1);
    expect(held.rooms).toHaveLength(0);
  });
});

describe("one drain, several erases", () => {
  it("reads the account's attachments once, and a blob both erased conversations held goes with the last", async () => {
    seedConversation("g1", "GROUP", [ME, "bob"]);
    seedConversation("g2", "GROUP", [ME, "bob"]);
    f.raw
      .prepare(
        `UPDATE message_attachments SET encrypted_file_url = 'ipfs://cid-g1' WHERE attachment_id = 'a-g2'`,
      )
      .run();
    await removal("g1", ME, 5);
    await removal("g2", ME, 5);
    const scans: string[] = [];
    const db = {
      getAllFresh: <T>(sql: string, args?: readonly unknown[]) => {
        if (sql.includes("SELECT m.conversation_id, ma.attachment_id, ma.message_id"))
          scans.push(sql);
        return f.db.getAllFresh<T>(sql, args as never);
      },
      runInTransaction: <R>(fn: (tx: never) => Promise<R>) => f.db.runInTransaction(fn as never),
    };
    expect(await drainConversationWipes(deps({ db: db as never }))).toEqual({
      wiped: 2,
      reopened: 0,
      pending: 0,
      failed: 0,
    });
    expect(scans).toHaveLength(1);
    expect(removed.filter(p => p === "cache/ipfs://cid-g1")).toHaveLength(1);
  });
});

it("a forward that lands between two erases of one drain keeps the blob it now shares", async () => {
  seedConversation("g1", "GROUP", [ME, "bob"]);
  seedConversation("g3", "GROUP", [ME, "bob"]);
  seedConversation("y", "GROUP", [ME, "carol"]);
  await removal("g1", ME, 5);
  await removal("g3", ME, 5);
  let landed = false;
  await drainConversationWipes(
    deps({
      // After the first erase, before the second: a forward of g3's blob lands in y.
      forgetFromMemory: conversationId => {
        if (landed || conversationId !== "g1") return;
        landed = true;
        f.raw
          .prepare(
            `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
             VALUES ('fwd', 'y', 'carol', 'x', ?)`,
          )
          .run(T0);
        f.raw
          .prepare(
            `INSERT INTO message_attachments (attachment_id, message_id, attachment_type, file_name, encrypted_file_url)
             VALUES ('a-fwd', 'fwd', 'IMAGE', 'a.jpg', 'ipfs://cid-g3')`,
          )
          .run();
      },
    }),
  );
  expect(landed).toBe(true);
  expect(rowsOf("g3")).toBe(0);
  expect(removed).not.toContain("cache/ipfs://cid-g3");
});

it("an erase that throws does not hold back the ones after it", async () => {
  seedConversation("g1", "GROUP", [ME, "bob"]);
  seedConversation("g2", "GROUP", [ME, "bob"]);
  await removal("g1", ME, 5);
  await removal("g2", ME, 5);
  const result = await drainConversationWipes(
    deps({
      // g1's erase throws (before its rows go); g2's must still run.
      forgetCacheKeys: async keys => {
        if (keys.includes("ipfs://cid-g1")) throw new Error("boom");
      },
    }),
  );
  expect(result).toEqual({ wiped: 1, reopened: 0, pending: 0, failed: 1 });
  expect(rowsOf("g2")).toBe(0);
  expect(rowsOf("g1")).toBeGreaterThan(0); // still armed, tried again next drain
});

it("the erase keeps how far this account's own chains had come — and nothing else of them", async () => {
  seedConversation("g1", "GROUP", [ME, "bob"]);
  for (const [device, epoch] of [
    ["d-me", 2],
    ["d-me", 3],
    ["d-me-2", 5],
  ] as const) {
    f.raw
      .prepare(
        `INSERT INTO sender_keys (conversation_id, sender_user_id, sender_device_id, epoch, sealed_state, updated_at)
         VALUES ('g1', ?, ?, ?, 'sealed', ?)`,
      )
      .run(ME, device, epoch, T0);
  }
  await removal("g1", ME, 5);
  await drainConversationWipes(deps());
  expect(count(`SELECT COUNT(*) AS n FROM sender_keys WHERE conversation_id = 'g1'`)).toBe(0);
  const floors = f.raw
    .prepare(
      `SELECT sender_device_id, epoch FROM own_sender_epoch_floor
       WHERE conversation_id = 'g1' ORDER BY sender_device_id`,
    )
    .all();
  // The peer's (bob's) chain leaves no floor: only this account's own.
  expect(floors).toEqual([
    { sender_device_id: "d-me", epoch: 3 },
    { sender_device_id: "d-me-2", epoch: 5 },
  ]);
});

it("the erase takes every peer chain of the conversation — retired epochs and a departed member's last chain included", async () => {
  // Why the prune of a peer's chains (prunePeerEpochs) has nothing to do for a
  // conversation THIS user left: the erase deletes the table's rows of it, all
  // of them, whoever sent them and whatever became of the sender.
  seedConversation("g1", "GROUP", [ME, "bob", "carol"]);
  seedConversation("other", "GROUP", [ME, "bob"]);
  const chain = f.raw.prepare(
    `INSERT INTO sender_keys (conversation_id, sender_user_id, sender_device_id, epoch, sealed_state, updated_at, retired_at)
     VALUES (?, ?, ?, ?, 'sealed', ?, ?)`,
  );
  chain.run("g1", "bob", "d1", 2, T0, null); // a peer's newest
  chain.run("g1", "bob", "d1", 3, T0, null);
  chain.run("g1", "bob", "d2", 7, T0, T0); // a peer's retired epoch
  chain.run("g1", "carol", "c1", 1, T0, null); // a member who left before us: nothing will retire it
  chain.run("other", "bob", "d1", 4, T0, T0);
  await removal("g1", "carol", 4);
  await removal("g1", ME, 5);

  await drainConversationWipes(deps());

  // MUTATION: drop `DELETE FROM sender_keys` from the erase.
  expect(count(`SELECT COUNT(*) AS n FROM sender_keys WHERE conversation_id = 'g1'`)).toBe(0);
  // Another conversation's chains are not its business (the seeded one and ours).
  expect(count(`SELECT COUNT(*) AS n FROM sender_keys WHERE conversation_id = 'other'`)).toBe(2);
});

it("arming an erase announces it, so the drain runs now and not behind the next settle", async () => {
  // A settle stuck behind ~16s of network passes held
  // the erase until a re-invite had landed.
  seedConversation("g1", "GROUP", [ME, "bob"]);
  const emitted: string[] = [];
  await f.db.runInTransaction(async tx => {
    const spy = { ...tx, emit: (topic: string) => void emitted.push(topic) };
    await armConversationWipe(spy as never, {
      conversationId: "g1",
      userId: ME,
      reason: "removed",
      markSelfLeft: true,
    });
  });
  expect(emitted).toContain(CONVERSATION_WIPE_ARMED);
});

it("a full erase keeps a re-request written after the departure", async () => {
  // The erase deleted the whole outbox of the
  // conversation, a join request queued since included.
  seedConversation("g1", "GROUP", [ME, "bob"]);
  await removal("g1", ME, 5);
  f.raw
    .prepare(
      `INSERT INTO outbox (outbox_id, op, idempotency_key, payload, status, attempts, conversation_id, enqueued_at, user_id)
       VALUES ('ob-old', 'message.create', 'k-old', '{}', 'PENDING', 0, 'g1', ?, ?),
              ('ob-rerequest', 'join-request.create', 'k-re', '{}', 'PENDING', 0, 'g1', '2999-01-01T00:00:00.000Z', ?)`,
    )
    .run(T0, ME, ME);

  expect(await drainConversationWipes(deps())).toMatchObject({ wiped: 1 });
  expect(count(`SELECT COUNT(*) AS n FROM outbox WHERE outbox_id = 'ob-old'`)).toBe(0);
  expect(count(`SELECT COUNT(*) AS n FROM outbox WHERE outbox_id = 'ob-rerequest'`)).toBe(1);
});

/** One deposit job waiting for a door, owned by `outboxId`. */
const jobOf = (outboxId: string) =>
  f.raw
    .prepare(
      `INSERT INTO deposit_jobs (job_id, outbox_id, recipient_user_id, recipient_device,
                                 mailbox_id, own_copy, not_before_ms, state, awaiting_since_ms)
       VALUES (?, ?, 'bob', 'bob-1', 'mb', 0, 0, 'AWAITING_DOOR', 1)`,
    )
    .run(`job-${outboxId}`, outboxId);
const jobsOwnedBy = (outboxId: string) =>
  count(`SELECT COUNT(*) AS n FROM deposit_jobs WHERE outbox_id = '${outboxId}'`);

it("the erase deletes the deposit jobs of the rows it cancels, and only theirs", async () => {
  seedConversation("g1", "GROUP", [ME, "bob"]);
  await removal("g1", ME, 5);
  f.raw
    .prepare(
      `INSERT INTO outbox (outbox_id, op, idempotency_key, payload, status, attempts, conversation_id, enqueued_at, user_id)
       VALUES ('ob-old', 'dm.send', 'k-old', '{}', 'PENDING', 0, 'g1', ?, ?),
              ('ob-rerequest', 'join-request.create', 'k-re', '{}', 'PENDING', 0, 'g1', '2999-01-01T00:00:00.000Z', ?)`,
    )
    .run(T0, ME, ME);
  jobOf("ob-old");
  jobOf("ob-rerequest");

  expect(await drainConversationWipes(deps())).toMatchObject({ wiped: 1 });
  // MUTATION (the outbox deleted by its own statement): the copy outlives its row for good.
  expect(jobsOwnedBy("ob-old")).toBe(0);
  expect(jobsOwnedBy("ob-rerequest")).toBe(1);
});

it("the past-only erase deletes the deposit jobs of the ended membership's rows", async () => {
  seedConversation("g1", "GROUP", [ME, "bob"]);
  await removal("g1", ME, 5);
  reinvite("g1", 9);
  newMembershipContent("g1");
  jobOf("ob-old-send");
  jobOf("ob-accept");

  expect(await drainConversationWipes(deps())).toMatchObject({ reopened: 1 });
  expect(count(`SELECT COUNT(*) AS n FROM outbox WHERE outbox_id = 'ob-old-send'`)).toBe(0);
  // MUTATION (the outbox deleted by its own statement): the copy outlives its row for good.
  expect(jobsOwnedBy("ob-old-send")).toBe(0);
  expect(jobsOwnedBy("ob-accept")).toBe(1);
});

it("a vanished user's messages in a group with an erase pending are purged all the same", async () => {
  // Only the DMs the purge itself arms keep their rows
  // for the erase. A group's pending erase may be of the past only, and would
  // leave the vanished user's later messages behind.
  seedConversation("g1", "GROUP", [ME, "eve"]);
  await removal("g1", ME, 5);
  reinvite("g1", 9);
  f.raw
    .prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, server_seq)
       VALUES ('eve-later', 'g1', 'eve', 'x', '2999-01-01T00:00:00.000Z', 12)`,
    )
    .run();

  await f.db.runInTransaction(tx => purgeUserLocally("eve", T0, tx, ME));

  expect(hasMessage("eve-later")).toBe(false);
});

it("a boot re-purge while the DM's erase is still pending keeps the rows the erase needs", async () => {
  // The re-purge no longer finds the DM through
  // the peer's membership, and used to delete the rows a pending erase names
  // the peer's file from.
  seedConversation("dm", "DIRECT", [ME, "eve"]);
  await peerVanished("eve", "dm");
  // The first erase cannot delete a file: it stays armed, rows and all.
  const failing = await drainConversationWipes(
    deps({
      removeFile: async () => {
        throw new Error("busy");
      },
    }),
  );
  expect(failing.pending).toBe(1);

  await f.db.runInTransaction(tx => purgeUserLocally("eve", T0, tx, ME));
  expect(hasMessage("m-dm")).toBe(true);

  await drainConversationWipes(deps());
  expect(removed).toContain("cache/ipfs://cid-dm");
  expect(hasMessage("m-dm")).toBe(false);
});

it("a DM erased first by the server's delete, then the vanish: the peer's file still goes", async () => {
  // The vanish fans `conversation.deleted` for the DM; if
  // it applies first, the erase is armed with reason "deleted" and the purge's
  // own arming is a no-op.
  seedConversation("dm", "DIRECT", [ME, "eve"]);
  await f.db.runInTransaction(tx =>
    armConversationWipe(tx, {
      conversationId: "dm",
      userId: ME,
      reason: "deleted",
      markSelfLeft: true,
    }),
  );
  await f.db.runInTransaction(tx => purgeUserLocally("eve", T0, tx, ME));
  expect(hasMessage("m-dm")).toBe(true);

  await drainConversationWipes(deps());
  expect(removed).toContain("cache/ipfs://cid-dm");
});

describe("a vanished member's files in a group (migration 0093)", () => {
  // In a group nothing erases the
  // conversation, and the purge deleted the only rows that named the files.
  const owed = () => count(`SELECT COUNT(*) AS n FROM file_erase_owed`);

  it("are named before the rows go, and deleted by the drain", async () => {
    seedConversation("g1", "GROUP", [ME, "eve"]);
    await f.db.runInTransaction(tx => purgeUserLocally("eve", T0, tx, ME));
    expect(hasMessage("m-g1")).toBe(false);
    expect(owed()).toBe(1);

    expect(await drainOwedFileErases(deps())).toEqual({ erased: 1, pending: 0 });
    expect(removed).toEqual(expect.arrayContaining(["cache/ipfs://cid-g1", "own/g1.jpg"]));
    expect(owed()).toBe(0);
  });

  it("leaves a file another conversation still names (a forward)", async () => {
    seedConversation("g1", "GROUP", [ME, "eve"]);
    seedConversation("g2", "GROUP", [ME, "bob"]);
    f.raw
      .prepare(
        `UPDATE message_attachments SET encrypted_file_url = 'ipfs://cid-g1' WHERE attachment_id = 'a-g2'`,
      )
      .run();
    await f.db.runInTransaction(tx => purgeUserLocally("eve", T0, tx, ME));
    await drainOwedFileErases(deps());
    expect(removed).not.toContain("cache/ipfs://cid-g1");
    expect(removed).toContain("own/g1.jpg");
    expect(owed()).toBe(0);
  });

  it("keeps what it could not delete, for the next drain", async () => {
    seedConversation("g1", "GROUP", [ME, "eve"]);
    await f.db.runInTransaction(tx => purgeUserLocally("eve", T0, tx, ME));
    const failing = await drainOwedFileErases(
      deps({
        removeFile: async () => {
          throw new Error("busy");
        },
      }),
    );
    expect(failing).toEqual({ erased: 0, pending: 1 });
    expect(owed()).toBe(1);
    await drainOwedFileErases(deps());
    expect(owed()).toBe(0);
  });

  it("their messages leave memory before any file is erased", async () => {
    // Re-opening the group painted the purged messages
    // from the warm window and downloaded again the photo just erased.
    seedConversation("g1", "GROUP", [ME, "eve"]);
    const emitted: Array<{ topic: string; payload?: unknown }> = [];
    await f.db.runInTransaction(async tx => {
      const spy = {
        ...tx,
        emit: (topic: string, payload?: unknown) => void emitted.push({ topic, payload }),
      };
      await purgeUserLocally("eve", T0, spy as never, ME);
    });
    const topics = emitted.map(e => e.topic);
    expect(emitted.find(e => e.topic === MESSAGES_PURGED)?.payload).toEqual({
      conversationId: "g1",
      messageIds: ["m-g1"],
    });
    expect(topics.indexOf(MESSAGES_PURGED)).toBeLessThan(topics.indexOf(CONVERSATION_WIPE_ARMED));
  });

  it("a DM with the vanished peer is the conversation erase's, not this list's", async () => {
    seedConversation("dm", "DIRECT", [ME, "eve"]);
    await peerVanished("eve", "dm");
    expect(owed()).toBe(0);
  });
});

describe("avatars an erase owes (migration 0094)", () => {
  // Decrypted avatars sat at the cache root, and no
  // erase reached them — a vanished contact's face, a left group's picture.
  const owedAvatars = () =>
    f.raw
      .prepare(`SELECT key_prefix, exact_keys FROM avatar_erase_owed ORDER BY id`)
      .all() as Array<{ key_prefix: string; exact_keys: string }>;
  const AVATARS = `media/${ME}/avatars/`;
  /** Index entries; a bare key is an avatar's own (its file in the avatars dir). */
  const avatarDeps = (
    entries: Array<string | { key: string; uri: string }>,
    forgotten: string[],
    fail = false,
  ) => ({
    db: f.db,
    mediaAccount: () => ME,
    avatarsDir: () => AVATARS,
    cacheEntries: async () =>
      entries.map(e => (typeof e === "string" ? { key: e, uri: `${AVATARS}${e.length}.jpg` } : e)),
    forgetEntries: async (e: ReadonlyArray<{ key: string; uri: string }>) => {
      if (fail) throw new Error("busy");
      forgotten.push(...e.map(x => x.key));
    },
  });

  it("a vanished contact's are owed by their id, and the public one by its URL", async () => {
    f.raw
      .prepare(
        `INSERT INTO users (user_id, username, profile_picture_url, created_at, updated_at)
           VALUES ('eve', 'eve', 'https://pic/eve.png', '${T0}', '${T0}')`,
      )
      .run();
    seedConversation("g1", "GROUP", [ME, "eve"]);
    await f.db.runInTransaction(tx => purgeUserLocally("eve", T0, tx, ME));
    expect(owedAvatars()).toEqual([
      { key_prefix: "user_avatar_eve_", exact_keys: JSON.stringify(["https://pic/eve.png"]) },
    ]);
    // A boot re-purge, their row gone, still owes the prefix (an avatar may
    // have been cached from a URL learned elsewhere) — not the public URL.
    const emitted: string[] = [];
    await f.db.runInTransaction(async tx => {
      const spy = { ...tx, emit: (topic: string) => void emitted.push(topic) };
      await purgeUserLocally("eve", T0, spy as never, ME);
    });
    expect(owedAvatars()[1]).toEqual({ key_prefix: "user_avatar_eve_", exact_keys: "[]" });
    // Left to the drain that runs anyway: the boot replay of every purge does
    // not start one pass per purged contact.
    expect(emitted).not.toContain(CONVERSATION_WIPE_ARMED);
  });

  it("a conversation erased whole owes its picture, the public one included", async () => {
    seedConversation("g1", "GROUP", [ME, "bob"]);
    f.raw
      .prepare(
        `UPDATE conversations SET avatar_url = 'ipfs://av', public_avatar_cid = 'QmPub' WHERE conversation_id = 'g1'`,
      )
      .run();
    await removal("g1", ME, 5);
    await drainConversationWipes(deps());
    expect(owedAvatars()).toEqual([
      { key_prefix: "avatar_g1_", exact_keys: JSON.stringify(["ipfs://av", "QmPub"]) },
    ]);
  });

  it("forgets every key under the prefix and the exact ones, nothing else", async () => {
    f.raw
      .prepare(
        `INSERT INTO avatar_erase_owed (account_id, key_prefix, exact_keys, armed_at)
         VALUES (?, 'user_avatar_eve_', '["https://pic/eve.png"]', ?)`,
      )
      .run(ME, T0);
    const forgotten: string[] = [];
    const keys = [
      "user_avatar_eve_ipfs://a",
      "user_avatar_eve2_ipfs://b", // another user whose id starts the same
      "https://pic/eve.png",
      "user_avatar_bob_ipfs://c",
    ];
    expect(await drainOwedAvatarErases(avatarDeps(keys, forgotten))).toEqual({
      erased: 1,
      pending: 0,
    });
    expect(forgotten.sort()).toEqual(["https://pic/eve.png", "user_avatar_eve_ipfs://a"]);
    expect(owedAvatars()).toHaveLength(0);
  });

  it("keeps a public avatar another contact still shows (the same picture)", async () => {
    f.raw
      .prepare(
        `INSERT INTO users (user_id, username, profile_picture_url, created_at, updated_at)
         VALUES ('bob', 'bob', 'https://pic/shared.png', ?, ?)`,
      )
      .run(T0, T0);
    f.raw
      .prepare(
        `INSERT INTO avatar_erase_owed (account_id, key_prefix, exact_keys, armed_at)
         VALUES (?, 'user_avatar_eve_', '["https://pic/shared.png"]', ?)`,
      )
      .run(ME, T0);
    const forgotten: string[] = [];
    await drainOwedAvatarErases(
      avatarDeps(["https://pic/shared.png", "user_avatar_eve_x"], forgotten),
    );
    expect(forgotten).toEqual(["user_avatar_eve_x"]);
  });

  it("forgets nothing that is not an avatar, whatever key a contact chose", async () => {
    // A vanished contact set their picture URL to another conversation's
    // attachment CID, and to a voice memo's key: those are index keys too.
    f.raw
      .prepare(
        `INSERT INTO avatar_erase_owed (account_id, key_prefix, exact_keys, armed_at)
         VALUES (?, 'user_avatar_eve_', '["ipfs://cid-other","audio:m-1"]', ?)`,
      )
      .run(ME, T0);
    const forgotten: string[] = [];
    await drainOwedAvatarErases(
      avatarDeps(
        [
          { key: "ipfs://cid-other", uri: `media/${ME}/attachment-x.jpg` },
          { key: "audio:m-1", uri: `media/${ME}/audio-m-1.m4a` },
          "user_avatar_eve_ipfs://a",
        ],
        forgotten,
      ),
    );
    expect(forgotten).toEqual(["user_avatar_eve_ipfs://a"]);
  });

  it("keeps what it could not forget, for the next drain", async () => {
    f.raw
      .prepare(
        `INSERT INTO avatar_erase_owed (account_id, key_prefix, exact_keys, armed_at)
         VALUES (?, 'avatar_g1_', '[]', ?)`,
      )
      .run(ME, T0);
    const failing = await drainOwedAvatarErases(avatarDeps(["avatar_g1_x"], [], true));
    expect(failing).toEqual({ erased: 0, pending: 1 });
    expect(owedAvatars()).toHaveLength(1);
  });
});

describe("a room delete the erase cancels", () => {
  const localDelete = (groupId: string, roomConv: string) =>
    f.db.runInTransaction(tx =>
      new GroupRoomRepository(f.db as never).deleteLocal(`room-${roomConv}`, groupId, tx),
    );
  const stones = () =>
    f.raw
      .prepare(
        `SELECT room_id, local_row IS NOT NULL AS local FROM group_room_tombstones ORDER BY room_id`,
      )
      .all();

  it("removed: the never-sent delete's tombstone goes; one the server announced stays", async () => {
    seedConversation("g1", "GROUP", [ME, "bob"]);
    seedRoom("g1", "r1", [ME, "bob"]);
    await localDelete("g1", "r1");
    f.raw
      .prepare(
        `INSERT INTO group_room_tombstones (room_id, parent_group_id, server_seq, deleted_at, conversation_id)
         VALUES ('room-gone', 'g1', 3, ?, 'r-gone')`,
      )
      .run(T0);

    await removal("g1", ME, 5);
    await drainConversationWipes(deps());

    // MUTATION: the local tombstone left behind — after a re-join it refuses
    // the room the server still holds, on this device alone.
    expect(stones()).toEqual([{ room_id: "room-gone", local: 0 }]);
  });

  it("back in the group: the room whose delete was cancelled comes back", async () => {
    seedConversation("g1", "GROUP", [ME, "bob"]);
    seedRoom("g1", "r1", [ME, "bob"]);
    await localDelete("g1", "r1");

    await removal("g1", ME, 5);
    reinvite("g1", 9);
    await drainConversationWipes(deps());

    // MUTATION: the past-only erase cancelling the delete (its outbox row) and
    // keeping its tombstone — the room is gone here while the group has it.
    expect(
      f.raw.prepare(`SELECT room_id FROM group_rooms WHERE parent_group_id = 'g1'`).all(),
    ).toEqual([{ room_id: "room-r1" }]);
    expect(stones()).toEqual([]);
  });

  it("back in the group: a delete the server acknowledged is not undone", async () => {
    seedConversation("g1", "GROUP", [ME, "bob"]);
    seedRoom("g1", "r1", [ME, "bob"]);
    await localDelete("g1", "r1");
    await f.db.runInTransaction(tx =>
      new GroupRoomRepository(f.db as never).confirmDeleted("room-r1", tx),
    );

    await removal("g1", ME, 5);
    reinvite("g1", 9);
    await drainConversationWipes(deps());

    // MUTATION: confirmDeleted keeping the saved room — the erase restores a
    // room the server deleted, on this device alone.
    expect(
      f.raw.prepare(`SELECT room_id FROM group_rooms WHERE parent_group_id = 'g1'`).all(),
    ).toEqual([]);
  });
});

it("the open chat reads its role fresh when its participants change", () => {
  const src = require("node:fs").readFileSync(
    require("node:path").join(__dirname, "../../src/features/chats/hooks/useChatSubscriptions.ts"),
    "utf8",
  ) as string;
  // MUTATION: the read connection — it may not show the row the close just ended,
  // and the chat stays open on a conversation it is no longer in.
  expect(src).toMatch(/getMyRole\(conversationId, userId, "fresh"\)/);
});

it("a DM the peer closed tells its open chat at the close", async () => {
  seedConversation("dm2", "DIRECT", [ME, "zed"]);
  const heard: string[] = [];
  const off = f.emitter.on("participants_changed:dm2", () => heard.push("participants"));
  await f.db.runInTransaction(tx =>
    eraseDm(tx as never, { selfUserId: ME, conversationId: "dm2", reason: "deleted" }),
  );
  await new Promise(r => setTimeout(r, 0));
  off();
  // MUTATION: eraseDm telling only the list — the open chat stays, empty.
  expect(heard).toEqual(["participants"]);
});

it("the rows that announce the membership's end outlive the erase; the rest of its queue goes", async () => {
  seedConversation("g1", "GROUP", [ME, "bob"]);
  const outbox = new OutboxRepository(f.db as never, ME);
  await f.db.runInTransaction(async tx => {
    await outbox.enqueue(tx, {
      op: "grp.send",
      idempotency_key: "left-behind",
      conversation_id: "g1",
      payload: { conversation_id: "g1" },
    });
    await outbox.enqueue(tx, {
      op: "grp.state",
      idempotency_key: "the-leave",
      conversation_id: "g1",
      payload: { conversation_id: "g1", [ENDS_MEMBERSHIP_KEY]: true },
    });
    await armConversationWipe(tx, {
      conversationId: "g1",
      userId: ME,
      reason: "removed",
      markSelfLeft: true,
    });
  });
  await drainConversationWipes(deps());
  const left = (
    f.raw
      .prepare(`SELECT idempotency_key FROM outbox WHERE conversation_id = 'g1'`)
      .all() as Array<{
      idempotency_key: string;
    }>
  ).map(r => r.idempotency_key);
  // MUTATION: erased with the rest — the members never learn the account left.
  expect(left).toEqual(["the-leave"]);
});
