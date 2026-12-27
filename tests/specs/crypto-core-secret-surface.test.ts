/**
 * Where key material crosses between the app and the crypto core.
 *
 * Every argument and result field of every export of the core's TypeScript face is
 * classified in crypto-core-secret-surface.json. The number of `secret` entries, and the
 * files that import an export carrying one, may only shrink: moving a key behind the core
 * lowers the pinned numbers in the same change; adding one fails here.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import ts from "typescript";

type Klass = "public" | "plaintext" | "sealed" | "secret" | "meta";
type Entry = { args: Record<string, Klass>; result: Record<string, Klass> };

const ROOT = resolve(__dirname, "../..");
const FACE = join(ROOT, "src/data/crypto/core/index.ts");
const MANIFEST = JSON.parse(
  readFileSync(join(__dirname, "crypto-core-secret-surface.json"), "utf8"),
) as Record<string, Entry | string>;

/** The pinned numbers. Lower them when a key moves behind the core; never raise them. */
const SECRET_ENTRIES = 73;
const FILES_IMPORTING_SECRET_EXPORTS = 70;

const KLASSES = new Set<Klass>(["public", "plaintext", "sealed", "secret", "meta"]);

function entries(): [string, Entry][] {
  return Object.entries(MANIFEST).filter(([k]) => !k.startsWith("_")) as [string, Entry][];
}

/** The exported functions of the face, with parameter names and result field names. */
function faceShape(): Map<string, { args: string[]; result: string[] }> {
  const sf = ts.createSourceFile(FACE, readFileSync(FACE, "utf8"), ts.ScriptTarget.Latest, true);
  const out = new Map<string, { args: string[]; result: string[] }>();
  for (const st of sf.statements) {
    if (!ts.isFunctionDeclaration(st) || !st.name) continue;
    if (!st.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    let rt = st.type;
    if (rt && ts.isTypeReferenceNode(rt) && rt.typeName.getText(sf) === "Promise" && rt.typeArguments?.[0]) {
      rt = rt.typeArguments[0];
    }
    const result =
      rt && ts.isTypeLiteralNode(rt)
        ? rt.members.map(m => (m.name ? m.name.getText(sf) : "?"))
        : ["result"];
    out.set(st.name.text, { args: st.parameters.map(p => p.name.getText(sf)), result });
  }
  return out;
}

function sourceFiles(dir: string, acc: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== "node_modules" && name !== "__tests__") sourceFiles(p, acc);
    } else if (/\.(ts|tsx)$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name)) {
      acc.push(p);
    }
  }
  return acc;
}

/** Files outside the face that import an export with a secret argument or result. */
function filesImportingSecretExports(): string[] {
  const secretExports = new Set(
    entries()
      .filter(([, e]) => [...Object.values(e.args), ...Object.values(e.result)].includes("secret"))
      .map(([name]) => name),
  );
  const faceDir = join(ROOT, "src/data/crypto/core");
  const hits: string[] = [];
  for (const f of sourceFiles(join(ROOT, "src"))) {
    if (f.startsWith(faceDir)) continue;
    const src = readFileSync(f, "utf8");
    if (!/crypto\/core["']/.test(src)) continue;
    const sf = ts.createSourceFile(f, src, ts.ScriptTarget.Latest, true);
    const uses = sf.statements.some(st => {
      if (!ts.isImportDeclaration(st)) return false;
      if (!/crypto\/core(\/index)?$/.test((st.moduleSpecifier as ts.StringLiteral).text)) return false;
      const b = st.importClause?.namedBindings;
      if (!b) return false;
      if (ts.isNamespaceImport(b)) {
        const ns = b.name.text;
        return [...secretExports].some(n => src.includes(`${ns}.${n}(`));
      }
      return b.elements.some(el => secretExports.has((el.propertyName ?? el.name).text));
    });
    if (uses) hits.push(relative(ROOT, f));
  }
  return hits.sort();
}

describe("where key material crosses the core's boundary", () => {
  it("classifies every export of the face, and nothing else", () => {
    const shape = faceShape();
    expect(entries().map(([n]) => n).sort()).toEqual([...shape.keys()].sort());
  });

  it("classifies every argument and result field by its real name", () => {
    const shape = faceShape();
    for (const [name, e] of entries()) {
      const s = shape.get(name)!;
      expect({ name, args: Object.keys(e.args) }).toEqual({ name, args: s.args });
      expect({ name, result: Object.keys(e.result).sort() }).toEqual({ name, result: [...s.result].sort() });
      for (const k of [...Object.values(e.args), ...Object.values(e.result)]) {
        expect(KLASSES.has(k)).toBe(true);
      }
    }
  });

  it("holds the number of secret entries: it may only shrink", () => {
    const n = entries().reduce(
      (sum, [, e]) => sum + [...Object.values(e.args), ...Object.values(e.result)].filter(k => k === "secret").length,
      0,
    );
    expect(n).toBe(SECRET_ENTRIES);
  });

  it("holds the number of files that import a secret-carrying export: it may only shrink", () => {
    expect(filesImportingSecretExports()).toHaveLength(FILES_IMPORTING_SECRET_EXPORTS);
  });
});
