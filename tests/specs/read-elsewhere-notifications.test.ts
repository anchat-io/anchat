/**
 * Push-notification gaps:
 *
 *   G1. a public group read on one device took down EVERY message notification on the others
 *       (Android: a `badge.sync` of 0, counted from the public groups alone) — the wake now names
 *       the chat read and the device dismisses that chat's notifications only;
 *   G2. a DM or private group read on one device stayed notified on the others — an own-device
 *       read receipt asks a quiet wake, and the pull that applies it takes the chat's
 *       notifications down (`ownReadLanded.ts`);
 *   G7. the first notification of something a pull laid in (a new member's first message, a
 *       group renamed or a room created in the same pull, a chat first laid in) had no names —
 *       the post now carries the names read from the opened rows.
 *
 * RULE: every assertion traces to a sentence in the headers of ownReadLanded.ts,
 * readChatNotifications.ts, depositNotifications.ts, interfaces.ts (`quietWakeOf`) or the Kotlin
 * named below.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { noteOwnReadLanded, OWN_READ_LANDED } from "@/infrastructure/delivery/ownReadLanded";
import {
  dismissOpenedChatNotifications,
  dismissReadChatNotifications,
} from "@/services/readChatNotifications";
import { quietWakeOf } from "@/infrastructure/delivery/interfaces";
import {
  notificationMark,
  owedNotifications,
} from "@/infrastructure/delivery/depositNotifications";

const ME = "me";
const BOB = "bob";
const root = join(__dirname, "..", "..");
const read = (...p: string[]) => readFileSync(join(root, ...p), "utf8");
const NTFY = "modules/anchat-ntfy/android/src/main/java/expo/modules/anchatntfy";

describe("a chat read on another device of the account: its notifications go, no other's", () => {
  let f: LocalDbFixture;
  let heard: unknown[];
  beforeEach(async () => {
    f = await makeLocalDb();
    heard = [];
    f.emitter.declareCommand(OWN_READ_LANDED);
    f.emitter.on(OWN_READ_LANDED, p => heard.push(p));
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
         VALUES ('c1', 'DIRECT', 'ACTIVE', ?, 't', 't')`,
      )
      .run(BOB);
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at)
         VALUES ('p-me', 'c1', ?, 'ACCEPTED', 't')`,
      )
      .run(ME);
    for (const [id, seq, sender] of [
      ["m1", 1, BOB],
      ["m2", 2, BOB],
      ["m3", 3, ME],
    ] as const) {
      f.raw
        .prepare(
          `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, created_seq)
           VALUES (?, 'c1', ?, 'x', 't', ?)`,
        )
        .run(id, sender, seq);
    }
  });
  afterEach(async () => {
    await f.close();
  });
  const readThrough = (messageId: string, seq: number) =>
    f.raw
      .prepare(
        `UPDATE conversation_participants SET last_read_message_id = ?, last_read_seq = ?
          WHERE conversation_id = 'c1' AND user_id = ?`,
      )
      .run(messageId, seq, ME);
  const note = (reader: string, self: string | null = ME) =>
    f.db.runInTransaction(tx => noteOwnReadLanded(tx, "c1", reader, self));
  const settle = () => new Promise(r => setTimeout(r, 0));

  it("everything read: the chat is named, after the commit", async () => {
    readThrough("m2", 2);
    await note(ME);
    await settle();
    expect(heard).toEqual([{ conversationId: "c1" }]);
  });

  it("read up to an earlier message: the newer one's notification stays", async () => {
    readThrough("m1", 1);
    await note(ME);
    await settle();
    // MUTATION: emitted whatever is left — m2's notification, unseen, is taken down.
    expect(heard).toEqual([]);
  });

  it("a peer's read says nothing about this device's notifications", async () => {
    readThrough("m2", 2);
    await note(BOB);
    await note(BOB, null);
    await settle();
    // MUTATION: the reader not compared with this account — bob reading takes ours down.
    expect(heard).toEqual([]);
  });

  it("the three appliers of a read cursor ask, each inside the cursor's transaction", () => {
    // A DM's receipt and a private group's receipt (deposits) apply through one function, which
    // asks after either advance (the cursor on a message, or the position alone); a public
    // group's feed advance asks itself.
    expect(read("src/infrastructure/delivery/dmEventApplier.ts")).toMatch(
      /await applyReadThrough\(\s*tx,/,
    );
    expect(read("src/infrastructure/delivery/groupEventApplier.ts")).toMatch(
      /await applyReadThrough\(\s*tx,/,
    );
    expect(read("src/infrastructure/delivery/readThrough.ts")).toMatch(
      /advanceReadCursor\([\s\S]{0,400}advanceReadPosition\([\s\S]{0,600}\}\s*\/\/ This account read the chat on another device: its notifications here go\.\s*await noteOwnReadLanded\(tx, conversationId, readerUserId, selfUserId\);/,
    );
    expect(read("src/infrastructure/sync/applyHandlers/messages.ts")).toMatch(
      /await noteOwnReadLanded\(tx, conversationId, userId, deps\.selfUserId\(\)\)/,
    );
  });

  it("the composition root takes the named chat down, a command so a batch keeps each id", () => {
    const rootSrc = read("src/infrastructure/CompositionRoot.ts");
    expect(rootSrc).toContain("emitter.declareCommand(OWN_READ_LANDED)");
    expect(rootSrc).toMatch(
      /dismissReadChatNotifications\(conversationId, \{\s*platform: Platform\.OS,\s*dismissAndroid: dismissNtfyConversationNotifications,/,
    );
    // The iPhone's icon follows (Android's is the count of posted notifications).
    expect(read("src/shared/hooks/useNotificationSetup.ts")).toContain(
      "infra.emitter.on(OWN_READ_LANDED, refreshBadge)",
    );
  });
});

describe("taking one chat's notifications down, per platform", () => {
  it("routes Android to the native module and iOS to the delivered notifications", async () => {
    const calls: string[] = [];
    const deps = (platform: string) => ({
      platform,
      dismissAndroid: async (id: string) => {
        calls.push(`android:${id}`);
      },
      dismissIos: async (id: string) => {
        calls.push(`ios:${id}`);
        return 1;
      },
    });
    await dismissReadChatNotifications("c1", deps("android"));
    await dismissReadChatNotifications("c2", deps("ios"));
    expect(calls).toEqual(["android:c1", "ios:c2"]);
    await expect(dismissReadChatNotifications("c3", deps("web"))).rejects.toThrow("web");
  });

  it("iOS finds a room's notification by the room's id (it is told under its group)", () => {
    const src = read("src/services/PushNotificationService.ts");
    const fn = src.slice(src.indexOf("static async dismissNotificationsForConversation"));
    // MUTATION: the conversation id alone — a room read elsewhere stays notified.
    expect(fn.slice(0, 1200)).toMatch(
      /data\?\.conversationId === conversationId \|\|\s*data\?\.roomConversationId === conversationId/,
    );
  });

  it("Android keeps the chat on each notification and cancels by it, never every chat's", () => {
    const n = read(NTFY, "MessageNotifications.kt");
    expect(n).toMatch(
      /\.addExtras\(Bundle\(\)\.apply \{\s*putString\(EXTRA_CONVERSATION_ID, conversationId\)\s*putString\(EXTRA_ROOM_CONVERSATION_ID, roomConversationId\)/,
    );
    const dismiss = n.slice(n.indexOf("fun dismissConversationNotifications"));
    expect(dismiss.slice(0, dismiss.indexOf("\n  }\n"))).toMatch(
      /if \(conv == conversationId \|\| room == conversationId\) \{\s*nm\.cancel\(sbn\.id\)/,
    );
    expect(read(NTFY, "AnchatNtfyModule.kt")).toMatch(
      /AsyncFunction\("dismissConversationNotifications"\) \{ conversationId: String ->\s*MessageNotifications\.dismissConversationNotifications\(context, conversationId,/,
    );
  });
});

describe("an own-device read receipt asks a quiet wake", () => {
  it("a receipt to this account's own device, and nothing else", () => {
    // MUTATION: never quiet — a sibling behind keeps the read chat's notification; quiet for a
    // peer — bob's phone is woken for every read.
    expect(quietWakeOf({ type: "receipt" }, true)).toBe(true);
    expect(quietWakeOf({ type: "group.receipt" }, true)).toBe(true);
    expect(quietWakeOf({ type: "receipt" }, false)).toBe(false);
    expect(quietWakeOf({ type: "group.receipt" }, false)).toBe(false);
    expect(quietWakeOf({ type: "message.new" }, true)).toBe(false);
    expect(quietWakeOf({ type: "reaction.set" }, true)).toBe(false);
  });

  it("the Android deposit wake marked background is pulled like any other, nothing posted", () => {
    const w = read(NTFY, "DepositWake.kt");
    expect(w).toContain('const val KEY_BACKGROUND = "background"');
    const handle = w.slice(w.indexOf("fun handle("), w.indexOf("fun postMessage("));
    // Nothing in the wake's own path posts: the pull decides from what it opened.
    expect(handle).not.toContain("MessageNotifications.post");
    expect(handle).toContain("DepositWakeBus.dispatch(payload)");
    expect(handle).toContain("ctx.startService(intent)");
  });
});

describe("the first notification of what a pull laid in carries its names", () => {
  let f: LocalDbFixture;
  beforeEach(async () => {
    f = await makeLocalDb();
  });
  afterEach(async () => {
    await f.close();
  });
  const user = (id: string, name: string | null) =>
    f.raw
      .prepare(
        `INSERT INTO users (user_id, display_name, is_active, status, created_at, updated_at)
         VALUES (?, ?, 1, 'OFFLINE', 't', 't')`,
      )
      .run(id, name);
  const conv = (id: string, type: string, name: string | null) => {
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model, name)
         VALUES (?, ?, 'ACTIVE', ?, 't', 't', ?, ?)`,
      )
      .run(id, type, BOB, "sender-keys", name);
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at)
         VALUES (?, ?, ?, 'ACCEPTED', 't')`,
      )
      .run(`p-${id}`, id, ME);
  };
  const msg = (id: string, c: string, sender: string) =>
    f.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
         VALUES (?, ?, ?, 'x', 't')`,
      )
      .run(id, c, sender);

  it("names the writer, the chat laid in, a renamed group and a new room from the rows", async () => {
    user("ann", "Ann");
    user("stranger", null);
    conv("g", "GROUP", "Old name");
    const mark = await notificationMark(f.db);
    // All in one pull: a DM laid in, the group renamed, a room created, a new member's message.
    conv("dm", "DIRECT", null);
    f.raw.prepare(`UPDATE conversations SET name = 'Climbers' WHERE conversation_id = 'g'`).run();
    conv("room", "CHANNEL", null);
    f.raw
      .prepare(
        `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
         VALUES ('r', 'room', 'g', 'Trips', ?, 't')`,
      )
      .run(BOB);
    conv("g2", "GROUP", null);
    msg("d1", "dm", "ann");
    msg("g1", "g", "ann");
    msg("r1", "room", "stranger");
    msg("x1", "g2", "ann");
    const owed = await owedNotifications(f.db, ME, mark, await notificationMark(f.db));
    // MUTATION: the names left to the directory (rewritten 750 ms after this post) — each of
    // these first notifications is titled "AnChat" or by the old name, and says "New message".
    expect(owed).toEqual([
      {
        kind: "message",
        conversationId: "dm",
        roomConversationId: null,
        messageId: "d1",
        senderUserId: "ann",
        personName: "Ann",
      },
      {
        kind: "message",
        conversationId: "g",
        roomConversationId: null,
        messageId: "g1",
        senderUserId: "ann",
        personName: "Ann",
        groupName: "Climbers",
      },
      {
        // A stranger's name is not known: left out, never a placeholder.
        kind: "message",
        conversationId: "g",
        roomConversationId: "room",
        messageId: "r1",
        senderUserId: "stranger",
        groupName: "Climbers",
        roomName: "Trips",
      },
      {
        // A group with no name reads as the chat list draws it.
        kind: "message",
        conversationId: "g2",
        roomConversationId: null,
        messageId: "x1",
        senderUserId: "ann",
        personName: "Ann",
        groupName: "Group",
      },
    ]);
  });

  it("the Android composer prefers the opened names to the directory", () => {
    const composer = read(NTFY, "WakeComposer.kt");
    const m = composer.slice(composer.indexOf("private fun composeMessage"));
    // An opened group's message always names its group, a DM's never: that is the kind.
    expect(m).toContain(
      "val direct = if (fromOpenedRow) openedGroup == null else entry?.kind == KIND_DIRECT",
    );
    expect(m).toContain("val groupTitle = openedGroup ?: entry?.title");
    expect(m).toContain("val roomTitle = openedRoom ?: dir?.conversation(room)?.title");
    expect(m).toContain("direct -> openedPerson ?: entry?.title ?: appName");
    // Honoured only for an envelope built from an opened row: a server wake carries no names.
    expect(m).toMatch(/fun opened\(key: String\): String\? = if \(fromOpenedRow\)/);
    const deposit = read(NTFY, "DepositWake.kt");
    expect(deposit).toContain(
      "if (!noMessage && roomName.isNotEmpty()) env.put(WakeComposer.KEY_ROOM_NAME, roomName)",
    );
    expect(deposit).toContain(
      "if (!noMessage && groupName.isNotEmpty()) env.put(WakeComposer.KEY_GROUP_NAME, groupName)",
    );
  });
});

describe("a message already read is never notified by the pull that lays it in", () => {
  // The read and the message are two deposits from two senders: another of the account's devices
  // read the chat, its receipt opened here first and moved the position alone (`readThrough.ts`),
  // the take-down ran then and found nothing, and the message that landed after it was posted,
  // quietly, and never taken down.
  let f: LocalDbFixture;
  beforeEach(async () => {
    f = await makeLocalDb();
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
         VALUES ('c1', 'DIRECT', 'ACTIVE', ?, 't', 't')`,
      )
      .run(BOB);
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at)
         VALUES ('p-me', 'c1', ?, 'ACCEPTED', 't')`,
      )
      .run(ME);
  });
  afterEach(async () => {
    await f.close();
  });
  const position = (seq: number | null, cursor: string | null = null) =>
    f.raw
      .prepare(
        `UPDATE conversation_participants SET last_read_seq = ?, last_read_message_id = ?
          WHERE conversation_id = 'c1' AND user_id = ?`,
      )
      .run(seq, cursor, ME);
  const land = (id: string, seq: number | null) =>
    f.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, created_seq)
         VALUES (?, 'c1', ?, 'x', 't', ?)`,
      )
      .run(id, BOB, seq);
  const owedIds = async (laid: () => void): Promise<(string | null)[]> => {
    const mark = await notificationMark(f.db);
    laid();
    const owed = await owedNotifications(f.db, ME, mark, await notificationMark(f.db));
    return owed.map(n => n.messageId);
  };

  it("a message at or below the read position another device moved is not posted", async () => {
    position(10);
    // MUTATION: the read test dropped from NEW_MESSAGES_SQL — m1 is posted and stays in the tray.
    expect(await owedIds(() => land("m1", 10))).toEqual([]);
    expect(await owedIds(() => land("m0", 7))).toEqual([]);
  });

  it("one past the position is still posted, the newest of the chat", async () => {
    position(10);
    // MUTATION: `<` for `<=` in readAtPositionSql flips the case above; `>=` here hides m2.
    expect(await owedIds(() => (land("m1", 10), land("m2", 11)))).toEqual(["m2"]);
  });

  it("a read position this device does not hold posts as before", async () => {
    // Never read; a cursor message nobody could place; a message with no position of its own.
    expect(await owedIds(() => land("a", 3))).toEqual(["a"]);
    position(null, "gone");
    // MUTATION: the unread rule negated (`NOT pastReadPositionSql`) — the unknowable boundary
    //   reads as read and nothing is ever notified in this chat.
    expect(await owedIds(() => land("b", 4))).toEqual(["b"]);
    position(10);
    // MUTATION: a NULL position compared — the message with none reads as read and is never told.
    expect(await owedIds(() => land("c", null))).toEqual(["c"]);
  });
});

describe("opening a chat takes its notifications down on Android too", () => {
  it("Android goes through the native module by the chat; iOS through the delivered list", async () => {
    const android: string[] = [];
    const ios: string[] = [];
    const deps = (platform: string) => ({
      platform,
      dismissAndroid: async (id: string) => {
        android.push(id);
      },
      dismissIos: async (id: string) => {
        ios.push(id);
        return 1;
      },
    });
    await dismissOpenedChatNotifications("c1", deps("android"));
    await dismissOpenedChatNotifications("c2", deps("ios"));
    expect(android).toEqual(["c1"]);
    expect(ios).toEqual(["c2"]);
  });

  it("the chat screen uses it, never the expo-only remover alone", () => {
    const screen = readFileSync(
      join(__dirname, "../../src/features/chats/screens/ChatScreen.tsx"),
      "utf8",
    );
    // MUTATION: the expo-only remover back — Android's native notifications and badge stay.
    expect(screen).toMatch(/dismissOpenedChatNotifications\(id, \{/);
    expect(screen).toMatch(/dismissAndroid: dismissNtfyConversationNotifications/);
  });

  it("coming to the front clears nothing on Android: only the opened chat's go", () => {
    const setup = readFileSync(
      join(__dirname, "../../src/shared/hooks/useNotificationSetup.ts"),
      "utf8",
    );
    // MUTATION: the foreground clear back — opening the app empties the badge, as it once did.
    expect(setup).not.toMatch(/clearNtfyMessageNotifications/);
  });
});
