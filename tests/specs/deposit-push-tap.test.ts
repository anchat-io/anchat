/**
 * A tap on an iOS `deposit` push goes where what arrived is. The push
 * names no conversation; a tap used to open the app and stop there, where
 * `main` opened the chat.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { logger } from "@/infrastructure/logger";
import {
  DEPOSIT_TAP_BUDGET_MS,
  depositTapHintRoute,
  placeOfDepositTap,
} from "@/infrastructure/delivery/depositTap";
import {
  notificationMark,
  type NotificationMark,
} from "@/infrastructure/delivery/depositNotifications";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const ROOT = join(__dirname, "..", "..");
const ME = "me";
const BOB = "bob";

let f: LocalDbFixture;
beforeEach(async () => {
  f = await makeLocalDb();
});
afterEach(async () => {
  await f.close();
});

const conv = (id: string, mine: string) => {
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
       VALUES (?, 'DIRECT', 'ACTIVE', ?, 't', 't')`,
    )
    .run(id, BOB);
  f.raw
    .prepare(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at)
       VALUES (?, ?, ?, ?, 't')`,
    )
    .run(`p-${id}`, id, ME, mine);
};
const msg = (id: string, c: string, sender: string) =>
  f.raw
    .prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
       VALUES (?, ?, ?, 'x', 't')`,
    )
    .run(id, c, sender);

let away: NotificationMark | null = null;
const tap = (pull: () => void, serving = true) =>
  placeOfDepositTap({
    db: f.db,
    selfUserId: ME,
    awayMark: () => away,
    whenServing: async () => serving,
    pull: async () => pull(),
  });
/** The person leaves the app now: what lands after this is new. */
const leave = async () => {
  away = await notificationMark(f.db);
};
beforeEach(() => {
  away = null;
});

