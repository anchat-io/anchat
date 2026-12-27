/**
 * The notification files and keys name no account.
 *
 * A phone holds at most one notification directory, the signed-in account's, so the directory,
 * its key and the peek share's records have fixed names and the account is written inside the
 * seal; a reader asks for an account and gets nothing when what is here is another account's.
 * What an earlier build named by the account is read as it is until the app next writes, then
 * removed: the code that touches those names is listed here and does not write them.
 *
 * Kotlin and Swift do not run under Jest: their text is held here, the Swift records run in
 * tests/harness/ios-nse-peek and the Android record in the JVM tests (FeedToldTest). The
 * JavaScript order of writes and erases runs here against the real module wrapper.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.join(__dirname, "..", "..");
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), "utf8");

const NOTIFY_KT = "modules/anchat-notify/android/src/main/java/expo/modules/anchatnotify";
const STORE_KT = read(`${NOTIFY_KT}/NotificationDirectoryStore.kt`);
const RETIRED_KT = read(`${NOTIFY_KT}/RetiredDirectoryLayout.kt`);
const STORE_SWIFT = read("modules/anchat-notify/ios/NotificationDirectoryStore.swift");
const PEEK_SWIFT = read("modules/anchat-notify/ios/PeekShareStore.swift");

/** The body of the function whose signature starts at `signature`, its braces matched. */
function body(source: string, signature: string): string {
  const at = source.indexOf(signature);
  if (at < 0) throw new Error(`no ${signature}`);
  const open = source.indexOf("{", at);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) return source.slice(open + 1, i);
  }
  throw new Error(`no end for ${signature}`);
}

/** Each Swift function of `source` by name, with its body. */
function functions(source: string, keyword: "func"): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of source.matchAll(new RegExp(`\\b${keyword} (\\w+)\\s*[<(]`, "g"))) {
    const name = m[1];
    const rest = source.slice(m.index);
    // A requirement with no body (a protocol's) has none to look into.
    const open = rest.indexOf("{");
    if (open < 0 || rest.indexOf("}") < open) continue;
    const text = body(rest, m[0]);
    out.set(name, (out.get(name) ?? "") + text);
  }
  return out;
}

