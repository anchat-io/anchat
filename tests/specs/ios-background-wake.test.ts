/**
 * The iPhone's silent-push task (iosBackgroundWake.ts): what each wake the server
 * sends on the APNs silent leg is owed, for the account the app is live for, and
 * that the task is defined at the entry and registered on iOS only.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  BACKGROUND_RESULT,
  handleIosBackgroundWake,
  type AppSettled,
  type IosWakeDeps,
} from "@/headless/iosBackgroundWake";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const ROOT = join(__dirname, "..", "..");
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), "utf8");

const ME = "user-me";
/** The tag this phone maps to ME: a deposit's wake carries it, never an account. */
const MY_TAG = "0123456789abcdef";

interface Calls {
  dismissed: string[];
  positions: Array<{ userId: string; type: string; p: number }>;
  recounted: string[];
  pulls: Array<{ userId: string; budgetMs: number }>;
  looks: Array<{ userId: string; deviceId: string }>;
  ringEnds: Array<{ userId: string; r: string }>;
  topicPasses: number[];
}

function harness(
  over: Partial<IosWakeDeps> = {},
  settled: AppSettled = { kind: "live", userId: ME },
) {
  const calls: Calls = {
    dismissed: [],
    positions: [],
    recounted: [],
    pulls: [],
    looks: [],
    ringEnds: [],
    topicPasses: [],
  };
  const deps: IosWakeDeps = {
    platform: "ios",
    storeVerdict: async () => "open",
    settleApp: async () => settled,
    dismissChat: async id => {
      calls.dismissed.push(id);
    },
    // The account's own feed holds the read of "room-1" at 7, of "c-1" at 3.
    readPosition: async (userId, position) => {
      calls.positions.push({ userId, ...position });
      const at: Record<number, string> = { 7: "room-1", 3: "c-1" };
      const conversationId = at[position.p];
      return conversationId
        ? { kind: "item", type: "receipt.cursor.advanced", keys: { conversationId } }
        : { kind: "absent" };
    },
    recountBadge: async userId => {
      calls.recounted.push(userId);
    },
    pullMailbox: async (userId, budgetMs) => {
      calls.pulls.push({ userId, budgetMs });
      return "pulled_live";
    },
    lookAtPrekeys: async (userId, deviceId) => {
      calls.looks.push({ userId, deviceId });
      return "published_live";
    },
    accountForTag: async tag => (tag === MY_TAG ? ME : null),
    endRing: async (userId, r) => {
      calls.ringEnds.push({ userId, r });
      return "ended";
    },
    answerArchiveWants: async () => "answered",
    refreshPushTopics: async budgetMs => {
      calls.topicPasses.push(budgetMs);
      return "settled";
    },
    now: () => 0,
    budgetMs: 20_000,
    deadlineMs: 25_000,
    ...over,
  };
  return { calls, deps };
}

/**
 * The payload as the task receives it: expo-notifications' iOS consumer
 * (`BackgroundEventTransformer.transform`) runs it with `NotificationTaskPayload`,
 * `{ data: <the APNs custom keys, aps removed, + dataString>, notification, aps }`, and
 * expo-task-manager passes that as the task's `data`. No wake names an account: each carries
 * the phone's tag.
 */
const wake = (keys: Record<string, unknown>) => ({
  data: {
    data: { v: 1, t: MY_TAG, ...keys },
    notification: null,
    aps: { "content-available": 1 },
  },
  error: null,
});

