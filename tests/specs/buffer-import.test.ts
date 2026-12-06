/**
 * No file of the app leans on a global `Buffer`.
 *
 * React Native has no Buffer. The global one was installed only by
 * `shared/polyfills.ts`, which only the router's root layout imports, so a
 * headless task (started by the native side with no screen) ran without it and
 * its first `Buffer.from` — a session-key binding, an owed session's proof, a
 * JWT claim read — threw. Two rules, one each:
 *
 *   1. SCANNED: every file under src/ that names `Buffer` imports it from
 *      "buffer". The scanner is run on planted sources first, so a scan that
 *      finds nothing has been shown able to find something.
 *   2. The global (for the libraries, which use Node's) is installed in ONE
 *      place, `shared/installBuffer.ts`, imported FIRST by the crypto boot, the
 *      first import of the entry file — and polyfills.ts no longer installs it.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";

const ROOT = path.join(__dirname, "..", "..");
const SRC = path.join(ROOT, "src");
const INSTALLER = path.join(SRC, "shared", "installBuffer.ts");

/** Each place a source names `Buffer` as a value or a type without importing it. */
function bareBuffers(source: string, fileName: string): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let imported = false;
  const uses: ts.Node[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) {
      const from = (node.moduleSpecifier as ts.StringLiteral).text;
      const named = node.importClause?.namedBindings;
      if (from === "buffer" && named && ts.isNamedImports(named)) {
        if (named.elements.some(e => e.name.text === "Buffer")) imported = true;
      }
      return;
    }
    if (ts.isIdentifier(node) && node.text === "Buffer") {
      const parent = node.parent;
      // `x.Buffer` / `{ Buffer: … }` name a property, not the global.
      const isPropertyName =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isPropertySignature(parent) && parent.name === node);
      if (!isPropertyName) uses.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (imported) return [];
  return uses.map(n => `${fileName}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`);
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

describe("the scanner finds a bare Buffer (planted sources)", () => {
  it("finds a value use, a type use and a call without the import", () => {
    expect(bareBuffers(`export const a = Buffer.from("x");`, "a.ts")).toEqual(["a.ts:1"]);
    expect(bareBuffers(`export function f(b: Buffer) { return b; }`, "b.ts")).toEqual(["b.ts:1"]);
    expect(bareBuffers(`const c = typeof Buffer;\nexport { c };`, "c.ts")).toEqual(["c.ts:1"]);
  });

  it("passes a file that imports it, and a word in a comment or a property name", () => {
    expect(
      bareBuffers(`import { Buffer } from "buffer";\nexport const a = Buffer.from("x");`, "d.ts"),
    ).toEqual([]);
    expect(bareBuffers(`// Buffer access\nexport const x = 1;`, "e.ts")).toEqual([]);
    expect(bareBuffers(`export const g = (globalThis as any).Buffer;`, "f.ts")).toEqual([]);
  });

  it("does not take an import from another module for the real one", () => {
    expect(
      bareBuffers(
        `import { Buffer } from "@craftzdog/react-native-buffer";\nBuffer.from("x");`,
        "g.ts",
      ),
    ).toEqual(["g.ts:2"]);
  });
});

describe("every file under src/ that names Buffer imports it", () => {
  it("finds none that leans on the global", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC)) {
      offenders.push(...bareBuffers(fs.readFileSync(file, "utf8"), path.relative(ROOT, file)));
    }
    // MUTATION: drop `import { Buffer } from "buffer"` from sessionKeyBinding.ts
    // (or RevokedSessionEnder.ts, jwt.ts, AttachmentBubble.tsx) — that file is named here.
    expect(offenders).toEqual([]);
  });
});

describe("the global is installed once, first, for every context the bundle starts", () => {
  it("is set by installBuffer.ts and by nothing else", () => {
    const setters: string[] = [];
    for (const file of sourceFiles(SRC)) {
      if (/\.Buffer\s*=[^=]/.test(fs.readFileSync(file, "utf8"))) setters.push(file);
    }
    // MUTATION: put `globalThis.Buffer = Buffer` back into polyfills.ts.
    expect(setters).toEqual([INSTALLER]);
  });

  it("is the crypto boot's first import, and the boot is the entry file's first import", () => {
    const boot = fs.readFileSync(path.join(SRC, "data", "crypto", "core", "boot.ts"), "utf8");
    const bootImports = [...boot.matchAll(/^import\s+"([^"]+)";/gm)].map(m => m[1]);
    // MUTATION: import the installer after "./bootCore" (the SDK seams evaluate without it).
    expect(bootImports[0]).toBe("@/shared/installBuffer");
    const entry = fs.readFileSync(path.join(ROOT, "index.js"), "utf8");
    const entryImports = [...entry.matchAll(/^import\s+"([^"]+)";/gm)].map(m => m[1]);
    expect(entryImports[0]).toBe("./src/data/crypto/core/boot");
    expect(entryImports.indexOf("./src/headless/registerHeadlessTasks")).toBeGreaterThan(0);
  });
});
