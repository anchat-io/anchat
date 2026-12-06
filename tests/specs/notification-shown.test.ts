/**
 * "Show in notifications" (forensic finding F7): Name (DEFAULT) or Nothing.
 * The composers read it natively before any JavaScript runs, so it is held at the source here
 * (Kotlin and Swift do not run under Node; the Swift parts the harnesses compile run there), and
 * the JS facade and the settings row are run.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const NTFY = "modules/anchat-ntfy/android/src/main/java/expo/modules/anchatntfy";

const store = read(
  "modules/anchat-notify/android/src/main/java/expo/modules/anchatnotify/NotificationShown.kt",
);
const swiftStore = read("modules/anchat-notify/ios/NotificationDirectoryStore.swift");
const composer = read(`${NTFY}/WakeComposer.kt`);
const calls = read(`${NTFY}/CallNotifications.kt`);
const nse = read("native/ios-nse/NotificationService.swift");
const appDelegate = read("plugins/withPushKitAppDelegate.js");
const table = JSON.parse(read("modules/anchat-notify/wake-composition.json")) as {
  types: Record<string, { genericText: string }>;
};

describe("the stored setting: one parse per platform, the same rule", () => {
  it("is Name by default on every platform; an unknown value is Nothing, said by name", () => {
    // Kotlin: the one reading, by `parse`.
    // MUTATION: the default flipped — every phone hides names it showed before.
    expect(store).toContain("null, NAME -> Parsed(NAME, null)");
    expect(store).toContain("NOTHING -> Parsed(NOTHING, null)");
    // MUTATION: an unknown value throws (the old Android rule) or shows names.
    expect(store).toContain("else -> Parsed(NOTHING, raw)");
    expect(store).toMatch(
      /fun read\(ctx: Context\): String \{\s*val parsed = parse\(stored\(ctx\)\)/,
    );
    expect(store).toContain("notify.shown_unknown_value");
    expect(store).not.toMatch(/require\(v == NAME/);
    expect(store).toContain('const val NAME = "name"');
    expect(store).toContain('const val NOTHING = "nothing"');
    // Swift: the same, run by tests/harness/ios-nse (NotificationShown.parse cases).
    expect(swiftStore).toContain("guard let raw else { return (.name, nil) }");
    expect(swiftStore).toContain("return (.nothing, raw)");
    expect(swiftStore).toMatch(/namesShown[\s\S]*notify\.shown_unknown_value/);
    // Read by the extension and the app alike: the App Group's defaults, never the app's own.
    expect(swiftStore).toContain("UserDefaults(suiteName: group)");
    // Unreadable is never "show names".
    expect(swiftStore).toMatch(/catch \{\s*onProblem\([^)]*\)\s*return false/);
    // Both modules hand JavaScript the value AS STORED: JavaScript parses it, once.
    expect(
      read(
        "modules/anchat-notify/android/src/main/java/expo/modules/anchatnotify/AnchatNotifyModule.kt",
      ),
    ).toContain('Function("getStoredNotificationShown") { NotificationShown.stored(context) }');
    expect(read("modules/anchat-notify/ios/AnchatNotifyModule.swift")).toMatch(
      /Function\("getStoredNotificationShown"\)[\s\S]*try NotificationShown\.stored\(\)/,
    );
  });

  it("no reader of the app reads the stored value but through the parse", () => {
    for (const file of [
      "src/services/localNotification.ts",
      "src/features/settings/components/NotificationShownCard.tsx",
      "src/calling/native/callKitName.ts",
    ]) {
      const text = read(file);
      // MUTATION: a reader of the raw value — an unknown value read its own way.
      expect({ file, raw: /getStoredNotificationShown|readNotificationShown/.test(text) }).toEqual({
        file,
        raw: false,
      });
      expect(text).toMatch(/namesShownSetting|readShownSetting|storeShownSetting/);
    }
  });
});

describe("the native composers read it", () => {
  it("Android: every composed notification, the ring and a group call's others", () => {
    const post = composer.slice(composer.indexOf("private fun post("));
    expect(post).toContain("NotificationShown.namesShown(ctx)");
    expect(post).toMatch(
      /MessageNotifications\.post\(\s*ctx, recipient, shown\.title, shown\.text/,
    );
    expect(calls).toMatch(
      /callerNameOf[\s\S]*if \(!expo\.modules\.anchatnotify\.NotificationShown\.namesShown\(ctx\)\) return HIDDEN_CALLER/,
    );
    expect(calls).toContain('HIDDEN_CALLER = "AnChat"');
    expect(calls).toMatch(/groupCallText[\s\S]*NotificationShown\.namesShown\(ctx\)\) return kind/);
  });

  it("iPhone: the extension's every composition, and CallKit's caller", () => {
    const apply = nse.slice(nse.indexOf("private func apply("));
    // MUTATION: read after the title is set — a name shown with "Nothing".
    expect(apply.indexOf("NotificationShown.namesShown(")).toBeLessThan(
      apply.indexOf("content.title = title"),
    );
    expect(apply).toMatch(/content\.title = Self\.hiddenTitle/);
    expect(nse).toContain('static let hiddenTitle = "AnChat"');
    expect(appDelegate).toMatch(
      /callerDisplayName[\s\S]*NotificationShown\.namesShown[\s\S]*return AppDelegate\.hiddenCaller/,
    );
    expect(appDelegate).toContain('hiddenCaller = "AnChat"');
    // The native ring's handle names nobody under Nothing either.
    expect(appDelegate).toMatch(
      /let namesShown = NotificationShown\.namesShown[\s\S]*handle: \(callerUserId\.isEmpty \|\| !namesShown\) \? callId : callerUserId/,
    );
  });

  it("iPhone: under Nothing no thread groups the notifications by chat", () => {
    const apply = nse.slice(nse.indexOf("private func apply("), nse.indexOf("struct ServerWake"));
    const hidden = apply.slice(0, apply.indexOf("content.title = title"));
    // MUTATION: the thread kept under Nothing — the lock screen stacks each chat apart.
    expect(hidden).toContain('content.threadIdentifier = ""');
    expect(hidden).toMatch(/return\s*\}/);
    // The ONE writer of a thread is apply, after the setting was read: the deposit's chat goes
    // through it too.
    // apply's two writers, and the catch-up's, which sets a thread only when names are shown.
    expect(nse.match(/threadIdentifier = /g)).toHaveLength(3);
    expect(nse).toMatch(/if namesShown, let thread = shown\.thread \{ content\.threadIdentifier = thread \}/);
    expect(nse).toMatch(/apply\(title: title, body: body, thread: conversationId\.map/);
  });
});

describe("both values produce the right text", () => {
  it("Nothing: the app's name and each type's generic line, the table's", () => {
    const generic = composer.slice(composer.indexOf("internal fun genericText("));
    const consts = Object.fromEntries(
      [...composer.matchAll(/private const val (\w+) = "([^"]*)"/g)].map(m => [m[1], m[2]]),
    );
    const typeConst: Record<string, string> = {
      "message.new": "TYPE_MESSAGE",
      "message.pinned": "TYPE_MESSAGE_PINNED",
      message_request: "TYPE_MESSAGE_REQUEST",
      group_invitation: "TYPE_GROUP_INVITATION",
      join_request: "TYPE_JOIN_REQUEST",
      space_started: "TYPE_SPACE_STARTED",
      security_alert: "TYPE_SECURITY_ALERT",
      "mailbox.filling": "TYPE_MAILBOX_FILLING",
      reports_pending: "TYPE_REPORTS_PENDING",
    };
    for (const [type, rule] of Object.entries(table.types)) {
      const line = new RegExp(`${typeConst[type]} -> (\\w+)`).exec(generic);
      expect({ type, text: line ? consts[line[1]] : null }).toEqual({
        type,
        text: rule.genericText,
      });
    }
    expect(composer).toMatch(/c\.copy\(title = appName, text = genericText\(c\.notifType\)\)/);
  });

  it("Name: the composed title and text, unchanged", () => {
    const post = composer.slice(composer.indexOf("private fun post("));
    expect(post).toMatch(
      /val shown = if \(NotificationShown\.namesShown\(ctx\)[^)]*\) composed else hidden/,
    );
    const apply = nse.slice(nse.indexOf("private func apply("));
    expect(apply).toMatch(/content\.title = title\s*content\.body = body/);
  });
});

describe("the JS facade and the settings row", () => {
  const stored: { value: string | null } = { value: null };
  beforeEach(() => {
    jest.resetModules();
    stored.value = null;
    jest.doMock("expo", () => ({
      requireNativeModule: () => ({
        getStoredNotificationShown: () => stored.value,
        setNotificationShown: (v: string) => {
          stored.value = v;
        },
      }),
    }));
  });

  it("parses as the native twins do: the default, the two values, an unknown one as Nothing", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const notify =
      require("../../modules/anchat-notify/src/index") as typeof import("anchat-notify");
    expect(notify.parseNotificationShown(null)).toEqual({ shown: "name", unknown: null });
    expect(notify.parseNotificationShown("name")).toEqual({ shown: "name", unknown: null });
    expect(notify.parseNotificationShown("nothing")).toEqual({ shown: "nothing", unknown: null });
    // MUTATION: an unknown value throws or reads as Name.
    expect(notify.parseNotificationShown("everything")).toEqual({
      shown: "nothing",
      unknown: "everything",
    });
    expect(notify.parseNotificationShown("")).toEqual({ shown: "nothing", unknown: "" });
    expect(notify.readNotificationShown()).toEqual({ shown: "name", unknown: null });
    notify.setNotificationShown("nothing");
    expect(notify.readNotificationShown().shown).toBe("nothing");
  });

  it("the app's reader says an unknown value by name and tells the listeners of a change", () => {
    const logger = { error: jest.fn(), warn: jest.fn(), info: jest.fn() };
    jest.doMock("@/infrastructure/logger", () => ({ logger }));
    jest.doMock("anchat-notify", () => jest.requireActual("../../modules/anchat-notify/src/index"));
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const shown =
      require("@/infrastructure/notify/notificationShown") as typeof import("@/infrastructure/notify/notificationShown");
    stored.value = "everything";
    expect(shown.readShownSetting("test")).toBe("nothing");
    expect(logger.error).toHaveBeenCalledWith("notify.shown_unknown_value", undefined, {
      at: "test",
      length: 10,
    });
    const heard: string[] = [];
    const off = shown.onShownSettingChanged(v => heard.push(v));
    expect(shown.storeShownSetting("name")).toBe("name");
    off();
    shown.storeShownSetting("nothing");
    // MUTATION: no listener told — CallKit keeps putting calls in Recents after Nothing is chosen.
    expect(heard).toEqual(["name"]);
  });

  it("the row is in the settings screen beside Notifications, and says what the phone keeps", () => {
    const screen = read("src/features/settings/screens/SettingsScreen.tsx");
    expect(screen.indexOf("<NotificationShownCard />")).toBeGreaterThan(
      screen.indexOf('label="Notifications"'),
    );
    const card = read("src/features/settings/components/NotificationShownCard.tsx");
    expect(card).toContain('label="Show in notifications"');
    expect(card).toMatch(/Your phone keeps what its notifications showed/);
  });
});