describe("handleIosBackgroundWake", () => {
  it("badge.sync reads the chat at its position and takes down that chat's notifications, and counts the badge", async () => {
    const { calls, deps } = harness();
    const r = await handleIosBackgroundWake(wake({ type: "badge.sync", p: 7 }), deps);
    // MUTATION: the position read on another account's feed, or not read.
    expect(calls.positions).toEqual([{ userId: ME, type: "badge.sync", p: 7 }]);
    // MUTATION: dismiss the wrong id (the recipient's) — the read chat's banner stays.
    expect(calls.dismissed).toEqual(["room-1"]);
    // MUTATION: no recount — the icon keeps the read chat's unread.
    expect(calls.recounted).toEqual([ME]);
    expect(calls.pulls).toEqual([]);
    expect(r).toMatchObject({ outcome: "dismissed", result: BACKGROUND_RESULT.newData });
  });

  it("badge.sync whose read is not at its position dismisses nothing, by name; one naming no read is unnamed", async () => {
    const { calls, deps } = harness();
    // MUTATION: a chat id a wake still carries believed — no wake names one.
    expect(
      await handleIosBackgroundWake(wake({ type: "badge.sync", conversationId: "c-1" }), deps),
    ).toMatchObject({ outcome: "badge_sync_unnamed" });
    expect(await handleIosBackgroundWake(wake({ type: "badge.sync", p: 99 }), deps)).toMatchObject({
      outcome: "badge_sync_unread",
      detail: "absent",
      result: BACKGROUND_RESULT.noData,
    });
    expect(calls.dismissed).toEqual([]);
    expect(calls.recounted).toEqual([]);
  });

  it("the quiet deposit pulls the mailbox ONCE, within the budget, and counts the badge after", async () => {
    let t = 0;
    const { calls, deps } = harness({ now: () => t });
    deps.settleApp = async () => {
      t = 3_000; // the app's stack took 3 s to go live
      return { kind: "live", userId: ME };
    };
    const r = await handleIosBackgroundWake(wake({ type: "deposit", background: true }), deps);
    // MUTATION: the pull given the whole budget — it runs past what is left of Apple's 30 s.
    expect(calls.pulls).toEqual([{ userId: ME, budgetMs: 17_000 }]);
    expect(calls.recounted).toEqual([ME]);
    expect(calls.dismissed).toEqual([]);
    expect(r).toMatchObject({
      outcome: "pulled",
      detail: "pulled_live",
      result: BACKGROUND_RESULT.newData,
    });
  });

  it("a wake for the live account runs the push-topic pass beside the work, in what is left of the budget", async () => {
    let t = 0;
    const { calls, deps } = harness({ now: () => t });
    deps.settleApp = async () => {
      t = 3_000;
      return { kind: "live", userId: ME };
    };
    await handleIosBackgroundWake(wake({ type: "badge.sync", p: 3 }), deps);
    // MUTATION: no pass on a background wake — a phone left closed lets Orama's 7-day TTL lapse
    // its topic.
    expect(calls.topicPasses).toEqual([17_000]);
    const other = harness({}, { kind: "live", userId: "someone-else" });
    await handleIosBackgroundWake(wake({ type: "badge.sync", p: 3 }), other.deps);
    expect(other.calls.topicPasses).toEqual([]);
  });

  it("an alert deposit (no `background`) pulls nothing: the extension and the app's own pull have it", async () => {
    const { calls, deps } = harness();
    const r = await handleIosBackgroundWake(wake({ type: "deposit" }), deps);
    // MUTATION: in handleIosBackgroundWake, `wake.background !== true` check dropped.
    expect(calls.pulls).toEqual([]);
    expect(r).toMatchObject({ outcome: "deposit_alert", result: BACKGROUND_RESULT.noData });
    // Its run of the app's JavaScript still re-registers a day-old topic.
    // MUTATION: returned before the pass — an iPhone woken only by alerts lets its topic lapse.
    expect(calls.topicPasses).toEqual([20_000]);
  });

  it("a wake whose tag names no account here does nothing, by name, and never reads an account", async () => {
    const { calls, deps } = harness();
    for (const type of ["deposit", "badge.sync", "prekeys_low", "ring.end"]) {
      for (const keys of [
        {
          type,
          background: true,
          p: 3,
          deviceId: "dev-9",
          r: "seal",
          t: "fedcba9876543210",
        },
        // MUTATION: recipientUserId read — a wake naming an account would be believed.
        {
          type,
          background: true,
          p: 3,
          deviceId: "dev-9",
          r: "seal",
          t: undefined,
          recipientUserId: ME,
        },
      ]) {
        const r = await handleIosBackgroundWake(wake(keys), deps);
        expect(r).toMatchObject({ outcome: "tag_unknown", type, result: BACKGROUND_RESULT.noData });
      }
    }
    expect(calls).toEqual({
      dismissed: [],
      positions: [],
      recounted: [],
      pulls: [],
      looks: [],
      ringEnds: [],
      topicPasses: [],
    });
  });

  it("prekeys_low runs the look for the device the wake names", async () => {
    const { calls, deps } = harness();
    const r = await handleIosBackgroundWake(wake({ type: "prekeys_low", deviceId: "dev-9" }), deps);
    // MUTATION: the look not run — the iPhone's pool stays low until the app is opened.
    expect(calls.looks).toEqual([{ userId: ME, deviceId: "dev-9" }]);
    expect(r).toMatchObject({
      outcome: "looked",
      detail: "published_live",
      result: BACKGROUND_RESULT.newData,
    });
  });

  it("archive_wants runs the account's wants-pending pass and nothing else", async () => {
    const wantPasses: string[] = [];
    const answerArchiveWants: IosWakeDeps["answerArchiveWants"] = async userId => {
      wantPasses.push(userId);
      return "answered";
    };
    const { calls, deps } = harness({ answerArchiveWants });
    const r = await handleIosBackgroundWake(wake({ type: "archive_wants" }), deps);
    // MUTATION: left unhandled — a holder woken for a want answers nothing, and a device that
    // joined the account waits for this app to come to the front.
    expect(wantPasses).toEqual([ME]);
    expect(calls.pulls).toEqual([]);
    expect(calls.looks).toEqual([]);
    expect(r).toMatchObject({
      outcome: "wants_answered",
      detail: "answered",
      result: BACKGROUND_RESULT.newData,
    });
    // Another account's wake runs nobody's pass.
    const other = harness({ answerArchiveWants }, { kind: "live", userId: "someone-else" });
    expect(
      await handleIosBackgroundWake(wake({ type: "archive_wants" }), other.deps),
    ).toMatchObject({ outcome: "other_account" });
    expect(wantPasses).toEqual([ME]);
  });

  it("ring.end opens its seal for the account its tag names, and pulls nothing", async () => {
    const { calls, deps } = harness();
    const r = await handleIosBackgroundWake(wake({ type: "ring.end", r: "seal" }), deps);
    // MUTATION: the ring's end left to the next pull — CallKit rings on for a call the caller cancelled.
    expect(calls.ringEnds).toEqual([{ userId: ME, r: "seal" }]);
    expect(calls.pulls).toEqual([]);
    expect(r).toMatchObject({ outcome: "ring_ended", detail: "ended" });
  });

  it("ring.end with no seal, or a tag that names no account here, ends nothing, by name", async () => {
    const { calls, deps } = harness();
    expect(await handleIosBackgroundWake(wake({ type: "ring.end" }), deps)).toMatchObject({
      outcome: "ring_end_unsealed",
    });
    expect(
      await handleIosBackgroundWake(wake({ type: "ring.end", r: "seal", t: "other" }), deps),
    ).toMatchObject({ outcome: "tag_unknown" });
    expect(calls.ringEnds).toEqual([]);
  });

  it("another account's wake does nothing", async () => {
    const { calls, deps } = harness({}, { kind: "live", userId: "user-other" });
    for (const keys of [
      { type: "badge.sync", p: 3 },
      { type: "deposit", background: true },
      { type: "prekeys_low", deviceId: "dev-9" },
    ]) {
      const r = await handleIosBackgroundWake(wake(keys), deps);
      expect(r).toMatchObject({ outcome: "other_account", result: BACKGROUND_RESULT.noData });
    }
    // MUTATION: the recipient compared to nothing — another account's read takes ours down.
    expect(calls).toEqual({
      dismissed: [],
      positions: [],
      recounted: [],
      pulls: [],
      looks: [],
      ringEnds: [],
      topicPasses: [],
    });
  });

  it("an unknown type does nothing, and says so by name", async () => {
    const { calls, deps } = harness();
    const r = await handleIosBackgroundWake(
      wake({ type: "message.new", conversationId: "c1" }),
      deps,
    );
    // MUTATION: `default` falls through to the pull — every foreground alert pulls again.
    expect(r).toMatchObject({ outcome: "unhandled_type", type: "message.new" });
    expect(calls).toEqual({
      dismissed: [],
      positions: [],
      recounted: [],
      pulls: [],
      looks: [],
      ringEnds: [],
      topicPasses: [],
    });
  });

  it("names a signed-out phone, an app that never went live, a payload with no wake and Android", async () => {
    const out = harness({}, { kind: "signed_out", why: "unauthenticated" });
    expect(
      (await handleIosBackgroundWake(wake({ type: "deposit", background: true }), out.deps))
        .outcome,
    ).toBe("no_active_account");
    const late = harness({}, { kind: "deadline" });
    expect(
      (await handleIosBackgroundWake(wake({ type: "badge.sync", p: 3 }), late.deps)).outcome,
    ).toBe("app_not_live");
    const empty = harness();
    expect(
      (await handleIosBackgroundWake({ data: { aps: {} }, error: null }, empty.deps)).outcome,
    ).toBe("no_wake");
    // The keys one level up (where they are NOT handed): read there, every real wake was
    // `no_wake`. This shape must not act.
    expect(
      (
        await handleIosBackgroundWake(
          {
            data: { v: 1, type: "badge.sync", recipientUserId: ME, conversationId: "c" },
            error: null,
          },
          empty.deps,
        )
      ).outcome,
    ).toBe("no_wake");
    const android = harness({ platform: "android" });
    // MUTATION: the platform guard dropped — on Android the native task and this one both pull.
    expect(
      (await handleIosBackgroundWake(wake({ type: "deposit", background: true }), android.deps))
        .outcome,
    ).toBe("not_ios");
    for (const h of [out, late, empty, android]) {
      expect(h.calls).toEqual({
        dismissed: [],
        positions: [],
        recounted: [],
        pulls: [],
        looks: [],
        ringEnds: [],
        topicPasses: [],
      });
    }
  });

  it("answers on every path: a failure is `failed`, a step that never settles ends at the deadline", async () => {
    const throws = harness({
      dismissChat: async () => {
        throw new Error("notification center refused");
      },
    });
    expect(
      await handleIosBackgroundWake(wake({ type: "badge.sync", p: 3 }), throws.deps),
    ).toMatchObject({
      outcome: "failed",
      detail: "notification center refused",
      result: BACKGROUND_RESULT.failed,
    });

    jest.useFakeTimers();
    try {
      const stuck = harness({ pullMailbox: () => new Promise<string>(() => undefined) });
      const pending = handleIosBackgroundWake(
        wake({ type: "deposit", background: true }),
        stuck.deps,
      );
      await jest.advanceTimersByTimeAsync(25_000);
      expect(await pending).toMatchObject({
        outcome: "deadline",
        result: BACKGROUND_RESULT.failed,
      });
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("the task's registration", () => {
  it("is defined at the entry, before the router's entry registers the root", () => {
    const entry = read("index.js");
    const task = entry.indexOf('import "./src/headless/registerBackgroundNotificationTask"');
    // MUTATION: the import dropped — iOS launches the app for a silent push and finds no task.
    expect(task).toBeGreaterThan(0);
    expect(task).toBeLessThan(entry.indexOf('import "expo-router/entry"'));
  });

  it("answers iOS in UIBackgroundFetchResult's numbers, as the installed expo-notifications maps them", () => {
    // Apple's UIBackgroundFetchResult raw values (UIApplication.h): newData 0, noData 1, failed 2.
    // MUTATION: BACKGROUND_RESULT back to 0.32's { noData: 1, newData: 2, failed: 3 } — a wake
    //   that did its work is reported to iOS as failed, and a failed one as noData.
    expect(BACKGROUND_RESULT).toEqual({ newData: 0, noData: 1, failed: 2 });
    // The library's exported enum says the same (the stub restates it; this reads the source).
    const ts = read("node_modules", "expo-notifications", "src", "registerTaskAsync.ts");
    const members = /export enum BackgroundNotificationTaskResult \{([^}]*)\}/.exec(ts)?.[1] ?? "";
    const parsed = Object.fromEntries(
      [...members.matchAll(/(\w+)\s*=\s*(\d+)/g)].map(m => [m[1], Number(m[2])]),
    );
    expect(parsed).toEqual({ NewData: 0, NoData: 1, Failed: 2 });
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const stub = require("expo-notifications") as {
      BackgroundNotificationTaskResult: Record<string, number>;
    };
    expect({
      NewData: stub.BackgroundNotificationTaskResult.NewData,
      NoData: stub.BackgroundNotificationTaskResult.NoData,
      Failed: stub.BackgroundNotificationTaskResult.Failed,
    }).toEqual(parsed);
    // And the native consumer still compares the task's value with Apple's raw values.
    const swift = read(
      "node_modules",
      "expo-notifications",
      "ios",
      "ExpoNotifications",
      "Notifications",
      "Background",
      "NotificationsBackgroundTaskConsumer.swift",
    );
    expect(swift).toMatch(/case UIBackgroundFetchResult\.newData\.rawValue:/);
    expect(swift).toMatch(/case UIBackgroundFetchResult\.failed\.rawValue:/);
    expect(swift).toMatch(/default:\s*UIBackgroundFetchResult\.noData\.rawValue/);
  });

  it("is registered with expo-notifications on iOS only", () => {
    const src = read("src", "headless", "registerBackgroundNotificationTask.ts");
    expect(src).toMatch(/TaskManager\.defineTask\(BACKGROUND_NOTIFICATION_TASK,/);
    // MUTATION: registered on every platform.
    expect(src).toMatch(
      /if \(Platform\.OS === "ios"\) \{[\s\S]*Notifications\.registerTaskAsync\(BACKGROUND_NOTIFICATION_TASK\)/,
    );
  });

  it("the Play build hands FCM messages to AnchatFcmService, never to expo-notifications' service", () => {
    const fcm = read("modules-play", "anchat-fcm", "android", "src", "main", "AndroidManifest.xml");
    const expo = read(
      "node_modules",
      "expo-notifications",
      "android",
      "src",
      "main",
      "AndroidManifest.xml",
    );
    // Firebase starts the MESSAGING_EVENT service of the highest priority: ours at the
    // default 0, expo's at -1. Should that change, the task would see Play's wakes.
    expect(fcm).toMatch(
      /AnchatFcmService"[\s\S]*?<intent-filter>\s*<action android:name="com\.google\.firebase\.MESSAGING_EVENT"/,
    );
    expect(expo).toMatch(
      /ExpoFirebaseMessagingService"[\s\S]*?<intent-filter android:priority="-1">/,
    );
  });

  it("the build declares remote-notification in UIBackgroundModes", () => {
    expect(read("app.config.js")).toMatch(/UIBackgroundModes:\s*\[[^\]]*"remote-notification"/);
  });
});
