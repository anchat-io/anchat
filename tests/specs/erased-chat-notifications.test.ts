/**
 * Seen on a phone: a private group's message notification had been posted; the user
 * left the group (`glog.group_erased reason removed`, `conversation.wipes_drained wiped 1`); the
 * notification stayed, and its tap opened the erased conversation, empty ("message unavailable",
 * listLen 0).
 *
 * The end state, held here:
 *   - an erase takes the conversation's posted notifications down (the drain's own spec,
 *     conversation-wipe.test.ts, holds WHEN; this one holds HOW, per platform);
 *   - an account erase takes every posted notification down (account-teardown-call-order);
 *   - a tap that names a conversation this device does not hold — erased, or never known — lands
 *     on the chats list, said by name; every tap path goes through that one guard.
 *
 * RULE: every assertion traces to a sentence in the headers of erasedChatNotifications.ts or
 * pushTapConversation.ts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const mockLog: { msg: string; fields?: Record<string, unknown> }[] = [];
const mockPresented = jest.fn();
const mockDismiss = jest.fn();
// PushNotificationService's neighbours that cannot load under Node; the remover uses none of them.
jest.mock("expo-device", () => ({ isDevice: true }));
jest.mock("@/infrastructure/permissions", () => ({ status: jest.fn() }));
jest.mock("@/infrastructure/infraSingleton", () => ({ tryGetLocalFirstInfra: () => null }));
jest.mock("expo-notifications", () => ({
  getPresentedNotificationsAsync: () => mockPresented(),
  dismissNotificationAsync: (id: string) => mockDismiss(id),
}));
jest.mock("@/infrastructure/logger", () => ({
  logger: {
    debug: () => undefined,
    info: (msg: string, fields?: Record<string, unknown>) => mockLog.push({ msg, fields }),
    warn: (msg: string, fields?: Record<string, unknown>) => mockLog.push({ msg, fields }),
    error: (msg: string) => mockLog.push({ msg }),
  },
}));

import {
  dismissErasedAccountNotifications,
  dismissErasedChatNotifications,
} from "@/services/erasedChatNotifications";
import {
  CHATS_LIST_ROUTE,
  guardConversationTap,
  stackForTap,
  tapConversationState,
  tapSessionOf,
  type TapConversationState,
  type TapSession,
} from "@/infrastructure/notify/pushTapConversation";
import { PushNotificationService } from "@/services/PushNotificationService";

const ME = "me";
const T0 = "2026-11-19T10:00:00.000Z";

beforeEach(() => {
  mockLog.length = 0;
});

describe("an erased conversation's notifications, per platform", () => {
  it("Android takes the chat's down through the native module, iOS through the delivered list", async () => {
    const android: string[] = [];
    const ios: string[] = [];
    const deps = (platform: string) => ({
      platform,
      dismissAndroid: async (id: string) => void android.push(id),
      dismissIos: async (id: string) => {
        ios.push(id);
        return 1;
      },
    });

    await dismissErasedChatNotifications("g1", deps("android"));
    await dismissErasedChatNotifications("g2", deps("ios"));

    // MUTATION: the platforms swapped, or one of them skipped.
    expect(android).toEqual(["g1"]);
    expect(ios).toEqual(["g2"]);
    // Logged by name, never with the erased conversation's id.
    const lines = mockLog.filter(l => l.msg === "notify.erased_chat_dismissed");
    expect(lines).toHaveLength(2);
    // MUTATION: the conversation id in the line.
    expect(JSON.stringify(lines)).not.toMatch(/g1|g2/);
  });

  it("a failure is thrown to the caller, never swallowed", async () => {
    await expect(
      dismissErasedChatNotifications("g1", {
        platform: "android",
        dismissAndroid: async () => {
          throw new Error("the AnchatNtfy module is not in this build");
        },
        dismissIos: async () => 0,
      }),
    ).rejects.toThrow("AnchatNtfy");
    await expect(
      dismissErasedChatNotifications("g1", {
        platform: "web",
        dismissAndroid: async () => undefined,
        dismissIos: async () => 0,
      }),
    ).rejects.toThrow("no notifications on web");
  });

  it("an account erase clears every message notification on its platform", async () => {
    const calls: string[] = [];
    const deps = (platform: string) => ({
      platform,
      clearAndroid: async () => void calls.push("android"),
      clearIos: async () => void calls.push("ios"),
    });
    await dismissErasedAccountNotifications(deps("android"));
    await dismissErasedAccountNotifications(deps("ios"));
    // MUTATION: one platform cleared on both.
    expect(calls).toEqual(["android", "ios"]);
    // Not logged here: the teardown says it through teardownLog (silent in a shipped build).
    expect(mockLog).toEqual([]);
  });
});

describe("what this device holds of a conversation a tap names", () => {
  let f: LocalDbFixture;
  beforeEach(async () => {
    f = await makeLocalDb();
  });
  afterEach(() => f.close());

  const seed = (id: string, type: "GROUP" | "DIRECT") => {
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, type, ME, T0, T0);
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at, server_seq)
         VALUES (?, ?, ?, ?, 5)`,
      )
      .run(`${id}:${ME}`, id, ME, T0);
  };
  // The erase as the drain leaves it: the membership closed at the seq the wipe was armed for,
  // the wipe stamped.
  const erase = (id: string) => {
    f.raw
      .prepare(`UPDATE conversation_participants SET left_at = ? WHERE conversation_id = ?`)
      .run(T0, id);
    f.raw
      .prepare(
        `INSERT INTO conversation_wipes (conversation_id, user_id, reason, member_seq, armed_at, wiped_at)
         VALUES (?, ?, 'removed', 5, ?, ?)`,
      )
      .run(id, ME, T0, T0);
  };
  const state = (id: string) => tapConversationState(f.db as never, id);

  it("held, erased (the tombstone stays), or unknown", async () => {
    seed("g1", "GROUP");
    seed("g2", "GROUP");
    erase("g2");
    seed("dm", "DIRECT");
    erase("dm");

    expect(await state("g1")).toBe("held");
    // MUTATION: the tombstone row read as held — a tap on its notification opens the erased chat.
    expect(await state("g2")).toBe("erased");
    expect(await state("dm")).toBe("erased");
    // MUTATION: a missing row read as held.
    expect(await state("nowhere")).toBe("unknown");
  });

  it("a group the account came back to is held again", async () => {
    seed("g1", "GROUP");
    erase("g1");
    // A re-invite moves the membership's seq (`isConversationClosed`).
    f.raw
      .prepare(
        `UPDATE conversation_participants SET left_at = NULL, server_seq = 9 WHERE conversation_id = 'g1'`,
      )
      .run();
    expect(await state("g1")).toBe("held");
  });
});

describe("where a tap that names a conversation lands", () => {
  const states = (map: Record<string, TapConversationState>) => ({
    stateOf: async (id: string) => map[id] ?? "unknown",
  });

  it("opens a held chat, and lands on the chats list for an erased or unknown one", async () => {
    const url = "/chat/g1?messageId=m1";
    expect(await guardConversationTap(url, { conversationId: "g1" }, states({ g1: "held" }))).toBe(
      url,
    );
    // MUTATION: the state not checked — the erased chat opens, empty.
    expect(
      await guardConversationTap(url, { conversationId: "g1" }, states({ g1: "erased" })),
    ).toBe(CHATS_LIST_ROUTE);
    expect(await guardConversationTap(url, { conversationId: "g1" }, states({}))).toBe(
      CHATS_LIST_ROUTE,
    );
    const gone = mockLog.filter(l => l.msg === "push_tap.conversation_gone");
    expect(gone.map(l => l.fields)).toEqual([
      { state: "erased", room: false },
      { state: "unknown", room: false },
    ]);
  });

  it("a room erased inside a held group, and a Space's group route, are judged too", async () => {
    const room = "/chat/g1?messageId=m1&roomConversationId=r1";
    expect(
      await guardConversationTap(
        room,
        { conversationId: "g1", roomConversationId: "r1" },
        states({ g1: "held", r1: "erased" }),
      ),
    ).toBe(CHATS_LIST_ROUTE);
    expect(
      await guardConversationTap("/group/g1", { conversationId: "g1" }, states({ g1: "erased" })),
    ).toBe(CHATS_LIST_ROUTE);
  });

  it("a route that opens no conversation is not touched", async () => {
    const never = { stateOf: async (): Promise<TapConversationState> => "unknown" };
    for (const url of ["/calls", "/settings", "/message-requests", "/"]) {
      expect(await guardConversationTap(url, { conversationId: "g1" }, never)).toBe(url);
    }
  });

  it("every tap path in the app goes through the guard", () => {
    // The cold start, the expo listener, the Android ntfy tap and the deposit tap: a chat route
    // reaches the navigator only through `openTapRoute`, which asks the guard.
    const code = readFileSync(
      join(__dirname, "..", "..", "src", "shared", "hooks", "useAppLifecycle.ts"),
      "utf8",
    );
    const direct = code.match(/navigateToPushRoute\(router, (url|hinted)\)/g) ?? [];
    // MUTATION: a tap path left calling the navigator with the resolved route directly.
    // Two are allowed: `openTapRoute`'s own (a route that opens no conversation), and the
    // requests inbox's.
    expect(direct).toEqual([
      "navigateToPushRoute(router, url)",
      "navigateToPushRoute(router, url)",
    ]);
    expect(code).toMatch(
      /if \(!tapOpensConversation\(url\)\) \{\s*navigateToPushRoute\(router, url\);/,
    );
    expect(code).toMatch(
      /const url = resolvePushTapRoute\(\{ type: "message_request" \}\);\s*if \(url\) navigateToPushRoute\(router, url\);/,
    );
  });
});

// The tap's stack wait was a 20 s timer — a cold start behind the app lock, or a slow
// build, landed a hinted tap on the chats list. It is decided by a fact now.
describe("the stack a tap waits for", () => {
  function source(initial: { stack: string | null; session: TapSession }) {
    let stack = initial.stack;
    let session = initial.session;
    const stackListeners = new Set<() => void>();
    const authListeners = new Set<() => void>();
    return {
      src: {
        current: () => stack,
        onChange: (l: () => void) => {
          stackListeners.add(l);
          return () => stackListeners.delete(l);
        },
        session: () => session,
        onAuthChange: (l: () => void) => {
          authListeners.add(l);
          return () => authListeners.delete(l);
        },
      },
      build: (s: string) => {
        stack = s;
        stackListeners.forEach(l => l());
      },
      settle: (next: TapSession) => {
        session = next;
        authListeners.forEach(l => l());
      },
      signOut: () => {
        session = "signed_out";
        authListeners.forEach(l => l());
      },
      listening: () => stackListeners.size + authListeners.size,
    };
  }

  it("waits, with no timer, until the stack is built", async () => {
    jest.useFakeTimers();
    try {
      const s = source({ stack: null, session: "signed_in" });
      let got: string | null | undefined;
      void stackForTap(s.src).then(v => (got = v));
      // A minute behind the lock: still waiting, not given up.
      // MUTATION: a timer back in the wait — the tap lands on the chats list after it.
      await jest.advanceTimersByTimeAsync(60_000);
      expect(got).toBeUndefined();
      s.build("stack");
      await Promise.resolve();
      expect(got).toBe("stack");
      expect(s.listening()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it("ends with nothing when nobody is signed in, now or while it waits", async () => {
    expect(await stackForTap(source({ stack: null, session: "signed_out" }).src)).toBeNull();
    const s = source({ stack: null, session: "signed_in" });
    const waiting = stackForTap(s.src);
    s.signOut();
    // MUTATION: the sign-out not heard — the tap waits for ever.
    expect(await waiting).toBeNull();
    expect(s.listening()).toBe(0);
  });

  // An Android cold-start tap is read once, on mount, maybe while the session is
  // still being restored (`loading`). Read as signed out, it was dropped.
  it("a tap during the restore waits for the session, then is routed; signed out, it is refused", async () => {
    expect(tapSessionOf("loading", false)).toBe("settling");
    expect(tapSessionOf("pending_encryption", false)).toBe("settling");
    expect(tapSessionOf("authenticated", false)).toBe("signed_in");
    expect(tapSessionOf("authenticated", true)).toBe("signed_out");
    expect(tapSessionOf("unauthenticated", false)).toBe("signed_out");

    const restored = source({ stack: null, session: "settling" });
    let got: string | null | undefined;
    void stackForTap(restored.src).then(v => (got = v));
    await Promise.resolve();
    // MUTATION: `settling` read as signed out — the tap ends now with nothing (a regression
    // once seen).
    expect(got).toBeUndefined();
    restored.settle("signed_in");
    await Promise.resolve();
    expect(got).toBeUndefined();
    restored.build("stack");
    await Promise.resolve();
    expect(got).toBe("stack");

    const refused = source({ stack: null, session: "settling" });
    const waiting = stackForTap(refused.src);
    refused.settle("signed_out");
    expect(await waiting).toBeNull();
  });

  it("every tap path waits for the session; the cold start refuses only a signed-out one, by name", () => {
    const code = readFileSync(
      join(__dirname, "..", "..", "src", "shared", "hooks", "useAppLifecycle.ts"),
      "utf8",
    );
    // MUTATION: the cold start bails on any status but `authenticated` — its tap is lost.
    expect(code).not.toMatch(/status !== "authenticated"/);
    expect(code).toMatch(
      /tapSessionOf\(authStore\.getState\(\)\.status, authStore\.getIsLoggingOut\(\)\) === "signed_out"\) \{\s*logger\.info\("push_tap\.refused"/,
    );
    // Every tap's account check (the deposit's included) reads the account only once the
    // session settled (`tapAccountSignedIn`).
    const check = code.slice(code.indexOf("async function tapAccountSignedIn"));
    expect(check.indexOf("await stackOfSignedIn()")).toBeGreaterThan(-1);
    expect(check.indexOf("await stackOfSignedIn()")).toBeLessThan(
      check.indexOf("authStore.getState().userId"),
    );
    // openTapRoute waits before any route, a conversation's or not.
    const open = code.slice(code.indexOf("async function openTapRoute"));
    expect(open.indexOf("await stackOfSignedIn()")).toBeLessThan(
      open.indexOf("tapOpensConversation(url)"),
    );
  });

  it("reads what the device holds on the write connection", () => {
    // The read connection lags; a tap right after an erase read "held".
    const code = readFileSync(
      join(__dirname, "..", "..", "src", "infrastructure", "notify", "pushTapConversation.ts"),
      "utf8",
    );
    // MUTATION: `db.get` (the read connection) back in `tapConversationState`.
    expect(code).toContain("db.getFresh<T>(sql, args)");
    expect(code).not.toMatch(/\bdb\.get</);
  });
});

// The iPhone's remover answered 0 both for "none posted" and for "the OS refused".
describe("the iPhone's remover of a chat's notifications", () => {
  beforeEach(() => {
    mockPresented.mockReset();
    mockDismiss.mockReset();
  });
  const posted = (id: string, data: Record<string, unknown>) => ({
    request: { identifier: id, content: { data } },
  });

  it("answers how many went, 0 when none was posted", async () => {
    mockPresented.mockResolvedValue([
      posted("n1", { conversationId: "g1" }),
      posted("n2", { conversationId: "g2", roomConversationId: "r1" }),
      posted("n3", { conversationId: "other" }),
    ]);
    mockDismiss.mockResolvedValue(undefined);
    expect(await PushNotificationService.dismissNotificationsForConversation("g1")).toBe(1);
    expect(await PushNotificationService.dismissNotificationsForConversation("r1")).toBe(1);
    expect(mockDismiss.mock.calls).toEqual([["n1"], ["n2"]]);
    mockPresented.mockResolvedValue([]);
    expect(await PushNotificationService.dismissNotificationsForConversation("g1")).toBe(0);
  });

  it("throws what the OS refused, never answers it as 0", async () => {
    mockPresented.mockRejectedValue(new Error("notification center unavailable"));
    // MUTATION: the try/catch back — the refusal reads as "none posted" and the debt is paid.
    await expect(PushNotificationService.dismissNotificationsForConversation("g1")).rejects.toThrow(
      "notification center unavailable",
    );
    mockPresented.mockResolvedValue([posted("n1", { conversationId: "g1" })]);
    mockDismiss.mockRejectedValue(new Error("refused"));
    await expect(PushNotificationService.dismissNotificationsForConversation("g1")).rejects.toThrow(
      "refused",
    );
  });
});
