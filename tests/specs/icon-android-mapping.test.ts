/**
 * Every icon name the app writes literally has an Android glyph (
 * "Show in notifications" drew no icon on Android: `eye.slash` had no Material
 * mapping, and iOS's SF Symbol hid it). `IconSymbol` maps SF names to Material
 * Icons on Android; a name missing from the map draws nothing there.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(__dirname, "..", "..");
const iconSrc = readFileSync(join(ROOT, "src/ui/IconSymbol/IconSymbol.tsx"), "utf8");
const mapping = iconSrc.slice(iconSrc.indexOf("const MAPPING = {"));
const keys = new Set([...mapping.matchAll(/^\s*"?([a-z0-9.]+)"?\s*:\s*"/gm)].map(m => m[1]));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

it("every literal icon name has an Android glyph", () => {
  const missing: string[] = [];
  for (const file of sourceFiles(join(ROOT, "src"))) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(
      /(?:<IconSymbol[^>]*?\bname|\bicon|iconName)=\{?"([a-z][a-z0-9]*(?:\.[a-z0-9]+)+)"/g,
    )) {
      if (!keys.has(m[1])) missing.push(`${relative(ROOT, file)}: ${m[1]}`);
    }
  }
  // MUTATION: a name dropped from the map (e.g. "eye.slash") is listed here.
  expect(missing).toEqual([]);
});
