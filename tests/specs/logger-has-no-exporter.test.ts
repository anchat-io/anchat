/**
 * JavaScript logs leave memory nowhere.
 *
 * The logger keeps its lines in a memory buffer, and `console` is stripped from release bundles,
 * so the user, device and conversation ids JavaScript lines carry stay on the developer's Mac.
 * That holds only while nothing exports the buffer: no external sink is set and nobody reads the
 * buffer out. This spec fails the day either is added, so the ids are tagged before logs leave.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(__dirname, "..", "..");
const LOGGER = "src/infrastructure/logger/Logger.ts";

const EXPORTS = [/\bsetExternalSink\s*\(/, /\b\w*[lL]ogger\s*\.\s*snapshot\s*\(/];

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "build") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (/\.(ts|tsx|js|jsx)$/.test(name)) out.push(relative(ROOT, path).split("\\").join("/"));
  }
  return out;
}

it("the scan finds an exporter where one is planted", () => {
  for (const planted of [
    "logger.setExternalSink(entry => send(entry));",
    "const lines = logger.snapshot();",
    "upload(teardownLogger . snapshot ())",
  ]) {
    expect([planted, EXPORTS.some(re => re.test(planted))]).toEqual([planted, true]);
  }
  expect(EXPORTS.some(re => re.test("const snap = this.snapshot();"))).toBe(false);
});

it("nothing outside the logger sets a sink or reads the buffer out", () => {
  const roots = [
    join(ROOT, "src"),
    ...readdirSync(join(ROOT, "modules")).map(m => join(ROOT, "modules", m, "src")),
  ].filter(d => existsSync(d));
  const files = [...roots.flatMap(d => sources(d)), "index.js"].filter(f => f !== LOGGER);
  expect(files.length).toBeGreaterThan(100);
  const found = files.filter(f => EXPORTS.some(re => re.test(readFileSync(join(ROOT, f), "utf8"))));
  if (found.length > 0) {
    throw new Error(
      `logs now leave memory: user, device and conversation ids must be tagged before they do (${found.join(", ")})`,
    );
  }
});
