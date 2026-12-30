/**
 * The guard: no new store at rest in the native code, unless a person has decided it holds no id.
 *
 * Every Kotlin and Java file of the app's modules (and the Play build's) and every Swift file of
 * the modules and the notification service extension is scanned for the ways native code keeps
 * something on the phone: preferences, a file written, device-protected storage, defaults. A file
 * that does it must be on the list below, with what it stores and why that is not an id in the
 * clear. A static check cannot tell an id from a setting: this makes a person decide each time.
 * Where a listed file keeps preferences, its keys are pinned too, so a new key is decided again.
 *
 * The scanner runs on planted sources first, so a scan that finds nothing has been shown able to
 * find something.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.join(__dirname, "..", "..");

const ANDROID_WAYS = [
  /getSharedPreferences\(/,
  /PreferenceManager/,
  /DataStore/,
  /openFileOutput\(/,
  /createDeviceProtectedStorageContext\(/,
  /\.writeText\(/,
  /\.writeBytes\(/,
  /\.outputStream\(\)/,
  /FileOutputStream\(/,
];
const IOS_WAYS = [
  /UserDefaults/,
  /\.write\(to:/,
  /\bpwrite\(/,
  /FileHandle\(forWritingTo|FileHandle\(forUpdating/,
];

/** The ways `source` keeps something at rest. */
function waysOfKeeping(source: string, swift: boolean): string[] {
  return (swift ? IOS_WAYS : ANDROID_WAYS).filter(re => re.test(source)).map(re => re.source);
}

/** Each file allowed to keep something at rest: what it keeps, and why that is no id in the clear. */
const ALLOWED: Record<string, string> = {
  "modules/anchat-notify/android/src/main/java/expo/modules/anchatnotify/NotificationShown.kt":
    "one setting, `name` or `nothing` (its only key is pinned below)",
  "modules/anchat-private-keyboard/android/src/main/java/expo/modules/anchatprivatekeyboard/KeyboardPrivacy.kt":
    "two keyboard settings, booleans (keys pinned below)",
  "modules/anchat-ntfy/android/src/main/java/expo/modules/anchatntfy/LegacyPlainPrefs.kt":
    "reads and removes what earlier builds left; never writes (native-stores-sealed.test.ts)",
  "modules/anchat-ntfy/android/src/main/java/expo/modules/anchatntfy/SealedFile.kt":
    "sealed bytes only (native-stores-sealed.test.ts)",
  "modules/anchat-ntfy/android/src/main/java/expo/modules/anchatntfy/CallDeclineLedger.kt":
    "sealed bytes only (call-decline-task-android.test.ts)",
  "modules/anchat-notify/android/src/main/java/expo/modules/anchatnotify/NotificationDirectoryStore.kt":
    "the one sealed directory at a fixed name, its account inside the seal (notification-files-name-no-account.test.ts)",
  "modules/anchat-notify/android/src/main/java/expo/modules/anchatnotify/PushTagStore.kt":
    "the sealed push tag table",
  "modules/anchat-notify/android/src/main/java/expo/modules/anchatnotify/LogTag.kt":
    "the sealed log tag key: random bytes",
  "modules/anchat-notify/android/src/main/java/expo/modules/anchatnotify/RingTrace.kt":
    "the last ring pushes' outcomes and seconds, development builds only (native-traces-debug-only.test.ts)",
  "modules/anchat-notify/android/src/debug/java/expo/modules/anchatnotify/RingTraceWriter.kt":
    "the ring trace's writer, compiled into debug builds only (native-traces-debug-only.test.ts)",
  "modules/anchat-device-key/android/src/main/java/expo/modules/anchatdevicekey/AnchatDeviceKeyModule.kt":
    "the device key's sealed history",
  "modules/anchat-notify/ios/NotificationDirectoryStore.swift":
    "the one sealed directory at a fixed name (notification-files-name-no-account.test.ts); the App Group defaults hold the one `shown` setting",
  "modules/anchat-notify/ios/PeekShareStore.swift":
    "the peek share's small records, sealed at fixed names, their account inside (notification-files-name-no-account.test.ts)",
  "modules/anchat-notify/ios/PushTagStore.swift": "the sealed push tag table",
  "modules/anchat-notify/ios/RingTrace.swift":
    "the last ring pushes' outcomes and seconds, development builds only (native-traces-debug-only.test.ts)",
  "modules/anchat-call-audio/ios/CallAudioSession.swift":
    "the call audio trace in Caches, development builds only (native-traces-debug-only.test.ts)",
  "modules/anchat-private-keyboard/ios/AnchatPrivateKeyboardModule.swift":
    "one keyboard setting, a boolean",
};

