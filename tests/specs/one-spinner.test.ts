/**
 * The app has ONE spinner: `<Spinner size tone>` from
 * `src/ui/motion/Spinner.tsx`, the Sweep, in three tones. React Native's
 * `ActivityIndicator` is never imported or drawn, and pull to refresh is the
 * shared `PullToRefresh` alone, so a bare `RefreshControl` (whose Material or
 * UIKit indicator is a second spinner) lives only in `src/ui/PullToRefresh/`.
 *
 * MUTATION: put `import { ActivityIndicator } from "react-native";` or an
 * `<ActivityIndicator />` into any file of src/, or a `<RefreshControl />`
 * outside src/ui/PullToRefresh/; the matching case fails.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(__dirname, "..", "..");
const SRC = join(ROOT, "src");

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.(ts|tsx|js|jsx)$/.test(name)) out.push(p);
  }
  return out;
}

const files = sources(SRC).map(p => ({
  rel: relative(ROOT, p),
  text: readFileSync(p, "utf8"),
}));

/** Names pulled in by `import { … } from "…"` statements (comments mention them freely). */
const importsOf = (text: string, name: string): boolean =>
  [...text.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["'][^"']+["']/g)].some(m =>
    new RegExp(`\\b${name}\\b`).test(m[1]),
  );

describe("one spinner", () => {
  it("reads the source tree", () => {
    expect(files.length).toBeGreaterThan(500);
  });

  it("no file imports or draws ActivityIndicator", () => {
    const bad = files
      .filter(f => importsOf(f.text, "ActivityIndicator") || /<ActivityIndicator\b/.test(f.text))
      .map(f => f.rel);
    expect(bad).toEqual([]);
  });

  it("no RefreshControl outside src/ui/PullToRefresh/", () => {
    const bad = files
      .filter(f => !f.rel.startsWith("src/ui/PullToRefresh/"))
      .filter(f => importsOf(f.text, "RefreshControl") || /<RefreshControl\b/.test(f.text))
      .map(f => f.rel);
    expect(bad).toEqual([]);
  });

  it("the shared PullToRefresh draws the spinner on both platforms", () => {
    const text = files.find(f => f.rel === "src/ui/PullToRefresh/PullToRefresh.tsx")!.text;
    expect(text).toMatch(/<Spinner\b/);
    expect(text).toMatch(/progressBackgroundColor="transparent"/);
    expect(text).toMatch(/colors=\{\["transparent"\]\}/);
  });
});
