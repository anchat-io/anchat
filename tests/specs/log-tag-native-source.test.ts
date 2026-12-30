/**
 * The log tag's Kotlin and Swift, held at the source (they cannot run under Node; a native build
 * compiles them, and a debug build runs their self-test on each phone).
 *
 *   - both make the tag as the vectors do: HMAC-SHA-256, 5 bytes, the id's A-Z lowered by hand,
 *     and say a fixed word when there is none; asking for a tag never makes a key, and no branch
 *     answers with the id;
 *   - the key at rest: Android seals it with the directory store's record seal into the no-backup
 *     directory and erases the Keystore key before the file; the iPhone keeps one keychain item,
 *     this device only, after the first unlock, in the directories' shared group, not synchronised;
 *   - both modules make the key with a directory, and take it with the last directory (before
 *     it), with erase-all and with an empty launch sweep;
 *   - both self-tests embed case 0 of tests/vectors/log-tag.json.
 *
 * MUTATIONS (each fails the named case):
 *   - `of` made to create the key              → "asking for a tag never makes a key"
 *   - the erase order swapped (file first)      → "Android: the key is sealed, never backed up, erased key first"
 *   - `ensureKey` dropped from `write`          → "the modules make the key with a directory and take it with the last"
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), "utf8");
const ANDROID = [
  "modules",
  "anchat-notify",
  "android",
  "src",
  "main",
  "java",
  "expo",
  "modules",
  "anchatnotify",
];
const ANDROID_DEBUG = [
  "modules",
  "anchat-notify",
  "android",
  "src",
  "debug",
  "java",
  "expo",
  "modules",
  "anchatnotify",
];
const ANDROID_RELEASE = [
  "modules",
  "anchat-notify",
  "android",
  "src",
  "release",
  "java",
  "expo",
  "modules",
  "anchatnotify",
];
const IOS = ["modules", "anchat-notify", "ios"];

const kotlin = read(...ANDROID, "LogTag.kt");
const swift = read(...IOS, "LogTag.swift");
const kotlinModule = read(...ANDROID, "AnchatNotifyModule.kt");
const swiftModule = read(...IOS, "AnchatNotifyModule.swift");
const vectors = JSON.parse(read("tests", "vectors", "log-tag.json")) as {
  key_hex: string;
  cases: Array<{ id: string; tag: string }>;
};

/** The text of the block that opens at the first `{` after `start` in `text`, braces matched. */
function block(text: string, start: string): string {
  const at = text.indexOf(start);
  expect(at).toBeGreaterThanOrEqual(0);
  const open = text.indexOf("{", at);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return text.slice(at, i + 1);
  }
  throw new Error(`no end to ${start}`);
}

