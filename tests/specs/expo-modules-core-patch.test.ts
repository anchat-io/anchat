/**
 * The shared-object lookup of an async call on Android (seen on a Pixel:
 * `db.native_object_released` on a `get_all`, "Cannot use shared object that
 * was already released" from `NativeStatement.finalizeAsync`).
 *
 * Nothing was released. expo-modules-core converts an async function's
 * arguments off the JS thread (expo-sqlite runs them on `Dispatchers.IO`), and
 * two defects there reported a live statement as released:
 *
 *   1. `SharedObjectRegistry.toNativeObject` (and `toNativeObjectOrNull(js)`)
 *      read `pairs`, a LinkedHashMap, without the lock its writers take. A read
 *      while the JS thread's `add` resizes the map misses the entry, and
 *      `ensureWasNotRelease` throws `UsingReleasedSharedObjectException` for an
 *      id below `currentId`. expo/expo#50855, fix expo/expo#50939 (f3b72ec3),
 *      still OPEN: 57.0.26 reads both unlocked. PATCHED here.
 *   2. A shared object reaches Kotlin as an integer id only, and nothing kept its
 *      JS object alive between the JS call and the queued conversion.
 *      expo/expo#49799, fix expo/expo#50513 (merge 9af3a864): UPSTREAM since
 *      57.0.20, so the SDK 57 patch no longer carries it; this spec holds that
 *      the installed copy has it.
 *
 * Neither can be run here (Kotlin and C++ under JSI need a device build). What
 * this spec holds is that the patch is the build's: registered for exactly the
 * version the lockfile resolves, with the hash pnpm checks (a frozen install
 * refuses a mismatch), that it still says the lock, and that the retention
 * fix is in the installed source.
 *
 * MUTATIONS (each fails the named case, on a copy of the patch):
 *   - `toNativeObject` read outside `synchronized(this)`      → "reads the registry under its lock"
 *   - `toNativeObjectOrNull(js)` read outside the lock        → "reads the registry under its lock"
 *   - expo-modules-core resolved below 57.0.20               → "keeps the JS object of a shared object argument"
 *   - the patch edited without the lockfile                   → "is the patch pnpm installs"
 */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const VERSION = "57.0.26";
const PATCH_PATH = `patches/expo-modules-core@${VERSION}.patch`;

// pnpm 10 (`@pnpm/crypto.hash`): the sha256 of the file with LF line endings,
// lower-case hex (pnpm 9 used base32 of the md5). The other patches' lockfile
// hashes are computed the same way (checked below), so this is pnpm's function.
function pnpmPatchHash(content: string): string {
  return createHash("sha256").update(content.replace(/\r\n/g, "\n")).digest("hex");
}

function lockedPatchHash(lock: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`\\n  ${escaped}:\\n    hash: ([a-z0-9]+)\\n    path: (\\S+)`).exec(lock);
  return m === null ? null : m[1];
}

/** The file after the patch, as far as its hunks show it, per path. */
function postImages(patch: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const chunk of patch.split(/^diff --git /m).slice(1)) {
    const path = /^a\/(\S+) b\//.exec(chunk)?.[1];
    if (path === undefined) continue;
    const body = chunk.slice(chunk.indexOf("\n@@"));
    const lines = body
      .split("\n")
      .filter(l => l.startsWith(" ") || l.startsWith("+") || l === "")
      .filter(l => !l.startsWith("+++"))
      .map(l => l.slice(1));
    files.set(path, lines.join("\n"));
  }
  return files;
}

const patch = readFileSync(join(ROOT, PATCH_PATH), "utf8");
const lock = readFileSync(join(ROOT, "pnpm-lock.yaml"), "utf8");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
  pnpm: { patchedDependencies: Record<string, string> };
};

describe(`expo-modules-core@${VERSION}.patch`, () => {
  it("is the patch pnpm installs, for the version the app resolves", () => {
    expect(pkg.pnpm.patchedDependencies[`expo-modules-core@${VERSION}`]).toBe(PATCH_PATH);
    // The hash function is pnpm's: it reproduces every other patch's hash.
    for (const [name, path] of Object.entries(pkg.pnpm.patchedDependencies)) {
      const content = readFileSync(join(ROOT, path), "utf8");
      expect({ name, hash: lockedPatchHash(lock, name) }).toEqual({
        name,
        hash: pnpmPatchHash(content),
      });
    }
    const hash = pnpmPatchHash(patch);
    // The one copy expo resolves carries the patch; no unpatched copy is left.
    const v = VERSION.replace(/\./g, "\\.");
    expect(lock).toContain(`expo-modules-core: ${VERSION}(patch_hash=${hash})`);
    expect(lock).toMatch(new RegExp(`\\n  expo-modules-core@${v}\\(patch_hash=${hash}\\)`));
    expect(lock).not.toMatch(new RegExp(`expo-modules-core: ${v}\\((?!patch_hash)`));
    expect(lock).not.toMatch(new RegExp(`expo-modules-core: (?!${v})\\d`));
  });

  const files = postImages(patch);
  const kotlin =
    files.get("android/src/main/java/expo/modules/kotlin/sharedobjects/SharedObjectRegistry.kt") ??
    "";

  it("reads the registry under its lock (expo/expo#50939)", () => {
    expect(kotlin).toMatch(
      /fun toNativeObject\(id: SharedObjectId\): SharedObject \{\n(?:\s*\/\/.*\n)*\s*val native = synchronized\(this\) \{\n\s*pairs\[id\.ensureWasNotRelease\(\)\]\?\.first\n\s*\}/,
    );
    expect(kotlin).toMatch(
      /getProperty\(sharedObjectIdPropertyName\)\.getInt\(\)\)\n(?:\s*\/\/.*\n)*\s*return synchronized\(this\) \{\n\s*pairs\[id\]\?\.first\n\s*\}/,
    );
    // No read of the map is left outside a lock in the two functions it patches.
    expect(kotlin).not.toMatch(/val native = pairs\[/);
    expect(kotlin).not.toMatch(/\n\s*return pairs\[id\]\?\.first/);
  });

  it("keeps the JS object of a shared object argument until the call settles (expo/expo#50513, upstream)", () => {
    // Not in the patch any more: the installed copy carries it (57.0.20+).
    const patched = [...files.keys()];
    expect(patched).toEqual([
      "android/src/main/java/expo/modules/kotlin/sharedobjects/SharedObjectRegistry.kt",
    ]);
    const expo = realpathSync(join(ROOT, "node_modules", "expo"));
    const core = realpathSync(join(expo, "..", "expo-modules-core"));
    const installed = JSON.parse(readFileSync(join(core, "package.json"), "utf8")) as {
      version: string;
    };
    expect(installed.version).toBe(VERSION);
    const cpp = (rel: string) =>
      readFileSync(join(core, "android", "src", "main", "cpp", rel), "utf8");
    expect(cpp("MethodMetadata.cpp")).toMatch(/retainedArgIndices\.push_back\(index\)/);
    expect(cpp("MethodMetadata.cpp")).toMatch(
      /createPromiseBody\(rt, globalConvertedArgs, std::move\(retainedValues\)\)/,
    );
    expect(cpp("JavaCallback.cpp")).toMatch(/retainedValues\.clear\(\);/);
    expect(cpp("types/FrontendConverter.h")).toMatch(/virtual bool retainsJSValue\(\) const \{/);
  });
});
