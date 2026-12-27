/**
 * Android keeps no call or notification metadata in the clear at rest: the five small records of
 * rings, notification taps and pushes are sealed (`PhoneRecords.kt`, anchat-ntfy), held at the
 * source (Kotlin cannot run under Node; RecordSlotTest.kt runs the slot's logic on the JVM).
 *
 *   1. the stores' files keep nothing in SharedPreferences;
 *   2. the five records: fixed names (never built from an id) and their lifetimes;
 *   3. a sealed file is only ever what the seal returned, and a failed seal writes nothing;
 *   4. the upgrade reads an earlier build's plaintext and only removes it; the long-lived records'
 *      plaintext goes only once sealed;
 *   5. a ring never waits on its own record;
 *   6. the records go with an account, at the four places its declines go;
 *   7. the APK's service reads its saved subscription off the main thread, foreground first;
 *   8. the push topic is in no log line;
 *   9. the records are loaded when any process of the app starts, and the expired ones swept at
 *      every wake.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), "utf8");
const NTFY = "modules/anchat-ntfy/android/src/main/java/expo/modules/anchatntfy";
const kotlin = (name: string) => read(NTFY, name);

/** The text of the block that opens at the first `{` after `start`, braces matched. */
function block(text: string, start: string): string {
  const at = text.indexOf(start);
  expect([start, at >= 0]).toEqual([start, true]);
  const open = text.indexOf("{", at);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return text.slice(at, i + 1);
  }
  throw new Error(`no end to ${start}`);
}

const records = kotlin("PhoneRecords.kt");

describe("1. the stores keep nothing in SharedPreferences", () => {
  it.each([
    "RingMemory.kt",
    "CallNotifications.kt",
    "MessageNotifications.kt",
    "WakeDispatch.kt",
    "NtfyForegroundService.kt",
    "BootReceiver.kt",
    "PhoneRecords.kt",
    "RecordSlot.kt",
    "SealedFile.kt",
  ])("%s", name => {
    // MUTATION: one put back — the store is plaintext at rest again.
    expect(kotlin(name)).not.toMatch(/getSharedPreferences|MODE_PRIVATE|\.edit\(\)/);
  });
});

