/**
 * The join floor of a private group, read from its LOG: a member's floor is the
 * rev of the entry that invited it, and a message carries the log head it was sealed at. A
 * message sealed below this account's own floor is never stored (`GROUP_BELOW_FLOOR`).
 */
import { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import { MessagePinRepository } from "@/data/repositories/MessagePinRepository";
import { MessageReactionRepository } from "@/data/repositories/MessageReactionRepository";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { privateJoinFloor } from "@/data/repositories/groupJoinFloor";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { encodeGroupMessage, readGroupContent } from "@/data/crypto/v2/groupEvent";
import { groupContentAppliers } from "@/infrastructure/delivery/groupEventApplier";
import { POSITION_PER_MS } from "@/infrastructure/delivery/dmClock";
import { logger } from "@/infrastructure/logger";
import { CONV, T0, world } from "../helpers/groupFixtures";
import { heldAs } from "../helpers/privateGroupRuntime";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

/** `mem` was invited by the entry at rev 4 of this fixture's log. */
const INVITE_REV = 4;
const ROOM = "room-1";
let db: TestDb;
let warn: jest.SpyInstance;

beforeEach(() => {
  db = makeTestDb();
  warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
  db.close();
});

const tx = <T>(fn: (t: never) => Promise<T>) => db.runInTransaction(t => fn(t as never));

/** The log as `self` holds it, with `mem`'s invite recorded at INVITE_REV and the genesis by `own`. */
async function holdLog(self: string): Promise<void> {
  await heldAs(db, self, world().chain);
  db.raw
    .prepare(
      `INSERT INTO group_log_peers (conversation_id, account_id, keys_revoked, invite_rev)
       VALUES (?, 'mem', 0, ?)`,
    )
    .run(CONV, INVITE_REV);
  db.raw
    .prepare(
      `INSERT INTO group_log_entries (conversation_id, rev, entry_hash, verdict, reason,
         author_user_id, intent_id, link_kind, has_set, receipt)
       VALUES (?, 0, ?, 'applied', NULL, 'own', NULL, 'genesis', 1, '')`,
    )
    .run(CONV, "0".repeat(64));
}

describe("the floor, from the log", () => {
  it("is the rev of the entry that invited the member; none for the creator; unknown otherwise", async () => {
    await holdLog("mem");
    expect(await tx(t => privateJoinFloor(t, CONV, "mem"))).toEqual({
      kind: "at",
      rev: INVITE_REV,
    });
    // The creator was listed by the genesis, never invited: no floor, which is not a floor of 0.
    expect(await tx(t => privateJoinFloor(t, CONV, "own"))).toEqual({ kind: "none" });
    // No invite recorded for the account: unknown, never "none".
    expect(await tx(t => privateJoinFloor(t, CONV, "stranger"))).toEqual({ kind: "unknown" });
  });

  it("a room's floor is its group's, read from the parent's log", async () => {
    await holdLog("mem");
    db.raw
      .prepare(
        `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
         VALUES ('r1', ?, ?, 'Room', 'own', 't')`,
      )
      .run(ROOM, CONV);
    // MUTATION: the room read as its own log — no invite under its id, the floor is unknown.
    expect(await tx(t => privateJoinFloor(t, ROOM, "mem"))).toEqual({
      kind: "at",
      rev: INVITE_REV,
    });
  });
});

describe("the group message applier", () => {
  const own = {
    sealForSelf: async (text: string) => `self:${text}`,
    sealAttachmentKey: async (h: string) => h,
  };
  const membership = {
    head: async () => ({ members: [] }),
    removedAtMs: async () => null,
    knownBehind: async () => false,
    position: async () => null,
  };
  const apply = async (messageId: string, rev: number | null, who = "mem") => {
    const position = (T0 + 5 * 60_000) * POSITION_PER_MS;
    const infra = {
      messageRepo: new MessageRepository(db as never),
      attachmentRepo: new AttachmentRepository(db as never),
      reactionRepo: new MessageReactionRepository(db as never),
      messagePinRepo: new MessagePinRepository(db as never),
      participantRepo: new ConversationParticipantRepository(db as never),
      directCrypto: own,
    };
    const applier = new Map(
      groupContentAppliers({
        infra: () => infra as never,
        onMessageCardKey: async () => undefined,
        membership: membership as never,
        selfUserId: who,
      }),
    ).get("group.message.new")!;
    const read = readGroupContent(
      encodeGroupMessage(
        {
          suite: CURRENT_SUITE.id,
          senderUserId: "adm",
          conversationId: CONV,
          messageId,
          versionId: "b".repeat(32),
          purpose: "message",
          sentAtMs: Math.floor(position / POSITION_PER_MS),
          addressed: [],
          rosterVersions: [],
        },
        {
          text: "hi",
          position,
          ...(rev !== null ? { logAt: { rev, entryHash: "a".repeat(64) } } : {}),
          meta: { contentType: "TEXT", replyToMessageId: null, metadata: null },
        },
      ),
    );
    await tx(t =>
      applier.apply(
        {
          type: "group.message.new",
          eventId: "e".repeat(32),
          conversationId: CONV,
          position,
          depositKind: 0x20,
          body: read,
          sender: { userId: "adm", deviceId: "d" },
          sealedAtMs: Date.now(),
          depositedMin: 1,
          mailboxSeq: 1,
        } as never,
        t,
      ),
    );
  };
  const held = (id: string) =>
    db.raw.prepare(`SELECT message_id FROM messages WHERE message_id = ?`).get(id);

  it("drops a deposit sealed below the invite's rev by name, stores one at or above it", async () => {
    await holdLog("mem");
    await apply("early", INVITE_REV - 1);
    // MUTATION: the check dropped — a message from before the invite is stored and shown.
    expect(held("early")).toBeUndefined();
    expect(
      warn.mock.calls.some(
        ([n, f]) => n === "group.event_dropped" && f.reason === "GROUP_BELOW_FLOOR",
      ),
    ).toBe(true);
    await apply("at", INVITE_REV);
    expect(held("at")).toBeDefined();
  });

  it("a group message without its log position is malformed, never stored", async () => {
    await holdLog("mem");
    await apply("nowhere", null);
    expect(held("nowhere")).toBeUndefined();
  });

  it("judges the account's own floor: the creator drops nothing", async () => {
    await holdLog("own");
    await apply("early", 0, "own");
    expect(held("early")).toBeDefined();
  });
});
