/**
 * The guard, JavaScript's half: nothing is kept at rest in a new place, or under a new name, unless
 * a person has decided what it holds. (The native half is native-plaintext-stores.test.ts.)
 *
 *   1. The key-value storage the phone store replaced is imported by the carry-over alone, which
 *      only lists, reads and clears it; and the phone store loads the carry-over only when asked.
 *   2. Every secure-store item is named by an expression on the list below, per file, with what the
 *      name holds. A new name is a new decision.
 *   3. Every file that writes a file directly is on the list below, with what it writes.
 *   4. A local notification's identifier is never a string built here (an id would be in it).
 *
 * A static check cannot tell an id from a setting: it makes a person decide each time. Each scanner
 * runs on planted sources first, so a scan that finds nothing has been shown able to find something.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.join(__dirname, "..", "..");
const RETIRED = "src/infrastructure/phoneStore/retiredAsyncStorage.ts";
const ENGINE = "src/infrastructure/phoneStore/phoneStoreEngine.ts";

/** Every source of the app: `src/`, the modules' JavaScript, and the entry point. */
function appSources(): string[] {
  const out: string[] = ["index.js"];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== "android" && entry.name !== "ios")
          walk(rel);
      } else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) out.push(rel);
    }
  };
  walk("src");
  for (const mod of fs.readdirSync(path.join(ROOT, "modules"))) {
    if (fs.existsSync(path.join(ROOT, "modules", mod, "src")))
      walk(path.join("modules", mod, "src"));
  }
  return out;
}

const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

// ---------------------------------------------------------------------------
// 1. The retired storage
// ---------------------------------------------------------------------------