describe("2. the five records", () => {
  it("have fixed names, and the slots are named only by them", () => {
    const names: Record<string, string> = {
      RING_MEMORY: "ring-memory",
      CALL_ACTION: "call-action",
      MESSAGE_TAP: "message-tap",
      WAKE_STATE: "wake-state",
      PUSH_SUBSCRIPTION: "push-subscription",
      FEED_TOLD: "feed-told",
    };
    for (const [constant, name] of Object.entries(names)) {
      expect(records).toContain(`const val ${constant} = "${name}"`);
    }
    // Every slot is made with one of those constants: no name is built from an id.
    const made = [...records.matchAll(/return slot\(app, ([A-Z_]+),/g)].map(m => m[1]);
    expect(made.sort()).toEqual(Object.keys(names).sort());
    // And nothing outside PhoneRecords makes one.
    for (const name of [
      "RingMemory.kt",
      "CallNotifications.kt",
      "MessageNotifications.kt",
      "WakeDispatch.kt",
      "NtfyForegroundService.kt",
    ]) {
      expect([name, kotlin(name).includes("PhoneRecords.slot(")]).toEqual([name, false]);
    }
  });

  it("live as long as their window, and the two that pushes depend on are held when busy", () => {
    expect(records).toContain("slot(app, RING_MEMORY, RingMemory.KEEP_MS, false)");
    expect(records).toContain("slot(app, CALL_ACTION, CallNotifications.PENDING_TTL_MS, false)");
    expect(records).toContain("slot(app, MESSAGE_TAP, MessageNotifications.PENDING_TTL_MS, false)");
    expect(records).toContain("slot(app, WAKE_STATE, null, true)");
    expect(records).toContain("slot(app, PUSH_SUBSCRIPTION, null, true)");
    expect(kotlin("RingMemory.kt")).toContain("const val KEEP_MS = 90_000L");
    expect(kotlin("CallNotifications.kt")).toContain("const val PENDING_TTL_MS = 120_000L");
    expect(kotlin("MessageNotifications.kt")).toContain("const val PENDING_TTL_MS = 300_000L");
  });

  it("live in the no-backup directory, one file each, sealed under a key of their own", () => {
    const file = kotlin("SealedFile.kt");
    expect(file).toContain('File(app.noBackupFilesDir, "$name.bin")');
    expect(file).toContain("NotificationDirectoryStore.sealRecord(name, plain)");
    expect(file).toContain("NotificationDirectoryStore.openRecord(name, bytes)");
  });
});

describe("3. a sealed file is only ever what the seal returned", () => {
  it("writes the sealed bytes and nothing else, and a failed seal writes nothing", () => {
    const sealedFile = kotlin("SealedFile.kt");
    const replace = block(sealedFile, "override fun replace(text: String?)");
    // The bytes written are the seal's, through the one synced replace; no seal, no write.
    expect(replace).toMatch(/val sealed = sealReplacingDeadKey\([\s\S]*\) \?: return false/);
    expect(replace).toContain("return replaceFileSynced(file(), temp(), sealed)");
    /** A top-level function's text: from its name to the next doc comment, or the file's end. */
    const fn = (start: string) => {
      const at = sealedFile.indexOf(start);
      expect([start, at >= 0]).toEqual([start, true]);
      const end = sealedFile.indexOf("\n/**", at);
      return sealedFile.slice(at, end < 0 ? undefined : end);
    };
    const write = fn("internal fun replaceFileSynced(");
    const writes = [...write.matchAll(/\.write\(([^)]*)\)/g)].map(m => m[1]);
    expect(writes).toEqual(["bytes"]);
    // Forced to the disk before the rename, and the old file never deleted before it.
    expect(write.indexOf("sync(out)")).toBeGreaterThan(write.indexOf("out.write(bytes)"));
    expect(write.indexOf("temp.renameTo(target)")).toBeGreaterThan(write.indexOf("sync(out)"));
    expect(write).not.toMatch(/target\.delete\(\)/);
    // The seal's failure replaces the key only when it is dead, and writes nothing itself.
    const seal = fn("internal fun sealReplacingDeadKey(");
    expect(seal).toMatch(/if \(!keyIsDead\(e\)\) \{\s*null/);
    expect(seal).not.toMatch(/outputStream|writeText|writeBytes|delete\(/);
    expect(fn("internal fun keyIsDead(")).toContain(
      "e is InvalidKeyException || e is UnrecoverableKeyException",
    );
    // MUTATION: the plaintext written when the seal fails — the record is readable at rest.
    expect(replace).not.toMatch(/write\(plain\)|writeText\(text\)/);
  });

  it("is destroyed key first, then its file, and a failure of either reaches the erase", () => {
    const file = kotlin("SealedFile.kt");
    const destroy = file.slice(
      file.indexOf("override fun destroy()"),
      file.indexOf("internal fun destroyKeyThenFile("),
    );
    // The order and the throw run on the JVM (RecordSlotTest: destroyKeyThenFile).
    expect(destroy).toContain("destroyKeyThenFile(");
    expect(destroy).toContain("eraseKey = { NotificationDirectoryStore.eraseRecordKey(name) }");
    expect(destroy).toContain("!f.exists() || f.delete()");
    // MUTATION: the slot's erase swallows the failure — the JavaScript is told the record went.
    const erase = block(kotlin("RecordSlot.kt"), "fun erase()");
    expect(erase).toContain("store.destroy()");
    expect(erase).toContain("failure?.let { throw it }");
  });
});

describe("4. the upgrade reads an earlier build's plaintext once, and only removes it", () => {
  const legacy = kotlin("LegacyPlainPrefs.kt");

  it("never writes a value", () => {
    expect(legacy).not.toMatch(/\.put[A-Z][A-Za-z]*\(/);
    expect(legacy).not.toMatch(/\.clear\(\)/);
  });

  it("reads each of the five, and each has its removal", () => {
    for (const fn of ["ringMemory", "callAction", "messageTap", "wakeState", "subscription"]) {
      const body = block(legacy, `fun ${fn}(ctx: Context): Adopted?`);
      expect([fn, /shortLived\(|longLived\(|remove\(/.test(body)]).toEqual([fn, true]);
    }
    expect(block(legacy, "fun ringMemory(ctx: Context)")).toContain("shortLived(ctx, RING_PREFS");
    expect(block(legacy, "fun callAction(ctx: Context)")).toContain(
      "shortLived(ctx, NTFY_PREFS, CALL_KEYS)",
    );
    expect(block(legacy, "fun messageTap(ctx: Context)")).toContain(
      "shortLived(ctx, NTFY_PREFS, TAP_KEYS)",
    );
    expect(block(legacy, "fun wakeState(ctx: Context)")).toContain(
      "longLived(ctx, PhoneRecords.WAKE_STATE, WAKE_PREFS, keys)",
    );
    expect(block(legacy, "fun subscription(ctx: Context)")).toContain(
      "longLived(ctx, PhoneRecords.PUSH_SUBSCRIPTION, NTFY_PREFS, SUB_KEYS)",
    );
  });

  it("removes the long-lived records' plaintext only once sealed", () => {
    const long = block(legacy, "private fun longLived(");
    // MUTATION: removed before the seal — a failed seal loses the account or the subscription,
    //   and the APK has no pushes until the app is opened.
    expect(long).toMatch(
      /if \(sealed\) remove\(ctx, prefs, keys\) else Log\.w\(TAG, "records\.adoption_held name=\$record"\)/,
    );
    const short = block(legacy, "private fun shortLived(");
    expect(short).toMatch(/\{ _ -> remove\(ctx, prefs, keys\) \}/);
  });

  it("opens an old file only when it is there, and deletes it once it holds no key", () => {
    const open = block(legacy, "private fun open(ctx: Context, prefs: String)");
    expect(open.indexOf(".exists()")).toBeLessThan(open.indexOf("getSharedPreferences"));
    expect(block(legacy, "private fun remove(")).toMatch(
      /if \(p\.all\.isEmpty\(\) && !ctx\.deleteSharedPreferences\(prefs\)\)/,
    );
  });
});

describe("5. a ring never waits on its own record", () => {
  it("the ring memory is written behind", () => {
    const memory = kotlin("RingMemory.kt");
    // MUTATION: `set` — a ring posted on the main thread waits for its own seal.
    expect(memory).toContain("PhoneRecords.ringMemory(ctx).setBehind(");
    expect(memory).not.toMatch(/ringMemory\(ctx\)\.set\(/);
  });
});

describe("6. the records go with an account, where its declines go", () => {
  it("the module erases them", () => {
    expect(kotlin("AnchatNtfyModule.kt")).toMatch(
      /AsyncFunction\("erasePhoneRecords"\) \{ accountId: String\?, keepAccountIds: List<String>\? ->\s*PhoneRecords\.erase\(context, accountId, keepAccountIds\)/,
    );
    expect(read("modules/anchat-ntfy/src/index.ts")).toContain(
      "await nativeModule.erasePhoneRecords(accountId, keepAccountIds);",
    );
  });

  it("every record's erase is tried, and the first failure is thrown after", () => {
    const erase = block(
      records,
      "fun erase(ctx: Context, accountId: String?, keepAccountIds: List<String>?)",
    );
    // MUTATION: an erase not wrapped — one record that fails keeps the ones after it on the phone.
    expect(erase.match(/\.erase\(\)/g)?.length).toBe(
      erase.match(/attempt \{ \w+\.erase\(\) \}/g)?.length,
    );
    expect(erase.trimEnd().endsWith("failure?.let { throw it }\n  }")).toBe(true);
  });

  it("each of the four sites erases them right after the declines", () => {
    const files = read("src/features/settings/services/eraseAccountFiles.ts");
    const forget = files.indexOf("await quietly(() => eraseCallDeclinesOf(accountId));");
    expect(forget).toBeGreaterThan(0);
    expect(files.indexOf("await quietly(() => erasePhoneRecordsOf(accountId));")).toBeGreaterThan(
      forget,
    );
    const sweep = files.indexOf(
      "await quietly(() => eraseCallDeclinesOfUnknownAccounts(onDevice));",
    );
    expect(sweep).toBeGreaterThan(0);
    // MUTATION: the sweep by the signed-in account — before the session is restored it is nobody.
    expect(
      files.indexOf("await quietly(() => erasePhoneRecordsOfUnknownAccounts(onDevice));"),
    ).toBeGreaterThan(sweep);

    const teardown = read("src/features/settings/services/accountTeardown.ts");
    const declines = teardown.indexOf("await eraseCallDeclinesOf(userId);");
    expect(declines).toBeGreaterThan(0);
    expect(teardown.indexOf("await erasePhoneRecordsOf(userId);")).toBeGreaterThan(declines);

    const root = read("src/infrastructure/CompositionRoot.ts");
    expect(root).toMatch(/erasePhoneRecordsOf\(opts\.currentUserId\)/);
    expect(root).toMatch(/\} finally \{\s*await declines\(\);\s*await records\(\);\s*\}/);
  });

  it("an account's erase reads the active account before it changes it", () => {
    const erase = block(
      records,
      "fun erase(ctx: Context, accountId: String?, keepAccountIds: List<String>?)",
    );
    expect(erase.indexOf("val active = state.activeUserId")).toBeLessThan(
      erase.indexOf("subscription.erase()"),
    );
    expect(erase.indexOf("subscription.erase()")).toBeLessThan(erase.lastIndexOf("wake.erase()"));
  });
});

describe("7. the APK's service reads its saved subscription off the main thread", () => {
  const service = kotlin("NtfyForegroundService.kt");

  it("foreground first, then the saved config inside the stream's coroutine", () => {
    const start = service.slice(
      service.indexOf("override fun onStartCommand"),
      service.indexOf("override fun onDestroy"),
    );
    const foreground = start.indexOf("startForegroundServiceNotification()");
    expect(foreground).toBeGreaterThan(0);
    expect(start.indexOf("startSaved()")).toBeGreaterThan(foreground);
    // Nothing in onStartCommand opens a record.
    expect(start).not.toMatch(/\.get\(\)|savedTopic|savedBaseUrl|WakeDispatch\.activeUser/);
    const saved = block(service, "private fun startSaved()");
    expect(saved).toContain("connectJob = s.launch {");
    expect(saved).toContain("PhoneRecords.Subscription.parse(subscription.get())");
    // A Keystore that fails this once is read again on the stream's backoff, said by name.
    expect(saved).toMatch(/ntfy\.subscription_unreadable[\s\S]*delay\(backoffMs\)/);
  });

  it("the boot receiver starts it through the one check, which opens nothing", () => {
    expect(kotlin("BootReceiver.kt")).toContain(
      "if (!NtfyForegroundService.hasSavedConfig(context)) return",
    );
    const check = service.slice(
      service.indexOf("fun hasSavedConfig"),
      service.indexOf("var isRunning"),
    );
    expect(check).toContain("mayHold()");
    expect(check).not.toContain(".get()");
  });
});

describe("8. the push topic is in no log line", () => {
  it("no Log line of the service prints the topic or the stream's URL", () => {
    const service = kotlin("NtfyForegroundService.kt");
    const lines = [...service.matchAll(/Log\.[dwiev]\([^\n]*/g)].map(m => m[0]);
    expect(lines.length).toBeGreaterThan(5);
    // MUTATION: `subscribing topic=$topic` put back — the push secret is in logcat.
    for (const line of lines) {
      // Whether one is there may be said (`topic=${topic.isNotBlank()}`); the value never.
      const printed = /\$\{?(?:topic|url|baseUrl)\b(?!\.is(?:Not)?Blank\(\))/.test(line);
      expect([line, printed]).toEqual([line, false]);
    }
  });
});

describe("9. the records are loaded when a process starts, and swept at every wake", () => {
  it("warmed by the module, both transports and the boot receiver", () => {
    expect(block(kotlin("AnchatNtfyModule.kt"), "OnCreate {\n      val app")).toContain(
      "PhoneRecords.warm(app)",
    );
    expect(block(kotlin("NtfyForegroundService.kt"), "override fun onCreate()")).toContain(
      "PhoneRecords.warm(this)",
    );
    expect(
      block(
        read(
          "modules-play/anchat-fcm/android/src/main/java/expo/modules/anchatfcm/AnchatFcmService.kt",
        ),
        "override fun onCreate()",
      ),
    ).toContain("WakeDispatch.warmRecords(this)");
    expect(kotlin("BootReceiver.kt")).toContain("PhoneRecords.warm(context)");
  });

  it("the expired ones go at the top of every wake, behind", () => {
    const handle = block(
      kotlin("WakeDispatch.kt"),
      "fun handle(ctx: Context, transport: WakeTransport",
    );
    expect(handle.indexOf("PhoneRecords.sweep(ctx)")).toBeGreaterThan(0);
    expect(handle.indexOf("PhoneRecords.sweep(ctx)")).toBeLessThan(
      handle.indexOf("PrekeysLowWake.parse"),
    );
    expect(block(records, "fun sweep(ctx: Context)")).toContain("thread.execute(");
  });
});