/** The keys a listed file keeps in preferences: a new one is a new decision. */
const PREFS_KEYS: Record<string, RegExp[]> = {
  "modules/anchat-notify/android/src/main/java/expo/modules/anchatnotify/NotificationShown.kt": [
    /private const val KEY = "shown"/,
  ],
  "modules/anchat-private-keyboard/android/src/main/java/expo/modules/anchatprivatekeyboard/KeyboardPrivacy.kt":
    [
      /private const val DICTATION_ALLOWED = "dictation_allowed"/,
      /private const val SUGGESTIONS_ALLOWED = "suggestions_allowed"/,
    ],
};
const PREFS_PUTS: Record<string, number> = {
  "modules/anchat-notify/android/src/main/java/expo/modules/anchatnotify/NotificationShown.kt": 1,
  "modules/anchat-private-keyboard/android/src/main/java/expo/modules/anchatprivatekeyboard/KeyboardPrivacy.kt": 2,
};

function walk(dir: string, keep: (name: string) => boolean): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full, keep);
    return keep(entry.name) ? [full] : [];
  });
}

const rel = (full: string) => path.relative(ROOT, full).split(path.sep).join("/");

function nativeFiles(): string[] {
  const under = (top: string, sub: string[], keep: (n: string) => boolean) =>
    fs.existsSync(path.join(ROOT, top))
      ? fs
          .readdirSync(path.join(ROOT, top))
          .flatMap(m => walk(path.join(ROOT, top, m, ...sub), keep))
      : [];
  const jvm = (n: string) => /\.(kt|java)$/.test(n);
  return [
    // Every source set a build compiles: main, and the debug and release sets beside it.
    // MUTATION: the debug set left out — a writer moved there is never judged.
    ...under("modules", ["android", "src", "main"], jvm),
    ...under("modules", ["android", "src", "debug"], jvm),
    ...under("modules", ["android", "src", "release"], jvm),
    ...under("modules-play", ["android", "src", "main"], jvm),
    ...under("modules", ["ios"], n => n.endsWith(".swift")),
    ...walk(path.join(ROOT, "native", "ios-nse"), n => n.endsWith(".swift")),
    // The Swift the config plugin writes into the app delegate.
    path.join(ROOT, "plugins", "withPushKitAppDelegate.js"),
  ].map(rel);
}

describe("the scanner finds every way of keeping something", () => {
  it("on planted sources", () => {
    const planted: Array<[string, boolean, number]> = [
      ['ctx.getSharedPreferences("x", Context.MODE_PRIVATE)', false, 1],
      ["PreferenceManager.getDefaultSharedPreferences(ctx)", false, 1],
      ["val store = ctx.dataStore // DataStore<Preferences>", false, 1],
      ['ctx.openFileOutput("x", 0)', false, 1],
      ["ctx.createDeviceProtectedStorageContext()", false, 1],
      ['File(dir, "x").writeText(id)', false, 1],
      ['File(dir, "x").writeBytes(b)', false, 1],
      ['File(dir, "x").outputStream().use { }', false, 1],
      ["FileOutputStream(f)", false, 1],
      ['UserDefaults.standard.set(id, forKey: "x")', true, 1],
      ["try data.write(to: url)", true, 1],
      ["let n = pwrite(fd, bytes, count, 0)", true, 1],
      ["let handle = try FileHandle(forUpdating: url)", true, 1],
      ['val x = JSONObject().put("a", 1)', false, 0],
      ["let x = Data()", true, 0],
    ];
    for (const [source, swift, expected] of planted) {
      expect([source, waysOfKeeping(source, swift).length]).toEqual([source, expected]);
    }
  });
});

