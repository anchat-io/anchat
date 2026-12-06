/**
 * The phone's push tag table, held at the source (Swift and Kotlin cannot run under
 * Node; a native build compiles them). Both stores exist, seal the table at rest the way the
 * notification directory is sealed, are reachable by what reads them (the iPhone's extension, the
 * Android wake dispatch), never sit where the directory's account sweep would read them as an
 * account, and are erased with `eraseAll`. The JS writer replaces the table whole.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { pushTagWriter } from "@/infrastructure/notify/PushTagWriter";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const notifyStub = require("anchat-notify") as {
  __pushTags: { json: string | null };
  __reset(): void;
};

const ROOT = join(__dirname, "..", "..");
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), "utf8");
const IOS = ["modules", "anchat-notify", "ios"];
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

describe("the iPhone's PushTagStore", () => {
  const store = read(...IOS, "PushTagStore.swift");

  it("seals with AES-GCM under a key in the SHARED keychain group, readable after first unlock", () => {
    expect(store).toContain("AES.GCM.seal(");
    expect(store).toContain("kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly");
    expect(store).toContain(
      "kSecAttrAccessGroup as String: try infoValue(NotificationDirectoryStore.keychainGroupInfoKey)",
    );
    expect(store).toContain(".completeFileProtectionUntilFirstUserAuthentication");
    // MUTATION: plaintext JSON written to the file.
    expect(store).not.toMatch(/Data\(json\.utf8\)\.write\(/);
  });

  it("is not a `.bin` in the directory's folder: the account sweep would erase it as an account", () => {
    expect(store).toContain('fileName = "push-tags.table"');
  });

  it("imports no ExpoModulesCore, and the extension compiles it", () => {
    expect(store).not.toContain("import ExpoModulesCore");
    expect(read("plugins", "withNotificationServiceExtension.js")).toContain(
      '"PushTagStore.swift"',
    );
  });

  it("the module writes it and erases it with everything else", () => {
    const mod = read(...IOS, "AnchatNotifyModule.swift");
    expect(mod).toMatch(
      /AsyncFunction\("writePushTags"\) \{ \(json: String\) in\s*try PushTagStore\.write\(json: json\)/,
    );
    expect(mod.slice(mod.indexOf('AsyncFunction("eraseAll")'))).toMatch(
      /try PushTagStore\.erase\(\)/,
    );
  });
});

describe("Android's PushTagStore", () => {
  const store = read(...ANDROID, "PushTagStore.kt");

  it("seals with AES-GCM under a non-exportable Keystore key, in the no-backup directory", () => {
    expect(store).toContain('"AES/GCM/NoPadding"');
    expect(store).toContain('"AndroidKeyStore"');
    expect(store).toContain("noBackupFilesDir");
    expect(store).toContain("cipher.updateAAD(AAD)");
    expect(store).not.toMatch(/setUserAuthenticationRequired\(true\)/);
  });

  it("lives in its own directory: the notification directory lists every `.bin` it holds", () => {
    expect(store).toContain('DIR_NAME = "push-tags"');
  });

  it("the module writes it and erases it with everything else", () => {
    const mod = read(...ANDROID, "AnchatNotifyModule.kt");
    expect(mod).toMatch(
      /AsyncFunction\("writePushTags"\) \{ json: String ->\s*PushTagStore\.write\(context, json\)/,
    );
    expect(mod.slice(mod.indexOf('AsyncFunction("eraseAll")'))).toMatch(
      /PushTagStore\.erase\(context\)/,
    );
  });
});

describe("pushTagWriter", () => {
  beforeEach(() => notifyStub.__reset());

  it("writes the whole table, versioned", async () => {
    await pushTagWriter.set({ "0123456789abcdef": "acct-a" });
    expect(JSON.parse(notifyStub.__pushTags.json ?? "null")).toEqual({
      v: 1,
      tags: { "0123456789abcdef": "acct-a" },
    });
  });

  it("refuses an entry that is not a tag and an account, and writes nothing", async () => {
    await expect(pushTagWriter.set({ "not-a-tag": "acct-a" })).rejects.toThrow(/not a tag/);
    await expect(pushTagWriter.set({ "0123456789abcdef": "" })).rejects.toThrow(/not a tag/);
    expect(notifyStub.__pushTags.json).toBeNull();
  });
});
