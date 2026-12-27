/**
 * Every notification JavaScript posts reads "Show in notifications": it goes through ONE
 * helper (`src/services/localNotification.ts`), which reads the setting at the moment it posts.
 * The native composers are held by `notification-shown.test.ts`.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(__dirname, "..", "..");
const HELPER = "src/services/localNotification.ts";
/** What posts or presents a notification from JavaScript. */
const POSTS = /\b(scheduleNotificationAsync|presentNotificationAsync|presentNotification)\b/;

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "build") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (/\.(ts|tsx|js|jsx)$/.test(name)) out.push(relative(ROOT, path));
  }
  return out;
}

describe("one helper posts every JS notification", () => {
  it("no other file under src/ or a module's JS posts one", () => {
    const roots = [
      join(ROOT, "src"),
      ...readdirSync(join(ROOT, "modules")).map(m => join(ROOT, "modules", m, "src")),
    ].filter(d => existsSync(d));
    const posting = roots
      .flatMap(d => sources(d))
      .filter(f => POSTS.test(readFileSync(join(ROOT, f), "utf8")));
    // MUTATION: a post site added beside the helper — it shows names the setting hides.
    expect(posting).toEqual([HELPER]);
  });

  it("the missed call and the lapse warnings go through it", () => {
    for (const f of [
      "src/calling/missedCallNotice.ts",
      "src/features/settings/services/lapseWarnings.ts",
    ]) {
      expect(readFileSync(join(ROOT, f), "utf8")).toContain("postLocalNotification(");
    }
  });
});

describe("the helper reads the setting when it posts", () => {
  const posted: Array<{ content: { title: string; body: string } }> = [];
  const stored: { value: string | Error } = { value: "name" };

  beforeEach(() => {
    jest.resetModules();
    posted.length = 0;
    jest.doMock("expo-notifications", () => ({
      scheduleNotificationAsync: async (req: {
        identifier: string;
        content: { title: string; body: string };
      }) => {
        posted.push(req);
        return req.identifier;
      },
    }));
    jest.doMock("anchat-notify", () => {
      const real = jest.requireActual("../../modules/anchat-notify/src/index") as {
        parseNotificationShown: (raw: string | null) => unknown;
      };
      return {
        readNotificationShown: () => {
          if (stored.value instanceof Error) throw stored.value;
          return real.parseNotificationShown(stored.value);
        },
      };
    });
    jest.doMock("@/infrastructure/logger", () => ({
      logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
    }));
    jest.doMock("react-native", () => ({ Platform: { OS: "ios" } }));
  });

  async function missedCall(): Promise<{ title: string; body: string }> {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { noticeMissedCall } =
      require("@/calling/missedCallNotice") as typeof import("@/calling/missedCallNotice");
    await noticeMissedCall({ callId: "c1", callerName: "Alice" });
    expect(posted).toHaveLength(1);
    return posted[0].content;
  }

  it("Name: the missed call names the caller", async () => {
    stored.value = "name";
    expect(await missedCall()).toMatchObject({ title: "Missed call", body: "Alice" });
  });

  it("Nothing: AnChat and the generic line, no caller", async () => {
    stored.value = "nothing";
    // MUTATION: the setting not read — "Alice" on a locked phone set to Nothing.
    expect(await missedCall()).toMatchObject({ title: "AnChat", body: "Missed call" });
  });

  it("an unknown stored value is Nothing, and is said by name", async () => {
    stored.value = "everything";
    // MUTATION: an unknown value read as Name — a newer build's value shows names here.
    expect(await missedCall()).toMatchObject({ title: "AnChat", body: "Missed call" });
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { logger } = require("@/infrastructure/logger") as { logger: { error: jest.Mock } };
    expect(logger.error).toHaveBeenCalledWith("notify.shown_unknown_value", undefined, {
      at: "local_notification",
      length: "everything".length,
    });
  });

  it("an unreadable setting is never Name, and is said", async () => {
    stored.value = new Error("the App Group's defaults could not be opened");
    expect(await missedCall()).toMatchObject({ title: "AnChat", body: "Missed call" });
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { logger } = require("@/infrastructure/logger") as { logger: { error: jest.Mock } };
    expect(logger.error).toHaveBeenCalledWith(
      "notify.shown_setting_unreadable",
      expect.any(Error),
      { at: "local_notification" },
    );
  });
});