describe("Android: one directory, a fixed name, the account inside the seal", () => {
  it("the file, the key and the additional data are constants", () => {
    expect(STORE_KT).toContain('private const val ACCOUNT_FILE = "account.bin"');
    expect(STORE_KT).toContain('private const val ACCOUNT_KEY = ".account"');
    expect(STORE_KT).toContain('private const val AAD = "anchat-notify-directory-v2"');
    expect(STORE_KT).toContain("private const val FORMAT_VERSION: Byte = 2");
    expect(STORE_KT).toMatch(
      /private fun accountFile\(ctx: Context\) = File\(directory\(ctx\), ACCOUNT_FILE\)/,
    );
  });

  it("the sealed text begins with the account, and the reader compares it", () => {
    const write = body(STORE_KT, "fun write(");
    expect(write).toContain('cipher.doFinal("$accountId\\n$json".toByteArray(Charsets.UTF_8))');
    expect(write).toContain("cipher.updateAAD(AAD.toByteArray(Charsets.UTF_8))");
    const readFn = body(STORE_KT, "fun read(");
    // MUTATION: the owner not compared — named here.
    expect(readFn).toContain("return if (owner == accountId) json else null");
  });

  it("no account id reaches a file name or a key alias outside the earlier layout's reader", () => {
    // The whole store: the earlier layout's names live in RetiredDirectoryLayout.kt alone. (A
    // record's own name, `sealRecord(name, …)`, is a constant of its caller.)
    expect(STORE_KT).not.toMatch(
      /File\((?:[^()]|\([^()]*\))*accountId|aliasFor\(accountId\)|KEY_ALIAS_PREFIX \+ accountId/,
    );
  });

  it("the earlier layout is read and removed, never written", () => {
    expect(RETIRED_KT).not.toMatch(
      /outputStream|writeBytes|writeText|renameTo|FileOutputStream|generateKey/,
    );
    expect(STORE_KT).toMatch(
      /if \(!accountFile\(ctx\)\.exists\(\)\) return RetiredDirectoryLayout\.read\(ctx, accountId\)/,
    );
  });

  it("a write removes the earlier layout only once the new file is in place", () => {
    const write = body(STORE_KT, "fun write(");
    // MUTATION: before the new file — a failed write leaves the phone with no directory.
    expect(
      write.indexOf("RetiredDirectoryLayout.removeAfterWrite(ctx, accountId)"),
    ).toBeGreaterThan(
      write.indexOf(
        'if (!temp.renameTo(target)) throw IOException("could not replace the directory")',
      ),
    );
    // The written account's told feed position stays for the sealed record to adopt.
    const after = body(RETIRED_KT, "fun removeAfterWrite(");
    expect(after).toMatch(/if \(id != writtenAccountId\) delete\(file\)/);
  });

  it("an erase goes by the owner inside the seal; a file that opens for nobody goes too", () => {
    expect(body(STORE_KT, "fun erase(")).toContain(
      "if (ownerGoes(ctx) { it == accountId }) destroyAccountFile(ctx)",
    );
    const sweep = body(STORE_KT, "fun eraseExcept(");
    expect(sweep).toContain("} else if (ownerGoes(ctx) { it != keepAccountId }) {");
    // Nothing to keep: the directory goes unopened.
    // MUTATION: opened to learn its owner first — a Keystore that fails once keeps it.
    expect(sweep).toMatch(
      /if \(keepAccountId == null\) \{[^}]*destroyAccountFile\(ctx\)\s*\} else if/,
    );
    expect(body(STORE_KT, "private fun ownerGoes(")).toContain("is Owner.Nobody -> true");
  });

  it("error texts carry no file name", () => {
    for (const source of [STORE_KT, RETIRED_KT]) {
      expect(source).not.toMatch(/\$\{(?:target|file|temp|f)\.name\}|\$target|\$file\b/);
    }
  });
});