describe("no new store at rest in the native code", () => {
  it("every file that keeps something is on the list, with what it keeps", () => {
    const files = nativeFiles();
    expect(files.length).toBeGreaterThan(50);
    const keeping = files.filter(
      f =>
        waysOfKeeping(
          fs.readFileSync(path.join(ROOT, f), "utf8"),
          f.endsWith(".swift") || f.endsWith(".js"),
        ).length > 0,
    );
    const unlisted = keeping.filter(f => !(f in ALLOWED));
    // MUTATION: a store put back in RingMemory.kt — named here.
    if (unlisted.length > 0) {
      throw new Error(
        `a new store at rest: seal it, or add it here with what it holds and why that is not an id:\n  ${unlisted.join("\n  ")}`,
      );
    }
    // A listed file that keeps nothing any more leaves the list.
    expect(Object.keys(ALLOWED).filter(f => !keeping.includes(f))).toEqual([]);
  });

  it("the preferences a listed file keeps hold only the keys decided", () => {
    for (const [file, keys] of Object.entries(PREFS_KEYS)) {
      const source = fs.readFileSync(path.join(ROOT, file), "utf8");
      for (const key of keys) expect([file, key.test(source)]).toEqual([file, true]);
      const puts = [...source.matchAll(/\.put(?:String|Boolean|Int|Long|Float|StringSet)\(/g)]
        .length;
      // MUTATION: a new key put — counted here.
      expect([file, puts]).toEqual([file, PREFS_PUTS[file]]);
    }
  });
});

/** A name built from an id: a file, a path component, a keychain account, a Keystore alias. */
const ID_IN_NAME = [
  /\bFile\((?:[^()\n]|\([^()\n]*\))*\b(?:accountId|userId|rootId|id)\b/,
  /appendingPathComponent\((?:[^()\n]|\([^()\n]*\))*\b(?:accountId|userId|rootId|account|id)\b/,
  /kSecAttrAccount as String: (?!keychainAccount\b)\w+/,
  /ALIAS_PREFIX \+ (?:accountId|userId|rootId|id)\b/,
  // An id interpolated into a file's name.
  /"\$\{?(?:accountId|userId|rootId|id)\}?\.\w+"/,
];

/** The files allowed a name built from an id, and why. */
const ID_NAMES_ALLOWED: Record<string, string> = {
  "modules/anchat-device-key/android/src/main/java/expo/modules/anchatdevicekey/AnchatDeviceKeyModule.kt":
    "a root id in a name: known, not changed yet",
  "modules/anchat-device-key/ios/AnchatDeviceKeyModule.swift":
    "a root id in a name: known, not changed yet",
  "modules/anchat-notify/android/src/main/java/expo/modules/anchatnotify/RetiredDirectoryLayout.kt":
    "reads and removes what an earlier build named by the account; never writes",
  "modules/anchat-notify/ios/NotificationDirectoryStore.swift":
    "the keychain query of its own items (fixed name, or an earlier build's, read and removed); notification-files-name-no-account.test.ts holds which",
  "modules/anchat-notify/ios/PeekShareStore.swift":
    "the keychain query of its own items, and an earlier build's names, read and removed; notification-files-name-no-account.test.ts holds which",
};

describe("no id names a native file or key", () => {
  it("the scan finds an id in a name where one is planted", () => {
    for (const [source, expected] of [
      ['File(directory(ctx), accountId + ".bin")', 1],
      ['dir.appendingPathComponent(accountId + ".json")', 1],
      ["kSecAttrAccount as String: accountId,", 1],
      ["KEY_ALIAS_PREFIX + accountId", 1],
      ['File(File(context().noBackupFilesDir, "history"), "$id.bin")', 1],
      ["File(directory(ctx), ACCOUNT_FILE)", 0],
      ["kSecAttrAccount as String: keychainAccount,", 0],
    ] as const) {
      expect([source, ID_IN_NAME.filter(re => re.test(source)).length]).toEqual([source, expected]);
    }
  });

  it("only the listed files build a name from an id", () => {
    const naming = nativeFiles().filter(f =>
      ID_IN_NAME.some(re => re.test(fs.readFileSync(path.join(ROOT, f), "utf8"))),
    );
    // MUTATION: the directory's file named by the account again — named here.
    expect(naming.filter(f => !(f in ID_NAMES_ALLOWED))).toEqual([]);
    expect(Object.keys(ID_NAMES_ALLOWED).filter(f => !naming.includes(f))).toEqual([]);
  });
});