// Seen on a Pixel: the launcher badge stayed after the missed call was seen, until
// the notice was cleared by hand — nothing ever took a missed-call notice down.
describe("missed-call notices leave the tray once the calls are seen", () => {
  beforeEach(() => jest.resetModules());

  it("dismisses only the missed-call notices", async () => {
    const dismissed: string[] = [];
    const notice = (identifier: string, data: object) => ({
      request: { identifier, content: { data } },
    });
    jest.doMock("expo-notifications", () => ({
      getPresentedNotificationsAsync: async () => [
        notice("missed-call:c1", { type: "call.missed", callId: "c1" }),
        notice("m1", { type: "message", conversationId: "x" }),
        notice("missed-call:c2", { type: "call.missed", callId: "c2" }),
      ],
      dismissNotificationAsync: async (id: string) => {
        dismissed.push(id);
      },
    }));
    jest.doMock("@/infrastructure/logger", () => ({
      logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
    }));
    jest.doMock("react-native", () => ({ Platform: { OS: "android" } }));
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { dismissMissedCallNotices } =
      require("@/calling/missedCallNotice") as typeof import("@/calling/missedCallNotice");
    // MUTATION: nothing dismissed — the Android badge stays until the user clears it by hand.
    expect(await dismissMissedCallNotices()).toBe(2);
    expect(dismissed).toEqual(["missed-call:c1", "missed-call:c2"]);
  });

  it("a sibling's seen calls take down those calls' notices alone", async () => {
    const dismissed: string[] = [];
    const notice = (identifier: string, data: object) => ({
      request: { identifier, content: { data } },
    });
    jest.doMock("expo-notifications", () => ({
      getPresentedNotificationsAsync: async () => [
        notice("missed-call:c1", { type: "call.missed", callId: "c1" }),
        notice("missed-call:c2", { type: "call.missed", callId: "c2" }),
        notice("m1", { type: "message", conversationId: "c1" }),
      ],
      dismissNotificationAsync: async (id: string) => {
        dismissed.push(id);
      },
    }));
    jest.doMock("@/infrastructure/logger", () => ({
      logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
    }));
    jest.doMock("react-native", () => ({ Platform: { OS: "android" } }));
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { dismissMissedCallNotices } =
      require("@/calling/missedCallNotice") as typeof import("@/calling/missedCallNotice");
    // MUTATION: the filter ignored — c2, missed here after the sibling looked, loses its notice.
    expect(await dismissMissedCallNotices(new Set(["c1"]))).toBe(1);
    expect(dismissed).toEqual(["missed-call:c1"]);
  });

  it("a notice posted after its call was seen elsewhere is taken down again", async () => {
    const presented: Array<{ request: { identifier: string; content: { data: object } } }> = [];
    const dismissed: string[] = [];
    jest.doMock("expo-notifications", () => ({
      scheduleNotificationAsync: async (req: { identifier: string; content: { data: object } }) => {
        presented.push({ request: req });
        return req.identifier;
      },
      getPresentedNotificationsAsync: async () => presented,
      dismissNotificationAsync: async (id: string) => {
        dismissed.push(id);
      },
    }));
    jest.doMock("@/infrastructure/logger", () => ({
      logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
    }));
    jest.doMock("react-native", () => ({ Platform: { OS: "android" } }));
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { noticeMissedCallUnlessSeen } =
      require("@/calling/missedCallNotice") as typeof import("@/calling/missedCallNotice");
    await noticeMissedCallUnlessSeen({ callId: "c1" }, async () => true);
    expect(dismissed).toEqual([]);
    // Seen meanwhile (a sibling's calls.seen landed between the record and the post).
    // MUTATION: no second look — the notice of a call already seen stays in the tray.
    await noticeMissedCallUnlessSeen({ callId: "c2" }, async () => false);
    // By the identifier it was posted under, which names no call.
    expect(dismissed).toEqual([presented[1].request.identifier]);
    expect(dismissed[0]).not.toContain("c2");
  });

  it("every writer of a missed call posts through the second look", () => {
    // A live ring's writer posts through it; the late rings' writers through the stack's
    // `noticeLateMissedCall`, which waits for the mailbox read and then posts through it.
    for (const [f, via] of [
      ["src/calling/services/CallHistoryService.ts", "noticeMissedCallUnlessSeen("],
      ["src/calling/managers/CallManager.ts", "noticeLateMissedCall("],
      ["src/calling/delivery/headlessRingWiring.ts", "noticeLateMissedCall("],
      [
        "src/calling/missedCallNotice.ts",
        "await noticeMissedCallUnlessSeen(input, deps.stillUnseen)",
      ],
    ]) {
      const src = readFileSync(join(ROOT, f), "utf8");
      expect(src).toContain(via);
      if (f !== "src/calling/missedCallNotice.ts") expect(src).not.toMatch(/\bnoticeMissedCall\(/);
    }
  });

  it("markMissedCallsSeen takes them down", () => {
    const service = readFileSync(join(ROOT, "src/calling/services/CallHistoryService.ts"), "utf8");
    // MUTATION: the dismissal not wired to "seen" — the notice outlives the Calls tab.
    expect(service).toMatch(
      /export async function markMissedCallsSeen[^{]*\{[^}]*await dismissMissedCallNotices\(\);/,
    );
  });
});