const RETIRED_IMPORT =
  /(?:from\s*|require\(\s*|import\(\s*)["']@react-native-async-storage\/async-storage["']/;

/** The calls a source makes on the retired storage's default export, named `AsyncStorage`. */
function retiredCalls(source: string): string[] {
  return [...source.matchAll(/\bAsyncStorage\.(\w+)\(/g)].map(m => m[1]).sort();
}

describe("the retired key-value storage", () => {
  it("is found by the scanner in every form an import takes", () => {
    for (const planted of [
      'import AsyncStorage from "@react-native-async-storage/async-storage";',
      'const A = require("@react-native-async-storage/async-storage");',
      "const A = (await import('@react-native-async-storage/async-storage')).default;",
    ]) {
      expect(RETIRED_IMPORT.test(planted)).toBe(true);
    }
    expect(
      RETIRED_IMPORT.test('import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";'),
    ).toBe(false);
  });

  it("is imported by the carry-over alone", () => {
    const importers = appSources().filter(rel => RETIRED_IMPORT.test(read(rel)));
    expect(importers).toEqual([RETIRED]);
  });

  it("is only listed, read and cleared by it", () => {
    expect(retiredCalls("AsyncStorage.setItem(k, v); AsyncStorage.clear();")).toEqual([
      "clear",
      "setItem",
    ]);
    expect([...new Set(retiredCalls(read(RETIRED)))]).toEqual(["clear", "getAllKeys", "multiGet"]);
  });

  it("is loaded by the phone store only when the carry-over is asked for, never at its own load", () => {
    const engine = read(ENGINE);
    // A static import would load the old storage's native side on every launch, after the
    // carry-over too.
    expect(engine).not.toMatch(/^import[^;]*["']\.\/retiredAsyncStorage["']/m);
    expect(engine).toMatch(/retired: async \(\) => \(await import\("\.\/retiredAsyncStorage"\)\)/);
  });
});

// ---------------------------------------------------------------------------
// 2. Secure-store item names
// ---------------------------------------------------------------------------

const SECURE_CALL = /(SecureStore\.(?:get|set|delete)ItemAsync|secureStoreSetItem)\(/g;

/** The first argument of the call whose `(` ends at `at`, whitespace folded. */
function firstArgument(source: string, at: number): string {
  let depth = 0;
  let quote: string | null = null;
  let out = "";
  for (let i = at; i < source.length; i++) {
    const c = source[i];
    if (quote) {
      out += c;
      if (c === quote && source[i - 1] !== "\\") quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      out += c;
      continue;
    }
    if ("([{".includes(c)) depth++;
    if (")]}".includes(c)) {
      if (depth === 0) break;
      depth--;
    }
    if (c === "," && depth === 0) break;
    out += c;
  }
  return out.replace(/\s+/g, " ").trim();
}

/** The name expressions a source hands the secure store. */
function secureNames(source: string): string[] {
  return [
    ...new Set(
      [...source.matchAll(SECURE_CALL)].map(m => firstArgument(source, m.index! + m[0].length)),
    ),
  ].sort();
}

/**
 * Each file that names secure-store items, the name expressions it uses, and what they hold. The
 * secure store keeps item NAMES in the clear on Android (its preferences file), so a name with an
 * id in it is an id at rest.
 */
const SECURE_NAMES: Record<string, { names: string[]; holds: string }> = {
  "src/channels/direct/ntfyTopics.ts": { names: ["TOPICS_ITEM"], holds: "a fixed name" },
  "src/infrastructure/phoneStore/phoneStoreKey.ts": {
    names: ["KEPT_KEY_NOTE_ITEM", "PHONE_STORE_KEY_ITEM"],
    holds: "fixed names",
  },
  // The development build's break of the phone store's key, for the refused screen's tests.
  "src/variants/development/breakKeyForTesting.ts": {
    names: ["PHONE_STORE_KEY_ITEM"],
    holds: "a fixed name",
  },
  // The roots with material on this phone: one item, its name fixed; the root ids are its value.
  "src/data/crypto/mnemonic/deviceRoots.ts": {
    names: ["DEVICE_ROOTS_ITEM"],
    holds: "a fixed name",
  },
  "src/infrastructure/notify/pushTopicRuntime.ts": { names: ["STATE_KEY"], holds: "a fixed name" },
  "src/infrastructure/auth/trialDeviceMark.ts": {
    names: ["TRIAL_DEVICE_KEYCHAIN_NAME"],
    holds: "a fixed name",
  },
  "src/features/auth/appLock/lockPendingList.ts": { names: ["PENDING_KEY"], holds: "a fixed name" },
  "src/features/auth/services/WalletAuthService.ts": {
    names: ['"anchat-wallet-key"', "INTERNAL_PASSWORD_KEY", "INTERNAL_PASSWORD_TEMP_KEY"],
    holds: "fixed names",
  },
  "src/infrastructure/keychain/secureStoreWrite.ts": {
    names: ["key", "key: string"],
    holds: "the one writer: the name its caller gives (each caller is on this list)",
  },
  "src/data/crypto/keys/KeyStore.ts": {
    names: ["storageKey"],
    holds: "a group key's name, which holds the conversation's id: known, not changed yet",
  },
  "src/data/crypto/mnemonic/SeedStorage.ts": {
    names: [
      "`${key}-migrating`",
      "`${seedKey}-migrating`",
      "key",
      "seedKey",
      "this.getStorageKey(rootId, LEFTOVER_MNEMONIC_SUFFIX)",
      "this.profileKey(rootId)",
    ],
    holds: "holds a root id: known, not changed yet",
  },
  "src/data/crypto/v2/accountIdentityStore.ts": {
    names: [
      "leftoverPlainIdentityItem(rootId)",
      "name",
      "publicItem(rootId)",
      "recordsItem(rootId)",
      "sealedIdentityItem(rootId)",
    ],
    holds: "holds a root id: known, not changed yet",
  },
  "src/data/crypto/v2/secretStore.ts": {
    names: [
      "WRAP_KEY_PREFIX + rootId",
      "deliveryKeyItem(rootId, slot)",
      "glogWayBackItem(rootId)",
      "peekKeyItem(rootId)",
      "profileEscrowOpenItem(rootId)",
      "storageKey",
    ],
    holds: "holds a root id: known, not changed yet",
  },
  "src/data/crypto/v2/sendHighwater.ts": {
    names: [
      "key",
      "sendHighwaterItems.header(rootId)",
      "sendHighwaterItems.legacy(rootId)",
      "sendHighwaterItems.shard(rootId, n)",
    ],
    holds: "holds a root id: known, not changed yet",
  },
  "src/features/auth/appLock/appLockSettings.ts": {
    names: ["settingsKey(rootId)"],
    holds: "holds a root id: known, not changed yet",
  },
  "src/features/auth/appLock/authOrigin.ts": {
    names: ["originKey(rootId)"],
    holds: "holds a root id: known, not changed yet",
  },
  "src/features/auth/appLock/pinLock.ts": {
    names: ["duressKey(rootId)", "failKey(rootId)", "pinKey(rootId)", "recordKey(kind, rootId)"],
    holds: "holds a root id: known, not changed yet",
  },
  "src/infrastructure/sdk/AsyncStorageAdapter.ts": {
    names: ["name", "this.secureKeyFor(k, root)", "this.secureKeyFor(k, rootId)"],
    holds: "holds a root id: known, not changed yet",
  },
  "src/infrastructure/auth/deviceAttestation.ts": {
    names: ["appAttestKeyIdName(address)"],
    holds: "an unkeyed hash of the namespace and the wallet address: known, not changed yet",
  },
  "src/infrastructure/auth/deviceSessionKey.ts": {
    names: ["appAttestKeyIdName(address)"],
    holds: "an unkeyed hash of the namespace and the wallet address: known, not changed yet",
  },
};

describe("secure-store item names", () => {
  it("are found by the scanner, across lines and inside nested calls", () => {
    const planted = [
      'await SecureStore.getItemAsync(itemFor(rootId, "x"), OPTS);',
      "await secureStoreSetItem(\n  `anchat-${userId}`,\n  value,\n);",
      "SecureStore.deleteItemAsync(FIXED)",
    ].join("\n");
    expect(secureNames(planted)).toEqual(["FIXED", "`anchat-${userId}`", 'itemFor(rootId, "x")']);
  });

  it("are each on the list, with what they hold", () => {
    const found: Record<string, string[]> = {};
    for (const rel of appSources()) {
      const names = secureNames(read(rel));
      if (names.length > 0) found[rel] = names;
    }
    const listed = Object.fromEntries(
      Object.entries(SECURE_NAMES).map(([rel, { names }]) => [rel, [...names].sort()]),
    );
    // A new name (or a new file naming items): decide what it holds, then add it above. Prefer a
    // fixed name with the account inside the value.
    expect(found).toEqual(listed);
  });
});

// ---------------------------------------------------------------------------
// 3. Direct file writers
// ---------------------------------------------------------------------------

const FILE_WRITE = /\bwriteAsStringAsync\(|\bnew File\(/;

/** Each file allowed to write a file directly: what it writes. */
const FILE_WRITERS: Record<string, string> = {
  "src/shared/plainMedia.ts": "media sealed under the account's media key",
  "src/data/attachments/relayedDownload.ts":
    "a download's parts as fetched (ciphertext) and its total size, until it completes",
  "src/data/attachments/AttachmentManager.ts":
    "a public image's bytes in the cache for its upload, deleted after; and deletes a temporary file",
  "src/data/attachments/storageTransfer.ts": "an upload's part, cut from a file already sealed",
  "src/data/attachments/outgoingFiles.ts": "a queued upload's sealed bytes",
  "src/data/attachments/owedOwnCopies.ts":
    "a record per own copy owed (attachment id, path, kind, time; its keys sealed), at most 7 days: names in files are later work",
  "src/features/reports/prepareScreenshot.ts": "reads and deletes a picked screenshot; writes none",
};

describe("direct file writers", () => {
  it("are found by the scanner", () => {
    expect(FILE_WRITE.test("await FileSystem.writeAsStringAsync(uri, text);")).toBe(true);
    expect(FILE_WRITE.test("const f = new File(dir, name); f.write(bytes);")).toBe(true);
    expect(FILE_WRITE.test("await FileSystem.readAsStringAsync(uri);")).toBe(false);
  });

  it("are each on the list, with what they write", () => {
    const writers = appSources()
      .filter(rel => FILE_WRITE.test(read(rel)))
      .sort();
    // A new writer: say what it writes and why that is no id or content in the clear.
    expect(writers).toEqual(Object.keys(FILE_WRITERS).sort());
  });
});

// ---------------------------------------------------------------------------
// 4. Local notification identifiers
// ---------------------------------------------------------------------------

/** The identifier expressions of every `postLocalNotification({ ... })` in a source. */
function noticeIdentifiers(source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(/postLocalNotification\(\{/g)) {
    const body = source.slice(m.index! + m[0].length);
    const own = body.slice(0, body.search(/\n\s*\}\)/));
    const prop = own.match(/\bidentifier\s*(?::\s*([^,\n]+)|,)/);
    out.push(prop ? (prop[1] ?? "identifier").trim() : "(none)");
  }
  return out;
}

const BUILT = /[`+]/;

describe("local notification identifiers", () => {
  it("are found by the scanner, and a built one is told apart", () => {
    const planted = [
      "await postLocalNotification({\n  identifier: `missed-call:${callId}`,\n  title,\n});",
      "await postLocalNotification({\n  identifier: IDS[i],\n  title,\n});",
      "await postLocalNotification({\n  identifier,\n  title,\n});",
    ].join("\n");
    const ids = noticeIdentifiers(planted);
    expect(ids).toEqual(["`missed-call:${callId}`", "IDS[i]", "identifier"]);
    expect(ids.map(id => BUILT.test(id))).toEqual([true, false, false]);
  });

  it("are never a string built where the notice is posted", () => {
    const found: string[] = [];
    for (const rel of appSources()) {
      for (const id of noticeIdentifiers(read(rel))) {
        if (BUILT.test(id) || id === "(none)") found.push(`${rel}: ${id}`);
      }
    }
    // An identifier with an id in it is kept by the system's notification store: name it with a
    // fixed word or the log tag (missedCallNotice.ts).
    expect(found).toEqual([]);
    expect(
      appSources()
        .filter(rel => noticeIdentifiers(read(rel)).length > 0)
        .sort(),
    ).toEqual([
      "src/calling/missedCallNotice.ts",
      "src/features/settings/services/lapseWarnings.ts",
    ]);
  });
});
