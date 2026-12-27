/**
 * The Android composer and the sealed store, held at the source
 * (Kotlin and Swift cannot run under Node; a native build compiles them).
 *
 *   - there is ONE path from a push to a notification, whichever transport
 *     carried it (the APK's ntfy stream, the Play build's FCM): the dispatch. A
 *     body that is not a wake is said and dropped, and the old raw-text branches
 *     are gone;
 *   - the composer handles every type of the wake contract;
 *   - a call takes its caller's name from the directory and shows "Someone" only
 *     when the directory has no entry;
 *   - the store never writes the names in plaintext, on either platform, and the
 *     iOS one is reachable by a locked, push-woken extension.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const NTFY = "modules/anchat-ntfy/android/src/main/java/expo/modules/anchatntfy";
const service = read(`${NTFY}/NtfyForegroundService.kt`);
const dispatch = read(`${NTFY}/WakeDispatch.kt`);
const composer = read(`${NTFY}/WakeComposer.kt`);
const messages = read(`${NTFY}/MessageNotifications.kt`);
const calls = read(`${NTFY}/CallNotifications.kt`);

/** The types of the wake contract (the server half is serverless/oramahost/pushwake.go). */
const CONTRACT_TYPES = [
  "message.new",
  "message.pinned",
  "message_request",
  "group_invitation",
  "join_request",
  "space_started",
  "ring",
  "ring.end",
  "badge.sync",
  "prekeys_low",
  "subscription",
  "security_alert",
  "mailbox.filling",
  "reports_pending",
];

/** The body of Kotlin function `name`, from its signature to the line that closes it. */
function fun_(src: string, name: string): string {
  const at = src.indexOf(`fun ${name}(`);
  if (at < 0) throw new Error(`no fun ${name}`);
  const close = src.indexOf("\n  }\n", at);
  return src.slice(at, close);
}

