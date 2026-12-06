/**
 * The root entries of expo-media-library and expo-file-system export their old
 * functions as stubs that THROW at run time ("import this method from
 * `<package>/legacy`", `legacyWarnings`), with the old types, so tsc accepts a
 * call to one and the phone throws (Expo SDK 57 upgrade: the root
 * `saveToLibraryAsync` became one of them in expo-media-library 55+).
 *
 * Held here: Save to Photos takes `saveToLibraryAsync` from
 * `expo-media-library/legacy`; and no file under src/ takes a `legacyWarnings`
 * name from either package's root, by a named import, a destructured dynamic
 * import or a namespace import's member. The stub names come from the installed
 * packages, so a later SDK that moves another function there is caught too.
 *
 * MUTATIONS (each fails the named case):
 *   - saveToPhotos importing from "expo-media-library"        → "Save to Photos uses the legacy entry"
 *   - `MediaLibrary.saveToLibraryAsync` via `import * as …`  → "no root import of a legacy stub"
 *   - `const { readAsStringAsync } = await import("expo-file-system")` → "no root import of a legacy stub"
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(__dirname, "..", "..");
const SRC = join(ROOT, "src");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sources(p);
    return /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
}

/** The function names a package's root re-exports from `legacyWarnings` as throwing stubs. */
function legacyStubs(pkg: string): Set<string> {
  const index = readFileSync(join(ROOT, "node_modules", pkg, "build", "index.d.ts"), "utf8");
  expect(index).toContain("export * from './legacyWarnings';");
  const dts = readFileSync(join(ROOT, "node_modules", pkg, "build", "legacyWarnings.d.ts"), "utf8");
  return new Set([...dts.matchAll(/export declare function (\w+)/g)].map(m => m[1]));
}

const PACKAGES = ["expo-media-library", "expo-file-system"];
const files = sources(SRC).map(p => ({ path: relative(ROOT, p), text: readFileSync(p, "utf8") }));

describe("the root entries' throwing legacy stubs are never used (SDK 57)", () => {
  it("Save to Photos uses the legacy entry", () => {
    const text = readFileSync(join(SRC, "shared", "saveToPhotos.ts"), "utf8");
    expect(text).toMatch(/import \{ saveToLibraryAsync \} from "expo-media-library\/legacy";/);
    expect(text).not.toMatch(/from "expo-media-library";/);
    expect(legacyStubs("expo-media-library").has("saveToLibraryAsync")).toBe(true);
  });

  it.each(PACKAGES)("no root import of a legacy stub of %s", pkg => {
    const stubs = legacyStubs(pkg);
    expect(stubs.size).toBeGreaterThan(0);
    const q = pkg.replace(/[-/]/g, "\\$&");
    const found: string[] = [];
    for (const { path, text } of files) {
      // import { a, b as c } from "pkg";  and  const { a } = await import("pkg");
      const named = [
        ...text.matchAll(new RegExp(`import\\s*(?:type\\s*)?\\{([^}]*)\\}\\s*from\\s*"${q}"`, "g")),
        ...text.matchAll(new RegExp(`\\{([^}]*)\\}\\s*=\\s*await\\s+import\\("${q}"\\)`, "g")),
      ];
      for (const m of named) {
        for (const part of m[1].split(",")) {
          const name = part
            .trim()
            .replace(/^type\s+/, "")
            .split(/\s+as\s+/)[0];
          if (stubs.has(name)) found.push(`${path}: ${name}`);
        }
      }
      // import * as X from "pkg";  then X.name
      for (const m of text.matchAll(
        new RegExp(`import\\s*\\*\\s*as\\s+(\\w+)\\s+from\\s*"${q}"`, "g"),
      )) {
        for (const use of text.matchAll(new RegExp(`\\b${m[1]}\\.(\\w+)`, "g"))) {
          if (stubs.has(use[1])) found.push(`${path}: ${m[1]}.${use[1]}`);
        }
      }
    }
    expect(found).toEqual([]);
  });
});