describe("a tap on a deposit push", () => {
  it("opens the chat of the newest message the pull brought, at that message", async () => {
    conv("dm-a", "ACCEPTED");
    conv("dm-b", "ACCEPTED");
    msg("old", "dm-a", BOB);
    // MUTATION: no pull before deciding — the message the push was for is not
    // here yet, and the tap opens an older chat.
    const place = await tap(() => {
      msg("a1", "dm-a", BOB);
      msg("b1", "dm-b", BOB);
    });
    expect(place).toEqual({
      kind: "chat",
      conversationId: "dm-b",
      roomConversationId: null,
      messageId: "b1",
    });
  });

  it("opens the requests page when only a request arrived", async () => {
    const place = await tap(() => conv("req", "PENDING"));
    expect(place).toEqual({ kind: "requests" });
  });

  it("what the app already pulled after the person left still decides (a warm app's own pull)", async () => {
    conv("dm-a", "ACCEPTED");
    msg("old", "dm-a", BOB);
    await leave();
    // The foreground pull ran before the tap handler: the row is already here.
    msg("a1", "dm-a", BOB);
    msg("mine", "dm-a", ME);
    // MUTATION: the mark taken at the tap — nothing is new, and the tap guesses.
    expect(await tap(() => undefined)).toEqual({
      kind: "chat",
      conversationId: "dm-a",
      roomConversationId: null,
      messageId: "a1",
    });
  });

  it("nothing new since the person left: the chats list, never a guessed chat", async () => {
    conv("dm-a", "ACCEPTED");
    msg("a1", "dm-a", BOB);
    await leave();
    // MUTATION: a fallback to the newest message held — a tap opens a chat the
    // push was not for.
    expect(await tap(() => undefined)).toEqual({ kind: "none" });
  });

  it("a mailbox that cannot be pulled in time still decides from what arrived since leaving", async () => {
    conv("dm-a", "ACCEPTED");
    await leave();
    msg("a1", "dm-a", BOB);
    let pulled = false;
    const place = await tap(() => {
      pulled = true;
    }, false);
    expect(pulled).toBe(false);
    expect(place).toEqual({
      kind: "chat",
      conversationId: "dm-a",
      roomConversationId: null,
      messageId: "a1",
    });
  });

  it("a pull that throws is said by name and what arrived since leaving still decides", async () => {
    conv("dm-a", "ACCEPTED");
    await leave();
    msg("a1", "dm-a", BOB);
    (logger.warn as jest.Mock).mockClear();
    // MUTATION: the pull awaited bare — offline it throws, the tap rejects and
    // opens nothing, though the chat is held.
    const place = await placeOfDepositTap({
      db: f.db,
      selfUserId: ME,
      awayMark: () => away,
      whenServing: async () => true,
      pull: async () => {
        throw new Error("socket lost");
      },
    });
    expect(place).toEqual({
      kind: "chat",
      conversationId: "dm-a",
      roomConversationId: null,
      messageId: "a1",
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "push_tap.deposit_pull_failed",
      expect.objectContaining({ error: "socket lost" }),
    );
  });

  it("a pull that never settles is outlasted by what is left of the budget", async () => {
    conv("dm-a", "ACCEPTED");
    await leave();
    msg("a1", "dm-a", BOB);
    (logger.warn as jest.Mock).mockClear();
    // The wait for the mailbox took the whole budget: nothing is left to pull in.
    const clock = [0, DEPOSIT_TAP_BUDGET_MS];
    // MUTATION: no race — the tap waits on a pull that never answers.
    const place = await placeOfDepositTap({
      db: f.db,
      selfUserId: ME,
      awayMark: () => away,
      whenServing: async () => true,
      pull: () => new Promise<void>(() => undefined),
      now: () => clock.shift() ?? DEPOSIT_TAP_BUDGET_MS,
    });
    expect(place).toEqual({
      kind: "chat",
      conversationId: "dm-a",
      roomConversationId: null,
      messageId: "a1",
    });
    expect(logger.warn).toHaveBeenCalledWith("push_tap.deposit_pull_timeout", expect.anything());
  });

  it("a room's message opens the room in its group, as a server wake names it", async () => {
    for (const [id, type] of [
      ["g", "GROUP"],
      ["room", "CHANNEL"],
    ] as const) {
      f.raw
        .prepare(
          `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
           VALUES (?, ?, 'ACTIVE', ?, 't', 't', 'sender-keys')`,
        )
        .run(id, type, BOB);
      f.raw
        .prepare(
          `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at)
           VALUES (?, ?, ?, 'ACCEPTED', 't')`,
        )
        .run(`p-${id}`, id, ME);
    }
    f.raw
      .prepare(
        `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
         VALUES ('r1', 'room', 'g', 'Room', ?, 't')`,
      )
      .run(BOB);
    // MUTATION: the room dropped from the place — the tap opens the group's General.
    expect(await tap(() => msg("r-1", "room", BOB))).toEqual({
      kind: "chat",
      conversationId: "g",
      roomConversationId: "room",
      messageId: "r-1",
    });
  });

  it("nothing at all goes nowhere", async () => {
    expect(await tap(() => undefined)).toEqual({ kind: "none" });
  });
});

describe("a composed notification's tap opens the chat it names", () => {
  const hook = readFileSync(join(ROOT, "src/shared/hooks/useAppLifecycle.ts"), "utf8");

  it("reads the hint: a conversation id opens its chat, nothing else does", () => {
    expect(depositTapHintRoute("dm-1")).toBe("/chat/dm-1");
    // MUTATION: a non-string or empty hint routed — a malformed push opens a chat of "undefined".
    for (const bad of [undefined, null, "", 7, {}]) expect(depositTapHintRoute(bad)).toBeNull();
  });

  it("a notification of requests or invitations opens the requests, whatever chat it names", () => {
    // MUTATION: the told hint ignored — an invitation (it names no chat) lands on the chats list.
    expect(depositTapHintRoute(undefined, undefined, "invitation")).toBe("/message-requests");
    expect(depositTapHintRoute("", "", "request")).toBe("/message-requests");
    // Only the two kinds the extension writes; anything else is no hint.
    for (const bad of ["", "message", 1, {}, null]) {
      expect(depositTapHintRoute(undefined, undefined, bad)).toBeNull();
      expect(depositTapHintRoute("dm-1", undefined, bad)).toBe("/chat/dm-1");
    }
  });

  it("a room's notification opens that room in its group", () => {
    // MUTATION: the room hint dropped — the tap opens the group's General, not the room.
    expect(depositTapHintRoute("g-1", "room-1")).toBe("/chat/g-1?roomConversationId=room-1");
    // An empty room is the group itself, never `?roomConversationId=`.
    expect(depositTapHintRoute("g-1", "")).toBe("/chat/g-1");
    // The extension carries the room where the app reads the wake from.
    const ext = readFileSync(join(ROOT, "native/ios-nse/NotificationService.swift"), "utf8");
    expect(ext).toContain('carried["roomConversationId"] = roomConversationId ?? ""');
    // A deposit naming a ROOM is told as its group's: the teller looks a room up by its parent.
    const teller = readFileSync(join(ROOT, "native/ios-nse/DepositTeller.swift"), "utf8");
    // MUTATION: only `directory.group(id)` — a room's deposit falls to the sender's DIRECT chat.
    expect(teller).toMatch(
      /room\.kind == WakeComposer\.kindRoom[\s\S]*directory\.group\(parentId\)/,
    );
  });

  it("is read after the account check and before any pull, with the old way when absent", () => {
    const open = hook.slice(
      hook.indexOf("async function openDepositTap"),
      hook.indexOf("const place = await placeOfDepositTap"),
    );
    // The account check every tap path runs (by the wake's tag, `tapAccountSignedIn`).
    const account = open.indexOf('const self = await tapAccountSignedIn(data, "deposit");');
    const hint = open.indexOf(
      "depositTapHintRoute(data.conversationId, data.roomConversationId, data.told)",
    );
    expect(account).toBeGreaterThan(-1);
    // MUTATION: the hint read before the account check — a push for another account opens its chat here.
    expect(hint).toBeGreaterThan(account);
    expect(open).toMatch(
      // Through the guard every tap that names a conversation passes.
      // A hinted chat not held yet falls to the pull.
      /if \(hinted\) \{[\s\S]*if \(await openTapRoute\(router, hinted, data, "tell_caller"\)\) return;/,
    );
    // The extension writes it where the app reads the wake from.
    const ext = readFileSync(join(ROOT, "native/ios-nse/NotificationService.swift"), "utf8");
    expect(ext).toContain('carried["conversationId"] = conversationId');
  });

  it("the pulled place carries its room into the route", () => {
    const pulled = hook.slice(hook.indexOf("const place = await placeOfDepositTap"));
    // MUTATION: the room left out of the URL — a room's message opens its group's General.
    expect(pulled).toMatch(
      /resolvePushTapRoute\(\{\s*conversationId: place\.conversationId,\s*roomConversationId: place\.roomConversationId \?\? undefined,/,
    );
  });
});

describe("both iOS tap paths send a deposit there", () => {
  const hook = readFileSync(join(ROOT, "src/shared/hooks/useAppLifecycle.ts"), "utf8");

  it("the cold start and the running app", () => {
    // MUTATION: one path left on resolvePushTapRoute — a deposit has no
    // conversation, and the tap stops at the app.
    expect(
      hook.match(
        /type === "deposit"\) \{\s*(\/\/[^\n]*\s*)*(isNavigating\.current = true;\s*)?try \{\s*await openDepositTap\(/g,
      ),
    ).toHaveLength(2);
  });

  it("both give the navigation flag back whatever the tap does", () => {
    // MUTATION: the cold start resets the flag after the await, not in a finally
    // — a rejection leaves it set and every later tap is ignored.
    expect(
      hook.match(
        /await openDepositTap\(router, data as PushTapData\);\s*\} finally \{\s*isNavigating\.current = false;/g,
      ),
    ).toHaveLength(2);
  });
});