describe("the tag", () => {
  it("is HMAC-SHA-256's first 5 bytes of the id with A-Z lowered by hand", () => {
    expect(kotlin).toMatch(/HMAC = "HmacSHA256"/);
    expect(kotlin).toMatch(/TAG_BYTES = 5\b/);
    expect(kotlin).toMatch(/if \(b in 0x41\.\.0x5A\) bytes\[i\] = \(b \+ 0x20\)\.toByte\(\)/);
    expect(swift).toMatch(/HMAC<SHA256>\.authenticationCode/);
    expect(swift).toMatch(/tagBytes = 5\b/);
    expect(swift).toMatch(/\(0x41\.\.\.0x5A\)\.contains\(\$0\) \? \$0 \+ 0x20 : \$0/);
    for (const word of ['"#locked"', '"#nokey"', '"#keyfail"']) {
      expect(kotlin).toContain(word);
      expect(swift).toContain(word);
    }
  });

  it("asking for a tag never makes a key, and never answers with the id", () => {
    const kOf = block(kotlin, "fun of(ctx: Context, id: String): String");
    const kLoad = block(kotlin, "private fun load(ctx: Context): Loaded");
    for (const body of [kOf, kLoad]) {
      expect(body).not.toMatch(/sealRecord|ensureKey|SecureRandom|outputStream|writeBytes/);
      expect(body).not.toMatch(/return id\b/);
    }
    const sOf = block(swift, "public static func of(_ id: String) -> String");
    const sLoad = block(swift, "private static func load() -> Loaded");
    for (const body of [sOf, sLoad]) {
      expect(body).not.toMatch(/SecItemAdd|ensureKey|SymmetricKey\(size:/);
      expect(body).not.toMatch(/return id\b/);
    }
  });
});

describe("the key at rest", () => {
  it("Android: the key is sealed, never backed up, erased key first", () => {
    expect(kotlin).toMatch(/SEAL_NAME = "log-tag"/);
    expect(kotlin).toMatch(/FILE_NAME = "log-tag\.bin"/);
    expect(kotlin).toMatch(/File\(ctx\.noBackupFilesDir, FILE_NAME\)/);
    const ensure = kotlin.slice(
      kotlin.indexOf("fun ensureKey(ctx: Context)"),
      kotlin.indexOf("fun erase(ctx: Context)"),
    );
    expect(ensure).toContain("NotificationDirectoryStore.sealRecord(SEAL_NAME, fresh)");
    const erase = kotlin.slice(
      kotlin.indexOf("fun erase(ctx: Context)"),
      kotlin.indexOf("private fun load(ctx: Context)"),
    );
    const keyAt = erase.indexOf("NotificationDirectoryStore.eraseRecordKey(SEAL_NAME)");
    const fileAt = erase.indexOf("target.delete()");
    expect(keyAt).toBeGreaterThan(0);
    expect(fileAt).toBeGreaterThan(keyAt);
    // Memory first, under both locks (TagKeySlotTest runs them on the JVM).
    const slotErase = block(kotlin, "fun erase(destroy: () -> Unit)");
    expect(slotErase).toMatch(/key\?\.fill\(0\)/);
    expect(slotErase).toMatch(/cache\.clear\(\)/);
    expect(slotErase.indexOf("destroy()")).toBeGreaterThan(slotErase.indexOf("cache.clear()"));
  });

  it("iPhone: one keychain item, this device only, after the first unlock, the shared group", () => {
    expect(swift).toMatch(/keychainService = "io\.anchat\.log-tag\.v1"/);
    expect(swift).toMatch(/keychainAccount = "key"/);
    expect(swift).toContain("kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly");
    expect(swift).toContain("NotificationDirectoryStore.keychainGroupInfoKey");
    expect(swift).toContain("kSecAttrSynchronizable as String: false");
    expect(swift).toMatch(/errSecInteractionNotAllowed:\s*\n\s*return \.word\(locked\)/);
    expect(swift).not.toMatch(/import ExpoModulesCore/);
  });
});

describe("the modules make the key with a directory and take it with the last", () => {
  const handler = (text: string, name: string) => block(text, `AsyncFunction("${name}")`);

  it("Android", () => {
    const write = handler(kotlinModule, "write");
    expect(write.indexOf("LogTag.ensureKey(context)")).toBeGreaterThan(
      write.indexOf("NotificationDirectoryStore.write(context, accountId, json)"),
    );
    const erase = handler(kotlinModule, "erase");
    expect(erase).toMatch(/NotificationDirectoryStore\.holdsOnly\(context, accountId\)/);
    expect(erase.indexOf("LogTag.erase(context)")).toBeGreaterThan(0);
    expect(erase.indexOf("NotificationDirectoryStore.erase(context, accountId)")).toBeGreaterThan(
      erase.indexOf("LogTag.erase(context)"),
    );
    expect(handler(kotlinModule, "eraseAll")).toContain("LogTag.erase(context)");
    // The launch sweep: none left, the key goes.
    const sweep = handler(kotlinModule, "eraseExcept");
    expect(sweep).toMatch(
      /if \(!NotificationDirectoryStore\.any\(context\)\) LogTag\.erase\(context\)/,
    );
    expect(sweep.indexOf("LogTag.erase(context)")).toBeGreaterThan(
      sweep.indexOf("NotificationDirectoryStore.eraseExcept(context, keepAccountId)"),
    );
    expect(kotlinModule).not.toContain('AsyncFunction("listAccounts")');
    expect(kotlinModule).toMatch(
      /Function\("logTag"\) \{ id: String -> LogTag\.of\(context, id\) \}/,
    );
  });

  it("iPhone", () => {
    const write = handler(swiftModule, "write");
    expect(write.indexOf("try LogTag.ensureKey()")).toBeGreaterThan(
      write.indexOf("NotificationDirectoryStore.write(accountId: accountId, json: json)"),
    );
    const erase = handler(swiftModule, "erase");
    expect(erase).toMatch(/NotificationDirectoryStore\.holdsOnly\(accountId: accountId\)/);
    expect(erase.indexOf("NotificationDirectoryStore.erase(accountId: accountId)")).toBeGreaterThan(
      erase.indexOf("try LogTag.erase()"),
    );
    expect(handler(swiftModule, "eraseAll")).toContain("try LogTag.erase()");
    const sweep = handler(swiftModule, "eraseExcept");
    expect(sweep).toMatch(
      /if try !NotificationDirectoryStore\.any\(\) \{ try LogTag\.erase\(\) \}/,
    );
    expect(sweep.indexOf("LogTag.erase()")).toBeGreaterThan(
      sweep.indexOf("NotificationDirectoryStore.eraseExcept(keepAccountId: keepAccountId)"),
    );
    // Every store's erase runs, whatever an earlier one threw; the first failure is thrown after.
    // MUTATION: two `try` in a row — a directory that fails keeps the share's secrets.
    for (const name of ["erase", "eraseExcept", "eraseAll"]) {
      expect([name, handler(swiftModule, name)]).toEqual([
        name,
        expect.stringContaining("try AnchatNotifyModule.eachThenThrow(["),
      ]);
    }
    expect(swiftModule).toMatch(
      /do \{ try step\(\) \} catch \{ if failure == nil \{ failure = error \} \}/,
    );
    expect(swiftModule).not.toContain('AsyncFunction("listAccounts")');
    expect(swiftModule).toMatch(
      /Function\("logTag"\) \{ \(id: String\) -> String in\s*LogTag\.of\(id\)/,
    );
  });
});

describe("the self-tests", () => {
  it("embed case 0 of the vectors", () => {
    const c = vectors.cases[0];
    const kotlinTest = read(...ANDROID_DEBUG, "LogTagSelfTest.kt");
    expect(kotlinTest).toContain(`SELFTEST_KEY_HEX = "${vectors.key_hex}"`);
    expect(kotlinTest).toContain(`SELFTEST_ID = "${c.id}"`);
    expect(kotlinTest).toContain(`SELFTEST_TAG = "${c.tag}"`);
    // MUTATION: the vectors back in the main set — a release build carries the self-test.
    expect(kotlin).not.toMatch(/SELFTEST_|fun selfTest/);
    expect(swift).toContain(`selfTestKeyHex = "${vectors.key_hex}"`);
    expect(swift).toContain(`selfTestId = "${c.id}"`);
    expect(swift).toContain(`selfTestTag = "${c.tag}"`);
  });

  it("run at module start in a debug build only", () => {
    expect(kotlinModule).toMatch(/OnCreate \{ DebugChecks\.atModuleStart\(\) \}/);
    expect(read(...ANDROID_DEBUG, "DebugChecks.kt")).toMatch(/LogTagSelfTest\.run\(\)/);
    expect(read(...ANDROID_RELEASE, "DebugChecks.kt")).not.toMatch(/SelfTest/);
    const swiftOnCreate = block(swiftModule, "OnCreate {");
    expect(swiftOnCreate).toMatch(/#if DEBUG[\s\S]*LogTag\.selfTest\(\)[\s\S]*#endif/);
  });
});
