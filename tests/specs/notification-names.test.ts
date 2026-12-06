/**
 * Notifications, as seen on phones:
 *
 *   1. a private group's invitation names who invited, and the group when this device knows it;
 *   2. a posted notification is never removed by a badge refresh (Android: expo's badge of 0 is
 *      `cancelAll()`), and every native removal and replacement is said by name;
 *   3. a DM request names who asks, when this device knows them, and is named in place once
 *      their profile lands;
 *   4. the Settings switch shows the account's setting AND the phone's permission; turning it on
 *      asks the OS (or opens its settings); the token is asked again only when something changed.
 *
 * RULE: every assertion traces to a sentence in the headers of depositNotifications.ts,
 * openedTeller.ts, appBadge.ts, notificationsSwitch.ts or pushRegistrationTriggers.ts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import {
  notificationMark,
  owedNotifications,
} from "@/infrastructure/delivery/depositNotifications";
import { OpenedTeller, type OpenedPostOptions } from "@/infrastructure/delivery/openedTeller";
import type { OwedNotification } from "@/infrastructure/delivery/depositNotifications";
import { setAppBadge } from "@/services/appBadge";
import {
  notificationsSwitchShows,
  permissionStepForTurningOn,
  turnNotifications,
} from "@/features/settings/notificationsSwitch";
import { signInChanged } from "@/shared/hooks/pushRegistrationTriggers";

const ME = "me";
const BOB = "bob";
const root = join(__dirname, "..", "..");
const read = (...p: string[]) => readFileSync(join(root, ...p), "utf8");
const NTFY = [
  "modules",
  "anchat-ntfy",
  "android",
  "src",
  "main",
  "java",
  "expo",
  "modules",
  "anchatntfy",
];
const kotlin = (name: string) => read(...NTFY, name);

describe("a request and an invitation name the person behind them (1, 3)", () => {
  let f: LocalDbFixture;
  beforeEach(async () => {
    f = await makeLocalDb();
  });
  afterEach(async () => {
    await f.close();
  });
  const user = (id: string, displayName: string | null, state: string | null = null) =>
    f.raw
      .prepare(
        `INSERT INTO users (user_id, display_name, profile_state, is_active, status, created_at, updated_at)
         VALUES (?, ?, ?, 1, 'OFFLINE', 't', 't')`,
      )
      .run(id, displayName, state);
  /** A request as `projectDm` lays it in: this account PENDING, invited by the requester. */
  const request = (conv: string, requester: string) => {
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
         VALUES (?, 'DIRECT', 'PENDING_ACCEPTANCE', ?, 't', 't')`,
      )
      .run(conv, requester);
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at, invited_by)
         VALUES (?, ?, ?, 'PENDING', 't', ?)`,
      )
      .run(`p-${conv}`, conv, ME, requester);
  };

  it("a request names who asks when their name is known, and says no placeholder as a name", async () => {
    user("ann", "Ann");
    // A stranger's stub: no profile yet (the UI would draw "User").
    user("stranger", null);
    // A profile this device cannot show: the UI draws "Profile unavailable".
    user("broken", null, "decrypt-failed");
    const mark = await notificationMark(f.db);
    request("r-ann", "ann");
    request("r-stranger", "stranger");
    request("r-broken", "broken");
    const owed = await owedNotifications(f.db, ME, mark, await notificationMark(f.db));
    // MUTATION: `invited_by` not selected — the requester is never named; `peerDisplayName`
    // used instead of `knownPeerName` — "User" posted as if it were a name.
    expect(owed).toEqual([
      {
        kind: "request",
        conversationId: "r-ann",
        roomConversationId: null,
        messageId: null,
        senderUserId: "ann",
        personName: "Ann",
      },
      {
        kind: "request",
        conversationId: "r-stranger",
        roomConversationId: null,
        messageId: null,
        senderUserId: "stranger",
      },
      {
        kind: "request",
        conversationId: "r-broken",
        roomConversationId: null,
        messageId: null,
        senderUserId: "broken",
      },
    ]);
  });

  it("an invitation names its inviter, and its group only when this device holds a name for it", async () => {
    user("ann", "Ann");
    // A group this device knew (a re-invitation): its name is held.
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, name)
         VALUES ('g-known', 'GROUP', 'ACTIVE', 'ann', 't', 't', 'Club')`,
      )
      .run();
    const mark = await notificationMark(f.db);
    const owed = await owedNotifications(f.db, ME, mark, mark, [
      { conversationId: "g-known", inviterUserId: "ann" },
      { conversationId: "g-new", inviterUserId: "nobody-known" },
    ]);
    // MUTATION: the group's name read for a group with none (or the inviter dropped from the
    // payload) — the post invents a name or loses who invited.
    expect(owed).toEqual([
      {
        kind: "invitation",
        conversationId: "g-known",
        roomConversationId: null,
        messageId: null,
        senderUserId: "ann",
        personName: "Ann",
        groupName: "Club",
      },
      {
        kind: "invitation",
        conversationId: "g-new",
        roomConversationId: null,
        messageId: null,
        senderUserId: "nobody-known",
      },
    ]);
  });

  it("a request posted before its requester's name was known is posted again, in place, once it lands", async () => {
    user("stranger", null);
    const posts: Array<[OwedNotification, OpenedPostOptions]> = [];
    const t = new OpenedTeller({
      db: f.db,
      selfUserId: ME,
      inFront: () => false,
      post: async (n, o) => {
        posts.push([n, o]);
      },
    });
    await t.before();
    request("r1", "stranger");
    await t.after("push");
    expect(posts.map(([n, o]) => [n.personName, o.update])).toEqual([[undefined, false]]);
    // A name change of nobody waiting, and a change that names nobody yet: nothing.
    await t.peopleChanged();
    expect(posts).toHaveLength(1);
    // The profile landed through the door.
    f.raw.prepare(`UPDATE users SET display_name = 'Stella' WHERE user_id = 'stranger'`).run();
    await t.peopleChanged();
    // MUTATION: not remembered — the request stays "New message request" for good.
    expect(posts.map(([n, o]) => [n.kind, n.conversationId, n.personName, o.update])).toEqual([
      ["request", "r1", undefined, false],
      ["request", "r1", "Stella", true],
    ]);
    // Named once: a later change posts nothing more.
    await t.peopleChanged();
    expect(posts).toHaveLength(2);
  });

  it("three concurrent retry passes over one interval post it once", async () => {
    user("ann", "Ann");
    const posts: OwedNotification[] = [];
    let release: () => void = () => {};
    const held = new Promise<void>(r => (release = r));
    const t = new OpenedTeller({
      db: f.db,
      selfUserId: ME,
      inFront: () => false,
      // The first post is slow: the other two calls arrive while it is awaited.
      post: async n => {
        posts.push(n);
        if (posts.length === 1) await held;
      },
    });
    await t.before();
    request("r1", "ann");
    const runs = [t.after("retry"), t.after("retry"), t.after("retry")];
    await new Promise(r => setTimeout(r, 10));
    release();
    await Promise.all(runs);
    // MUTATION (`after` not single-flight): the request is posted three times.
    expect(posts.map(n => n.conversationId)).toEqual(["r1"]);
    // What lands after the run is the next interval's, told once.
    request("r2", "ann");
    await t.after("retry");
    expect(posts.map(n => n.conversationId)).toEqual(["r1", "r2"]);
  });

  it("a request named at its first post is never posted again", async () => {
    user("ann", "Ann");
    const posts: OpenedPostOptions[] = [];
    const t = new OpenedTeller({
      db: f.db,
      selfUserId: ME,
      inFront: () => false,
      post: async (_n, o) => {
        posts.push(o);
      },
    });
    await t.before();
    request("r1", "ann");
    await t.after("push");
    await t.peopleChanged();
    expect(posts).toEqual([{ update: false }]);
  });
});

describe("the Android composer words an opened request or invitation by the names it was handed", () => {
  const composer = kotlin("WakeComposer.kt");
  const deposit = kotlin("DepositWake.kt");

  it("reads the names from the envelope built from an opened row, never from the directory", () => {
    expect(composer).toMatch(
      /val opened = fromOpenedRow && \(type == TYPE_MESSAGE_REQUEST \|\| type == TYPE_GROUP_INVITATION\)/,
    );
    expect(composer).toContain("if (opened) return composeOpenedAsk(env, type, silent)");
    // MUTATION: a server wake's key believed — only DepositWake puts the names on an envelope.
    expect(deposit).toContain(
      "if (noMessage && personName.isNotEmpty()) env.put(WakeComposer.KEY_PERSON_NAME, personName)",
    );
    expect(deposit).toContain(
      "if (invitation && groupName.isNotEmpty()) env.put(WakeComposer.KEY_GROUP_NAME, groupName)",
    );
  });

  it("words: '<name>' / 'wants to chat with you'; '<inviter> invited you to <group> | a group'", () => {
    const ask = composer.slice(composer.indexOf("internal fun composeOpenedAsk"));
    expect(ask).toMatch(
      /if \(person != null\) person to TEXT_REQUEST_NAMED else TITLE_REQUEST to TEXT_REQUEST_ANONYMOUS/,
    );
    expect(ask).toContain("person != null -> person + INVITED_YOU_TO + (group ?: A_GROUP)");
    expect(ask).toContain("group != null -> YOU_WERE_INVITED_TO + group");
    expect(ask).toContain("else -> TEXT_INVITED");
    expect(composer).toContain('INVITED_YOU_TO = " invited you to "');
    // The iPhone extension words the inviter alike.
    expect(read("native", "ios-nse", "DepositTeller.swift")).toContain(
      'invitedSuffix = " invited you to a group"',
    );
  });

  it("an update in place is quiet, and posted only while the earlier one is still shown", () => {
    expect(deposit).toContain(
      'env.put("silent", update || MessageNotifications.soundedRecently(conversationId))',
    );
    expect(deposit).toContain("onlyIfShown = update,");
    const post = kotlin("MessageNotifications.kt");
    expect(post).toMatch(
      /if \(onlyIfShown && !shown\) \{\s*Log\.i\(TAG, "message notification update skipped/,
    );
  });

  it("the iPhone extension names a request whose sender the directory knows", () => {
    const ios = read("native", "ios-nse", "DepositTeller.swift");
    expect(ios).toMatch(
      /case \.request:[\s\S]*if let who = who \{\s*return \.compose\(\s*title: who, body: rule\?\.text \?\? "wants to chat with you"/,
    );
  });
});

describe("nothing removes a posted notification without saying so (2)", () => {
  it("Android sets no badge through expo: its badge of 0 cancels every notification of the app", async () => {
    const calls: number[] = [];
    const directory: number[] = [];
    const deps = (platform: string) => ({
      platform,
      setBadgeCountAsync: async (n: number) => {
        calls.push(n);
      },
      directoryBadgeSet: (n: number) => directory.push(n),
    });
    // MUTATION: the Android guard dropped — a refresh of 0 behind the app clears the request.
    await setAppBadge(0, deps("android"));
    expect(calls).toEqual([]);
    await setAppBadge(0, deps("ios"));
    await setAppBadge(4, deps("ios"));
    expect(calls).toEqual([0, 4]);
    expect(directory).toEqual([0, 4]);
  });

  it("the badge hook sets the badge only through setAppBadge", () => {
    const hook = read("src", "shared", "hooks", "useNotificationSetup.ts");
    // The one call: handed to setAppBadge, which refuses it on Android.
    expect(hook.match(/Notifications\.setBadgeCountAsync\(/g)).toHaveLength(1);
    expect(hook).toContain("setBadgeCountAsync: n => Notifications.setBadgeCountAsync(n),");
    expect(hook).toMatch(/await setAppBadge\(count, \{\s*platform: Platform\.OS,/);
  });

  it("every native removal of a message notification is the one logged dismissal, on both channels", () => {
    const messages = kotlin("MessageNotifications.kt");
    const module = kotlin("AnchatNtfyModule.kt");
    expect(messages).toContain(
      'Log.i(TAG, "$reason: dismissed $dismissed message notification(s)")',
    );
    expect(messages).toMatch(
      /WakeDispatch\.MESSAGE_CHANNEL_ID,\s*WakeDispatch\.MESSAGE_QUIET_CHANNEL_ID,/,
    );
    // MUTATION: the foreground clear back in the module — a quiet notification stays, and its
    // removal says nothing.
    expect(module).toContain(
      'MessageNotifications.dismissMessageNotifications(context, "app came to the foreground")',
    );
    expect(module).not.toMatch(/nm\.cancel\(sbn\.id\)/);
    // A post says whether it replaced one of the same id.
    expect(messages).toContain("replaced=$shown");
    for (const file of [
      "WakeComposer.kt",
      "DepositWake.kt",
      "WakeDispatch.kt",
      "MessageNotifications.kt",
    ]) {
      expect(kotlin(file)).not.toMatch(/cancelAll\(/);
    }
  });
});

describe("the Settings switch follows the phone's permission (4)", () => {
  it("shows ON only with the setting on AND the permission granted", () => {
    expect(notificationsSwitchShows(true, { state: "granted" })).toBe(true);
    // MUTATION: the permission not read — ON on a phone that denied it.
    expect(notificationsSwitchShows(true, { state: "denied", canAskAgain: false })).toBe(false);
    expect(notificationsSwitchShows(true, { state: "undetermined" })).toBe(false);
    expect(notificationsSwitchShows(false, { state: "granted" })).toBe(false);
    // The first read in flight is not shown as known.
    expect(notificationsSwitchShows(true, null)).toBe(false);
    expect(notificationsSwitchShows(true, { state: "unavailable" })).toBe(true);
  });

  it("turning on prompts while the OS may ask, and opens its settings when it never will", () => {
    expect(permissionStepForTurningOn({ state: "granted" })).toBe("none");
    expect(permissionStepForTurningOn({ state: "undetermined" })).toBe("prompt");
    expect(permissionStepForTurningOn({ state: "denied", canAskAgain: true })).toBe("prompt");
    expect(permissionStepForTurningOn({ state: "denied", canAskAgain: false })).toBe(
      "open-settings",
    );
  });

  const rig = (
    settingOn: boolean,
    permission: Parameters<typeof permissionStepForTurningOn>[0],
  ) => {
    const did: string[] = [];
    return {
      did,
      deps: {
        settingOn: async () => settingOn,
        writeSetting: async (on: boolean) => {
          did.push(`write:${on}`);
        },
        readPermission: async () => permission,
        promptPermission: async () => {
          did.push("prompt");
          return { state: "granted" as const };
        },
        openPermissionSettings: async () => {
          did.push("open-settings");
        },
      },
    };
  };

  it("on: the account's wish first (only when off), then the permission; off: the wish alone", async () => {
    let r = rig(false, { state: "undetermined" });
    expect(await turnNotifications(true, r.deps)).toBe("prompt");
    expect(r.did).toEqual(["write:true", "prompt"]);
    // The setting already on, the permission denied for good: no second write, the settings page.
    r = rig(true, { state: "denied", canAskAgain: false });
    expect(await turnNotifications(true, r.deps)).toBe("open-settings");
    expect(r.did).toEqual(["open-settings"]);
    r = rig(false, { state: "granted" });
    await turnNotifications(true, r.deps);
    expect(r.did).toEqual(["write:true"]);
    r = rig(true, { state: "granted" });
    await turnNotifications(false, r.deps);
    expect(r.did).toEqual(["write:false"]);
  });

  it("a grant reaches the push topics at once, through the permission listener", () => {
    const hook = read("src", "shared", "hooks", "useOramaPushRegistration.ts");
    expect(hook).toMatch(
      /change\.kind === "notifications" && change\.status\.state === "granted"\) \{\s*void sync\("permission-granted"\)/,
    );
  });
});

describe("the device's receiving starts once per account", () => {
  it("only a sign-in or a change of account is a sign-in", () => {
    const a = { status: "authenticated", userId: "u1" };
    expect(signInChanged({ status: "unauthenticated", userId: null }, a)).toBe(true);
    expect(signInChanged({ status: "authenticated", userId: "u0" }, a)).toBe(true);
    // MUTATION: every publish while signed in — the token asked per field change.
    expect(signInChanged(a, { ...a })).toBe(false);
    expect(signInChanged(a, { status: "unauthenticated", userId: null })).toBe(false);
  });

  it("the hook starts the receiver after the standing's own judgement, once, and the store's publishes go through signInChanged", () => {
    const hook = read("src", "shared", "hooks", "useOramaPushRegistration.ts");
    const leave = hook.indexOf('if (standing === "leaves") {');
    const waits = hook.indexOf('if (standing === "waits") return;');
    const once = hook.indexOf("if (listeningFor === userId) return;");
    const start = hook.lastIndexOf("await pushChannel.syncReceiver(userId);");
    expect(leave).toBeGreaterThan(-1);
    // MUTATION: the receiver started before the standing is read — a leaving or waiting device
    // listens.
    expect(waits).toBeGreaterThan(leave);
    expect(once).toBeGreaterThan(waits);
    expect(start).toBeGreaterThan(once);
    expect(hook).toContain('if (signInChanged(prevAuth, auth)) void sync("signed-in");');
  });
});