describe("iPhone: one directory and one share, fixed names, the account inside", () => {
  const retiredSwift = new Set([
    "readRetired",
    "eraseRetired",
    "retiredAccounts",
    "readRetiredShare",
    "retired",
    "keyQuery",
    "itemQuery",
    "existingKey",
    "addKey",
    "deleteKey",
    "readItem",
    "writeItem",
    "deleteItem",
  ]);

  it("the names and the additional data are constants", () => {
    expect(STORE_SWIFT).toContain('static let accountFileName = "account.bin"');
    expect(STORE_SWIFT).toContain('static let keychainAccount = "account"');
    expect(STORE_SWIFT).toContain(
      'static let additionalData = Data("anchat-notify-directory-v2".utf8)',
    );
    expect(STORE_SWIFT).toContain("static let formatVersion: UInt8 = 2");
    expect(PEEK_SWIFT).toContain('static let keychainAccount = "account"');
    expect(PEEK_SWIFT).toContain('static let recordPrefix = "account."');
    expect(PEEK_SWIFT).toContain(
      'static func additionalData(_ kind: Kind) -> Data { Data("anchat-notify-peek-v2:\\(kind.rawValue)".utf8) }',
    );
  });

  it("the sealed texts carry the account, and every reader compares it", () => {
    expect(body(STORE_SWIFT, "public static func write(")).toContain(
      'Data("\\(accountId)\\n\\(json)".utf8), using: sealingKey, authenticating: additionalData',
    );
    expect(body(STORE_SWIFT, "public static func read(")).toContain(
      "return opened.owner == accountId ? opened.json : nil",
    );
    // MUTATION: the share's account not compared — named here.
    expect(body(PEEK_SWIFT, "public static func read(")).toContain("share.account == accountId ?");
    expect(body(PEEK_SWIFT, "static func seal<")).toContain('fields["account"] = account');
    expect(body(PEEK_SWIFT, "static func openSealed(")).toContain(
      "return owner == account ? fields : nil",
    );
  });

  it("no account id reaches a file name or a keychain account outside the earlier layout's code", () => {
    for (const [file, source] of [
      ["NotificationDirectoryStore.swift", STORE_SWIFT],
      ["PeekShareStore.swift", PEEK_SWIFT],
    ] as const) {
      for (const [name, text] of functions(source, "func")) {
        if (retiredSwift.has(name)) continue;
        const named =
          /appendingPathComponent\((?:[^()]|\([^()]*\))*(?:accountId|account\b)/.test(text) ||
          /\b(?:existingKey|addKey|deleteKey|readItem|writeItem|deleteItem|keyQuery|itemQuery)\(account: (?!keychainAccount\b)/.test(
            text,
          );
        expect([file, name, named]).toEqual([file, name, false]);
      }
    }
  });

  it("the share keeps the mailbox id inside the keychain item, never in a file", () => {
    const write = body(PEEK_SWIFT, "public static func write(");
    expect(write).toContain("try writeItem(account: keychainAccount, value: value)");
    expect(write).not.toMatch(/\.write\(to:|writeProtected/);
    expect(PEEK_SWIFT).not.toMatch(/\.write\(to:/);
  });

  it("each write removes the earlier layout only once the new one is in place", () => {
    const dir = body(STORE_SWIFT, "public static func write(");
    expect(dir.indexOf("removeRetiredLayout()")).toBeGreaterThan(
      dir.indexOf("try bytes.write(to: url"),
    );
    const share = body(PEEK_SWIFT, "public static func write(");
    expect(share.indexOf("eraseRetired(keepingCountersOf: accountId)")).toBeGreaterThan(
      share.indexOf("try writeItem(account: keychainAccount"),
    );
    const update = body(PEEK_SWIFT, "static func update<");
    // MUTATION: removed before the sealed record is written — a failed write loses the count.
    expect(update.indexOf("FileManager.default.removeItem(at: retired)")).toBeGreaterThan(
      update.indexOf("pwrite(fd"),
    );
  });

  it("with nothing to keep, the sweep destroys what is here unopened", () => {
    // MUTATION: opened to learn its owner first — a keychain that fails once keeps it.
    expect(body(STORE_SWIFT, "public static func eraseExcept(")).toMatch(
      /guard let keepAccountId else \{[^}]*try eraseAll\(\)\s*return\s*\}/,
    );
    expect(body(PEEK_SWIFT, "public static func eraseExcept(")).toMatch(
      /\} else \{[^}]*try destroyCurrent\(\)\s*\}/,
    );
    expect(body(PEEK_SWIFT, "private static func destroyCurrent(")).not.toMatch(
      /readItem|recordOwner|directoryKey/,
    );
  });

  it("the share's sweep of the earlier layout never takes the current one", () => {
    // The names it chooses run in tests/harness/ios-nse-peek (section I).
    const sweep = body(PEEK_SWIFT, "private static func eraseRetired(");
    expect(sweep).toContain("retiredSweep(");
    const choose = body(PEEK_SWIFT, "static func retiredSweep(");
    expect(choose).toContain("for name in names where !name.hasPrefix(recordPrefix) {");
    expect(choose).toContain("keychainAccounts.filter { $0 != keychainAccount }");
  });

  it("error texts carry no path and no system text", () => {
    for (const source of [STORE_SWIFT, PEEK_SWIFT]) {
      expect(source).not.toContain("localizedDescription");
    }
  });
});

describe("JavaScript: the directory's writes and erases reach native in the order asked", () => {
  const order: string[] = [];
  let holdFirst: (() => void) | null = null;

  function load(): typeof import("../../modules/anchat-notify/src/index") {
    jest.resetModules();
    const step = (label: string) => async () => {
      if (holdFirst === null && order.length === 0) {
        await new Promise<void>(r => (holdFirst = r));
      }
      order.push(label);
    };
    jest.doMock("expo", () => ({
      requireNativeModule: () => ({
        write: (id: string) => step(`write ${id}`)(),
        erase: (id: string) => step(`erase ${id}`)(),
        eraseExcept: (keep: string | null) => step(`all but ${keep}`)(),
        eraseAll: () => step("all")(),
      }),
    }));
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require("../../modules/anchat-notify/src/index");
  }

  beforeEach(() => {
    order.length = 0;
    holdFirst = null;
  });

  it("a write asked after the sweep's erase lands after it, even when the erase is slow", async () => {
    const notify = load();
    const sweep = notify.eraseNotificationDirectoriesExcept(null);
    const write = notify.writeNotificationDirectory("acct-a", "{}");
    await new Promise(r => setImmediate(r));
    // MUTATION: no chain — the write reaches native while the erase waits, and the erase takes it.
    expect(order).toEqual([]);
    holdFirst!();
    await Promise.all([sweep, write]);
    expect(order).toEqual(["all but null", "write acct-a"]);
  });

  it("a call that fails does not hold the next one", async () => {
    jest.resetModules();
    const seen: string[] = [];
    jest.doMock("expo", () => ({
      requireNativeModule: () => ({
        erase: async () => {
          throw new Error("keystore refused");
        },
        write: async (id: string) => {
          seen.push(id);
        },
      }),
    }));
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const notify =
      require("../../modules/anchat-notify/src/index") as typeof import("../../modules/anchat-notify/src/index");
    await expect(notify.eraseNotificationDirectory("acct-a")).rejects.toThrow("keystore refused");
    await notify.writeNotificationDirectory("acct-b", "{}");
    expect(seen).toEqual(["acct-b"]);
  });

  it("the module no longer lists accounts, and the launch sweep asks for one erase", () => {
    const index = read("modules/anchat-notify/src/index.ts");
    expect(index).not.toMatch(/listAccounts|listNotificationDirectoryAccounts/);
    const sweep = read("src/features/settings/services/eraseAccountFiles.ts");
    expect(body(sweep, "export async function sweepNotificationDirectories(")).toMatch(
      /await restored\(\);\s*await quietly\(\(\) => eraseNotificationDirectoriesExcept\(signedInUserId\(\)\)\);/,
    );
    // Started apart from the registry's chain, once the restore has answered.
    expect(read("src/providers/AuthProvider.tsx")).toMatch(
      /void sweepNotificationDirectories\(\s*\(\) => sessionRestored\(authStore\),\s*\(\) => authStore\.getState\(\)\.userId,\s*\);/,
    );
  });
});

describe("the launch sweep waits for the session's restore", () => {
  it("answers at once when the restore already answered, else on the first status that is not loading", async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { sessionRestored } = require("@/features/settings/services/eraseAccountFiles") as {
      sessionRestored: (s: {
        getState(): { status: string };
        subscribe(l: (s: { status: string }) => void): () => unknown;
      }) => Promise<void>;
    };
    let state = { status: "loading" };
    const listeners = new Set<(s: { status: string }) => void>();
    const store = {
      getState: () => state,
      subscribe: (l: (s: { status: string }) => void) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
    };
    let answered = false;
    const waiting = sessionRestored(store).then(() => (answered = true));
    await new Promise(r => setImmediate(r));
    expect(answered).toBe(false);
    state = { status: "loading" };
    listeners.forEach(l => l(state));
    await new Promise(r => setImmediate(r));
    expect(answered).toBe(false);
    state = { status: "unauthenticated" };
    listeners.forEach(l => l(state));
    await waiting;
    expect(answered).toBe(true);
    expect(listeners.size).toBe(0);
    await expect(sessionRestored(store)).resolves.toBeUndefined();
  });
});