describe("one path from a push to a notification", () => {
  const handleLine = fun_(service, "handleLine");
  const handle = fun_(dispatch, "handle");

  it("the ntfy stream hands each message's body to the dispatch, and decides nothing itself", () => {
    // MUTATION: a branch left in the service - the Play build's FCM wakes take another path.
    expect(handleLine).toContain("WakeDispatch.handle(this, WakeTransport.NTFY, body, msgId)");
    expect(handleLine).not.toMatch(/PrekeysLowWake|WakeComposer|CallNotifications/);
  });

  it("routes a prekeys wake first, then every other body through the wake composer", () => {
    expect(handle.indexOf("PrekeysLowWake.parse(body)")).toBeGreaterThan(-1);
    expect(handle.indexOf("WakeComposer.parse(body)")).toBeGreaterThan(
      handle.indexOf("PrekeysLowWake.parse(body)"),
    );
    expect(handle).toContain("WakeComposer.handle(");
  });

  it("drops a body that is not a wake, saying so, and posts nothing for it", () => {
    const afterParse = handle.slice(handle.indexOf("WakeComposer.parse(body)"));
    // The line an ntfy message logs is the one it always logged: tag AnchatNtfy, "ntfy message is not…".
    expect(afterParse).toMatch(
      /if \(wake == null\) \{\s*Log\.w\(transport\.logTag, "\$\{transport\.label\} message is not a wake envelope[^\n]*\n\s*return\s*\}/,
    );
    expect(dispatch).toContain('NTFY("ntfy", "AnchatNtfy")');
    expect(service).toContain('private const val TAG = "AnchatNtfy"');
  });

  it("no longer renders a body as text: no plain branch, no message or system envelope", () => {
    expect(service).not.toContain("(plain)");
    expect(service).not.toContain("parseMessageEnvelope");
    expect(service).not.toContain("parseSystemEnvelope");
    expect(service).not.toContain("parseCallEnvelope");
    expect(service).not.toContain('optString("text")');
    expect(messages).not.toContain("parseMessageEnvelope");
    expect(messages).not.toContain("parseSystemEnvelope");
    expect(messages).not.toContain('"kind") == "message"');
    expect(messages).not.toContain('"kind") == "system"');
    // The one place a notification is posted from a push is the composer's.
    expect(service).not.toContain("MessageNotifications.post(");
    expect(dispatch).not.toContain("MessageNotifications.post(");
    expect(dispatch).not.toContain('optString("text")');
  });

  it("keeps the foreground suppression, the cross-account guard and the quiet channel", () => {
    // Read from the dispatch, which both transports feed: the ntfy service is
    // never started in a Play build.
    expect(composer).toContain("WakeDispatch.appForeground");
    expect(composer).toContain("WakeDispatch.activeConversationId");
    expect(composer).toContain("(cross-account)");
    expect(composer).toContain("composed.silent");
  });
});

describe("WakeComposer handles every type of the wake contract", () => {
  it.each(CONTRACT_TYPES)("%s has a constant, and a route", type => {
    expect(composer).toContain(`= "${type}"`);
  });

  it("composes the non-call, non-badge types from the directory", () => {
    const compose = fun_(composer, "compose");
    for (const t of [
      "TYPE_MESSAGE, TYPE_MESSAGE_PINNED",
      "TYPE_MESSAGE_REQUEST",
      "TYPE_GROUP_INVITATION",
      "TYPE_JOIN_REQUEST",
      "TYPE_SPACE_STARTED",
      "TYPE_SUBSCRIPTION",
      "TYPE_SECURITY_ALERT",
    ]) {
      expect(compose).toContain(`${t} ->`);
    }
  });

  it("sends a ring and its end to the call path before the composer, badge.sync to a dismissal, and composes no call", () => {
    // The server's call wakes are gone: a ring is a topic wake the dispatch hands over by type.
    for (const old of [
      "call.invite",
      "call.ended",
      "call.answered",
      "call.missed",
      "group_call.invite",
    ]) {
      expect([old, composer.includes(`"${old}"`)]).toEqual([old, false]);
    }
    expect(composer).not.toContain("CALL_TYPES");
    const handle = fun_(dispatch, "handle");
    // MUTATION: a ring left to the composer — it names no recipient and is dropped there.
    expect(handle).toMatch(
      /if \(wakeType == WakeComposer\.TYPE_RING \|\| wakeType == WakeComposer\.TYPE_RING_END\) \{\s*CallNotifications\.handleRingWake\(ctx, transport\.logTag, wake\)\s*return\s*\}/,
    );
    expect(handle.indexOf("CallNotifications.handleRingWake(")).toBeLessThan(
      handle.indexOf("WakeComposer.handle("),
    );
    expect(composer).toContain("TYPE_BADGE_SYNC -> handleBadge(ctx, env)");
    // MUTATION: a count read again, or every chat dismissed — a public group read on one
    // device takes down a DM's notification on the other.
    const badge = composer.slice(composer.indexOf("private fun handleBadge"));
    expect(badge.slice(0, badge.indexOf("\n  }"))).toMatch(
      /MessageNotifications\.dismissConversationNotifications\(\s*ctx, env\.optString\("conversationId"\),/,
    );
    expect(composer).not.toContain("dismissMessageNotifications");
    expect(composer).not.toContain('"badge"');
  });

  it("leaves prekeys_low to its own path", () => {
    expect(read(`${NTFY}/PrekeysLowWake.kt`)).toContain('const val TYPE = "prekeys_low"');
    expect(composer).not.toMatch(/TYPE_PREKEYS_LOW\s*->/);
  });

  it("takes the sound from the wake's own silent flag, for every composed type", () => {
    expect(composer).toContain('val silent = env.optBoolean("silent", false)');
    expect(composer).toMatch(
      /Composed\(\s*title, text, conv, env\.optString\("messageId"\), env\.optString\("roomConversationId"\), type, silent,/,
    );
  });

  it("names a message by its conversation: the wake carries no sender, and there is no decrypt to learn one", () => {
    expect(composer).not.toContain("senderId");
  });

  it("never decrypts: it reads the directory and nothing of the message store", () => {
    expect(composer).not.toMatch(/decrypt\(|Cipher|sqlite|SQLite/);
  });

  it("names the directory's absence and does not read it as an empty directory", () => {
    const wd = read(`${NTFY}/WakeDirectory.kt`);
    expect(wd).toContain("directory unreadable");
    expect(wd).toContain("no directory written for this account yet");
    expect(wd).toContain("return null");
  });
});

describe("calls take the caller's name from the directory", () => {
  const callerNameOf = fun_(calls, "callerNameOf");

  it("asks the directory by callerUserId and shows 'Someone' only without an entry, logged", () => {
    expect(callerNameOf).toContain("WakeDirectory.loadForActive(");
    expect(callerNameOf).toContain('.userName(envelope.optString("callerUserId"))');
    expect(callerNameOf).toMatch(/if \(named == null\) \{\s*Log\.w\(/);
    expect(callerNameOf).toContain("return named ?: GENERIC_CALLER");
    // The generic name is written once, in the constant this one place uses.
    expect(calls.match(/= "Someone"/g)).toHaveLength(1);
    expect(calls).not.toContain('ifBlank { "Someone" }');
  });

  it("believes a given callerName only on the app's own hand-over, never for a wake", () => {
    expect(callerNameOf).toContain('val isWake = envelope.optString("kind") == WakeComposer.KIND');
    expect(callerNameOf).toContain("if (!isWake && given.isNotBlank()) return given");
  });

  it("puts no name in the log", () => {
    expect(calls).not.toMatch(/Log\.[iwed]\([^\n]*\$\{?callerName/);
    expect(composer).not.toMatch(/Log\.[iwed]\([^\n]*\$\{?(caller|title|name)\b/);
  });

  it("understands an envelope's ended and missed as the end of a ring", () => {
    expect(calls).toContain("EVENT_ENDED, EVENT_MISSED ->");
    expect(calls).not.toContain('"call.ended" ->');
  });
});

describe("the store never holds the names in plaintext", () => {
  const android = read(
    "modules/anchat-notify/android/src/main/java/expo/modules/anchatnotify/NotificationDirectoryStore.kt",
  );
  const swift = read("modules/anchat-notify/ios/NotificationDirectoryStore.swift");

  it("Android seals with AES-GCM under a non-exportable Keystore key, the account inside the seal", () => {
    expect(android).toContain('"AES/GCM/NoPadding"');
    expect(android).toContain('"AndroidKeyStore"');
    expect(android).toContain('private const val AAD = "anchat-notify-directory-v2"');
    expect(android).toContain('cipher.doFinal("$accountId\\n$json".toByteArray(Charsets.UTF_8))');
    expect(android).not.toMatch(/writeText|FileWriter|\.writeBytes\(json/);
    expect(android).not.toContain("setUserAuthenticationRequired(true)");
  });

  it("iOS seals with AES-GCM in the App Group container under a shared-keychain key readable after first unlock", () => {
    expect(swift).toContain("AES.GCM.seal(");
    expect(swift).toContain(
      'Data("\\(accountId)\\n\\(json)".utf8), using: sealingKey, authenticating: additionalData',
    );
    expect(swift).toContain(
      "add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly",
    );
    expect(swift).toContain("kSecAttrAccessGroup");
    expect(swift).toMatch(/containerURL\(\s*forSecurityApplicationGroupIdentifier/);
    expect(swift).toContain("completeFileProtectionUntilFirstUserAuthentication");
    expect(swift).not.toMatch(/write\(to: url\)|json\.write|\.write\(toFile/);
  });

  it("the app declares the group and the keychain group the extension needs, named for the bundle id", () => {
    const cfg = read("app.config.js");
    // Named for the bundle id by plugins/notifyIds.js, the one place the extension reads them from too.
    expect(cfg).toContain("const notifyAppGroup = notifyAppGroupOf(variant.id)");
    expect(cfg).toContain('"com.apple.security.application-groups": [notifyAppGroup]');
    expect(cfg).toMatch(
      /"keychain-access-groups": \[`\$\(AppIdentifierPrefix\)\$\{variant\.id\}`, notifyKeychainGroup\]/,
    );
    expect(cfg).toContain("[INFO_KEY_APP_GROUP]: notifyAppGroup");
    expect(cfg).toContain("[INFO_KEY_KEYCHAIN_GROUP]: notifyKeychainGroup");
  });
});

describe("the title and text rules are one table for both platforms", () => {
  const table = JSON.parse(read("modules/anchat-notify/wake-composition.json")) as {
    separator: string;
    types: Record<string, { text: string; genericTitle: string; genericText: string }>;
  };

  it("names every composed type of the contract, and no more", () => {
    expect(Object.keys(table.types).sort()).toEqual(
      [
        "message.new",
        "message.pinned",
        "message_request",
        "group_invitation",
        "join_request",
        "space_started",
        "security_alert",
        // The device's mailbox is filling.
        "mailbox.filling",
        // Reports are open (a reviewer's device).
        "reports_pending",
      ].sort(),
    );
  });

  it("every literal the table gives is a string the Android composer shows", () => {
    for (const [type, rule] of Object.entries(table.types)) {
      for (const literal of [rule.genericTitle, rule.genericText]) {
        // The app's name stands for the host's `appName`; "Someone" is a constant too.
        if (literal === "AnChat") continue;
        expect([type, composer.includes(`"${literal}"`)]).toEqual([type, true]);
      }
    }
    expect(composer).toContain(`ROOM_SEPARATOR = "${table.separator}"`);
    expect(table.separator).toBe(" \u00b7 ");
  });
});

describe("review fixes held at the source", () => {
  const store = read(
    "modules/anchat-notify/android/src/main/java/expo/modules/anchatnotify/NotificationDirectoryStore.kt",
  );
  const directory = read(`${NTFY}/WakeDirectory.kt`);
  const erase = store.slice(store.indexOf("private fun destroyAccountFile(ctx"));

  it("an Android erase deletes the key BEFORE the file, and eraseAll sweeps orphan aliases by prefix", () => {
    const body = erase.slice(0, erase.indexOf("\n  }\n"));
    expect(body.indexOf("store.deleteEntry(alias)")).toBeGreaterThan(-1);
    expect(body.indexOf("store.deleteEntry(alias)")).toBeLessThan(body.indexOf("file.delete()"));
    expect(store).toMatch(/store\.aliases\(\)[^]*startsWith\(KEY_ALIAS_PREFIX\)/);
  });

  it("every read failure of the file or the Keystore becomes DirectoryUnreadableException", () => {
    for (const caught of [
      "IOException",
      "GeneralSecurityException",
      "ProviderException",
      "RuntimeException",
    ]) {
      expect(store).toMatch(
        new RegExp(`catch \\(e: ${caught}\\) \\{[^}]*DirectoryUnreadableException`),
      );
    }
  });

  it("with no active account no directory is opened; composers go through loadForActive", () => {
    expect(directory).toContain("if (activeUserId.isNullOrBlank())");
    expect(composer).toContain("WakeDirectory.loadForActive(ctx, recipient, activeUserId)");
    expect(composer).not.toContain("WakeDirectory.load(");
    expect(calls).not.toContain("WakeDirectory.load(");
  });

  it("each fallback is logged with its reason", () => {
    for (const reason of [
      "the directory has no entry for the conversation",
      "the directory has no entry for the room",
      "the directory does not know who asked",
      "a tier this build does not know",
      "an event this build does not know",
    ]) {
      expect(composer).toContain(reason);
    }
  });

  it("the ring takes no fallback name from JS: the driver passes the caller's real name or none", () => {
    // The ring is the app's own audio session's (AndroidAppAudioSession), for every call.
    expect(read("src/calling/audio/AndroidAppAudioSession.ts")).toContain(
      "callerName: ctx.callerName",
    );
    expect(read("src/calling/audio/CallAudioController.ts")).toMatch(
      /callerName:\s*call\.direction === CallDirection\.INCOMING \? getCaller\(call\)\?\.displayName : undefined/,
    );
    expect(read("src/calling/native/CallKeepService.android.ts")).not.toContain('|| "Unknown"');
  });
});

describe("a subscription is never started without its account", () => {
  // Notifications turned off and on in Settings stopped the
  // service (which cleared its whole config, the active account with it) and
  // started it again with the topic only, so every wake after that was composed
  // with no names until the next registration happened to write the account.
  // The account now lives with the dispatch (WakeDispatch), which a stop of the
  // subscription does not clear; a start still records it.
  const module = read(`${NTFY}/AnchatNtfyModule.kt`);
  const channel = read("src/channels/direct/push.ts");

  it("start() is given the account, and refuses without one", () => {
    expect(read("modules/anchat-ntfy/src/AnchatNtfy.types.ts")).toMatch(/^\s*userId: string;$/m);
    expect(channel).toMatch(/startNtfySubscription\(\{[^}]*\buserId,[^}]*\}\)/);
    expect(module).toContain("putExtra(NtfyForegroundService.EXTRA_USER_ID, config.userId)");
    expect(module).toMatch(/config\.topic\.isBlank\(\) \|\| config\.userId\.isBlank\(\)/);
  });

  it("the account is recorded with the topic, in the dispatch, and a stop does not clear it", () => {
    const persist = service.slice(
      service.indexOf("fun persistConfig"),
      service.indexOf("fun clearConfig"),
    );
    expect(persist).toContain(
      "PhoneRecords.pushSubscription(ctx).set(PhoneRecords.Subscription(baseUrl, topic, appName).record())",
    );
    // MUTATION: the start no longer recording the account - a wake after it is composed with no names.
    expect(persist).toContain("WakeDispatch.setState(ctx, userId, appName)");
    // A stop clears the subscription's record only.
    expect(service).toMatch(
      /fun clearConfig\(ctx: Context\) \{\s*PhoneRecords\.pushSubscription\(ctx\)\.set\(null\)\s*\}/,
    );
    expect(service).toContain("persistConfig(this, baseUrl, topic, appName, userId)");
    // Its own record: the subscription's clear cannot reach it.
    expect(dispatch).toContain("PhoneRecords.wakeState(ctx)");
    expect(dispatch).not.toContain("pushSubscription");
  });

  it("a restart without the account in hand (boot, system restart) takes the recorded one, and none is no service", () => {
    const saved = service.slice(
      service.indexOf("private fun startSaved()"),
      service.indexOf("private fun startStreaming()"),
    );
    expect(saved).toContain("WakeDispatch.State.parse(wake.get()).activeUserId");
    expect(saved).toMatch(/if \(saved != null && userId != null\) \{/);
    expect(saved).toMatch(
      /\(subscription\.loaded\(\) && saved == null\) \|\| \(wake\.loaded\(\) && userId == null\)\) \{\s*Log\.w\([^\n]*\n\s*withContext\(Dispatchers\.Main\) \{ stopEverything\(\) \}/,
    );
    expect(service).toMatch(
      /topic\.isBlank\(\) \|\| userId\.isBlank\(\)\) \{\s*Log\.w\([^\n]*\n\s*stopEverything\(\)/,
    );
  });
});

describe("a muted conversation never rings from a wake", () => {
  const directory = read(`${NTFY}/WakeDirectory.kt`);
  // The decision (names, mute, the chat on screen, the setting) is `decide`, which every post of a
  // server wake goes through: one at a time (`post`) and a caught-up feed (`postFeedWakes`).
  const post = fun_(composer, "decide");
  const isMuted = fun_(directory, "isMuted");

  it("drops a muted message or pin wake before anything is posted, and says so by name", () => {
    // MUTATION: the check moved after MessageNotifications.post - the muted group rings.
    const gate = post.indexOf("directory.isMuted(");
    expect(gate).toBeGreaterThan(-1);
    expect(post).not.toContain("MessageNotifications.post(");
    for (const caller of [fun_(composer, "post"), fun_(composer, "postFeedWakes")]) {
      const decided = caller.indexOf("decide(");
      expect(decided).toBeGreaterThan(-1);
      expect(decided).toBeLessThan(caller.indexOf("MessageNotifications.post("));
    }
    expect(post).toContain("wake muted: not posted");
    expect(post).toMatch(/TYPE_MESSAGE \|\| kind == TYPE_MESSAGE_PINNED/);
  });

  it("asks only when a directory is open: with none no mute is known and the text is generic", () => {
    // MUTATION: `directory != null` removed - a null directory would be read as muted or crash.
    expect(post).toMatch(/directory != null &&\s*directory\.isMuted/);
  });

  it("applies main's rule: for ever, until an instant ahead, room or its parent group", () => {
    // MUTATION: an expired mute counted as muted, or the parent group ignored.
    expect(directory).toContain("val until = c.mutedUntil ?: return true");
    expect(directory).toContain("end > now");
    expect(isMuted).toContain("entry.parentGroupId");
    expect(isMuted).toContain("listOf(conversationId, roomConversationId)");
  });

  it("reads the file's mutedUntil as absent / null / string", () => {
    expect(directory).toContain('c.has("mutedUntil")');
    expect(directory).toContain('c.isNull("mutedUntil")');
  });
});

describe("a stream that was down catches the mailbox up once it reopens", () => {
  it("the first stream of the process and every stream after an error pull the mailbox once", () => {
    // MUTATION: no catch-up — a phone back from airplane mode posts nothing of
    // what came while it was off until the app is opened (the wakes are not
    // replayed: no since=, which would ring calls that ended).
    expect(service).toMatch(/val url = "\$\{baseUrl\.trimEnd\('\/'\)\}\/\$topic\/json"\n/);
    const loop = service.slice(
      service.indexOf("private fun startStreaming"),
      service.indexOf("private suspend fun streamOnce"),
    );
    expect(loop).toMatch(/catchUpOnOpen = true\s*\n\s*while \(coroutineContext\.isActive\)/);
    expect(loop.slice(loop.indexOf("catch (e: Exception)"))).toMatch(/catchUpOnOpen = true/);
    const once = service.slice(
      service.indexOf("private suspend fun streamOnce"),
      service.indexOf("private fun handleLine"),
    );
    expect(once).toMatch(
      /stream open[\s\S]*if \(catchUpOnOpen\) \{\s*catchUpOnOpen = false\s*catchUpMailbox\(\)/,
    );
  });

  it("the catch-up is a deposit wake for the signed-in account, nothing else", () => {
    const fn = service.slice(
      service.indexOf("private fun catchUpMailbox"),
      service.indexOf("private fun handleLine"),
    );
    expect(fn).toMatch(/WakeDispatch\.activeUser\(this\)/);
    expect(fn).toMatch(/DepositWake\.handle\(this, user, false, user\)/);
  });
});

describe("no wake names an account", () => {
  const handle = fun_(dispatch, "handle");
  const ios = read("native/ios-nse/NotificationService.swift");
  const telling = read("native/ios-nse/DepositTelling.swift");

  it("Android maps the tag `t` of every wake through the phone's tag table before the cross-account check", () => {
    const mapped = handle.indexOf(
      "val account = tagAccount(ctx, transport, wakeType, wake.optString(KEY_TAG)) ?: return",
    );
    expect(mapped).toBeGreaterThan(handle.indexOf("WakeComposer.parse(body)"));
    // A ring is the call path's, which maps its own tag; every other wake is mapped here, before
    // the deposit branch and the composer.
    expect(mapped).toBeGreaterThan(handle.indexOf("CallNotifications.handleRingWake"));
    expect(mapped).toBeLessThan(handle.indexOf("DepositWake.TYPE"));
    expect(handle.indexOf("DepositWake.TYPE")).toBeLessThan(handle.indexOf("WakeComposer.handle("));
    expect(handle).toMatch(/WakeComposer\.handle\(\s*ctx, account, wake,/);
    // The low-pool wake too, before anything else.
    expect(handle).toMatch(
      /val account = tagAccount\(ctx, transport, PrekeysLowWake\.TYPE, prekeysLowEnvelope\.optString\(KEY_TAG\)\) \?: return\s*PrekeysLowWake\.handle\(ctx, account, prekeysLowEnvelope, activeUser\(ctx\)\)/,
    );
    expect(dispatch).toContain('const val KEY_TAG = "t"');
    expect(dispatch).toContain("PushTagStore.accountFor(ctx, tag)");
    expect(dispatch).toContain("push.tag_unknown");
    // MUTATION: `recipientUserId` read from a wake — a wake naming an account would be believed.
    expect(dispatch).not.toMatch(/optString\("recipientUserId"\)/);
    expect(composer).not.toMatch(/optString\("recipientUserId"\)/);
    expect(read(`${NTFY}/PrekeysLowWake.kt`)).not.toMatch(/optString\("recipientUserId"\)/);
    // An opened row's envelope carries no account either: it is handed beside it.
    expect(read(`${NTFY}/DepositWake.kt`)).not.toMatch(/\.put\("recipientUserId"/);
    expect(composer).not.toMatch(/DepositWake\.handle/);
  });

  it("the iPhone's extension maps the tag `t` of every wake and never reads recipientUserId", () => {
    const tell = ios.slice(
      ios.indexOf("private func tellDeposit"),
      ios.indexOf("private static func said"),
    );
    expect(tell).toContain("Self.wakeAccount(wake, onNote: note)");
    const server = ios.slice(
      ios.indexOf("static func serverWake("),
      ios.indexOf("private static func noteBadge"),
    );
    // MUTATION: the server wake's account read from `recipientUserId` — no wake carries one.
    expect(server).toContain(
      "guard let recipient = wakeAccount(wake, onNote: { tagProblem = $0 }) else {",
    );
    expect(ios).not.toMatch(/\["recipientUserId"\] as\? String/);
    expect(ios).toContain('wake?["t"] as? String');
    expect(ios).toContain("PushTagStore.account(forTag: tag)");
    expect(ios).toContain("push.tag_unknown");
    expect(telling).toMatch(/static func run\(\s*accountId: String\?/);
  });
});

describe("a wake about an item is read at its position by the app, never composed as it came", () => {
  const position = read(`${NTFY}/PositionWake.kt`);
  const service = read(`${NTFY}/AnchatWakePositionTaskService.kt`);
  const module = read(`${NTFY}/AnchatNtfyModule.kt`);
  const manifest = read("modules/anchat-ntfy/android/src/main/AndroidManifest.xml");
  const handle = fun_(dispatch, "handle");

  it("the dispatch hands a wake with a position to the task, after the tag and before the composer", () => {
    const at = handle.indexOf("PositionWake.positionOf(wake) != null");
    // MUTATION: composed as it came — a public group's message reads "AnChat", a muted one rings.
    expect(at).toBeGreaterThan(handle.indexOf("tagAccount("));
    expect(at).toBeLessThan(handle.indexOf("WakeComposer.handle("));
    expect(handle).toContain(
      "PositionWake.handle(ctx, account, wake, body, messageId, activeUser(ctx))",
    );
  });

  it("a task Android refuses to start posts the generic wording, said by name", () => {
    const refused = position.slice(position.indexOf("} catch (e: Exception) {"));
    // MUTATION: logged and stopped — a public group's message on a phone behind is never told.
    expect(refused).toMatch(
      /Log\.e\(TAG, "wake\.position_task_not_started[^"]*"\)[\s\S]{0,200}?WakeComposer\.handle\(\s*ctx, userId, wake, body, ntfyId,/,
    );
    // Composed as a server wake (the setting and the mute read there), never as an opened row.
    expect(refused).not.toContain("fromOpenedRow");
  });

  it("the types whose item is at a position, and no other", () => {
    for (const t of [
      "TYPE_MESSAGE",
      "TYPE_MESSAGE_PINNED",
      "TYPE_GROUP_INVITATION",
      "TYPE_SPACE_STARTED",
      "TYPE_BADGE_SYNC",
    ]) {
      expect(position).toContain(`WakeComposer.${t},`);
    }
    // The security alert goes to the task too: the device it is
    // about is read at its position, and it is owed natively until the task settles it.
    expect(position).toContain("WakeComposer.TYPE_SECURITY_ALERT");
    // A join request has no position.
    expect(position).not.toContain("TYPE_JOIN_REQUEST");
    expect(position).toContain('const val TASK_NAME = "AnchatWakePosition"');
    expect(read("src/headless/registerHeadlessTasks.ts")).toContain(
      'WAKE_POSITION_TASK = "AnchatWakePosition"',
    );
  });

  it("the task service is declared, not exported, and starts the task with the account and the wake", () => {
    expect(manifest).toMatch(
      /android:name="expo\.modules\.anchatntfy\.AnchatWakePositionTaskService"\s*android:exported="false"/,
    );
    expect(service).toContain('putString("user_id", userId)');
    expect(service).toContain('putString("wake", wake)');
  });

  it("the wake handed back is composed as a server wake, never as an opened row", () => {
    const fn = module.slice(module.indexOf('AsyncFunction("postResolvedWake")'));
    const body = fn.slice(0, fn.indexOf("\n    }\n"));
    expect(body).toContain("WakeComposer.handle(");
    // MUTATION: `fromOpenedRow = true` — a server wake's keys believed as an opened row's names.
    expect(body).not.toContain("fromOpenedRow");
  });

  it("a message wake whose item was not read is the generic message, never dropped", () => {
    const compose = fun_(composer, "compose");
    expect(compose).not.toMatch(/if \(conv\.isBlank\(\)\) null/);
    expect(compose).toContain("TYPE_MAILBOX_FILLING -> Composed(TITLE_FILLING, TEXT_FILLING");
  });
});
