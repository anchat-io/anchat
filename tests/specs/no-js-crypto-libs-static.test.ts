/**
 * One native crypto core, and no JS crypto library beside it.
 *
 * Every primitive the app calls goes through `src/data/crypto/core`, which is the
 * Rust crate. A direct import of tweetnacl, an @noble package, react-native-quick-
 * crypto, expo-crypto or react-native-get-random-values anywhere else is a second
 * implementation of a primitive the core serves, chosen by whoever wrote the import
 * and invisible to the vectors. This spec holds that there is none.
 *
 * THE ALLOWLIST IS EMPTY, AND STAYS SO. Its last entries were the attachment and
 * media file path, which moved to streaming file-to-file AEAD in the core
 * (`src/stream.rs`). An entry added back must say why, and an entry that no longer
 * imports what it lists fails here, so a file that was cleaned cannot keep one.
 *
 * The scan reads the TypeScript syntax tree, so a library named in a comment or a
 * string is not an import, and it is run on planted sources first: a scan that finds
 * nothing has been shown able to find something.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";

const ROOT = path.join(__dirname, "..", "..");

/** The libraries the core replaces, as module specifiers (a prefix match for scoped packages). */
const BANNED = [
  /^tweetnacl$/,
  /^@noble\//,
  /^react-native-quick-crypto$/,
  /^react-native-get-random-values$/,
  /^expo-crypto$/,
];

/** Every module a source names: import, export-from, require(), dynamic import(). */
export function moduleSpecifiers(source: string, fileName: string): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      found.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.arguments.length > 0 &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      found.push((node.arguments[0] as ts.StringLiteralLike).text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

export function bannedImports(source: string, fileName: string): string[] {
  return moduleSpecifiers(source, fileName).filter(m => BANNED.some(b => b.test(m)));
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === "build" || e.name === "generated") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(tsx?|jsx?|mjs|cjs)$/.test(e.name)) out.push(p);
  }
  return out;
}

/** file → the libraries it may still import, and why. Only ever shorter. */
const ALLOWED: Record<string, { libraries: string[]; why: string }> = {};

describe("the scan", () => {
  it("finds an import in each of the shapes a source can name a library", () => {
    const planted = `
      import nacl from "tweetnacl";
      import { sha256 } from "@noble/hashes/sha256";
      export { x } from "@noble/curves/p256";
      const q = require("react-native-quick-crypto");
      const e = await import("expo-crypto");
      import "react-native-get-random-values";
    `;
    expect(bannedImports(planted, "planted.ts").sort()).toEqual(
      [
        "@noble/curves/p256",
        "@noble/hashes/sha256",
        "expo-crypto",
        "react-native-get-random-values",
        "react-native-quick-crypto",
        "tweetnacl",
      ].sort(),
    );
  });

  it("does not take a library named in a comment or a string for an import", () => {
    const planted = `
      // import nacl from "tweetnacl";
      /* const q = require("react-native-quick-crypto"); */
      const s = 'from "@noble/hashes/sha256"';
      import { sha256 } from "@/data/crypto/core";
    `;
    expect(bannedImports(planted, "planted.ts")).toEqual([]);
  });
});

describe("no JS crypto library outside the core", () => {
  const roots = ["src", "plugins", "scripts"].map(d => path.join(ROOT, d));
  const files = [
    ...roots.flatMap(d => (fs.existsSync(d) ? walk(d) : [])),
    path.join(ROOT, "index.js"),
    path.join(ROOT, "app.config.js"),
  ];

  it("scans the app (and is not scanning nothing)", () => {
    expect(files.length).toBeGreaterThan(500);
  });

  it("imports none", () => {
    const found: Record<string, string[]> = {};
    for (const f of files) {
      const hits = bannedImports(fs.readFileSync(f, "utf8"), f);
      if (hits.length > 0) found[path.relative(ROOT, f)] = [...new Set(hits)].sort();
    }
    const expected = Object.fromEntries(
      Object.entries(ALLOWED).map(([f, v]) => [f, [...v.libraries].sort()]),
    );
    // MUTATION: an `import nacl from "tweetnacl"` anywhere else adds a key; a file
    // cleaned of its library while it stays listed removes one.
    expect(found).toEqual(expected);
  });
});

describe("package.json", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  };

  it("no longer depends on the libraries the core replaced outright", () => {
    for (const gone of [
      "tweetnacl",
      "@noble/curves",
      "@noble/post-quantum",
      "react-native-get-random-values",
    ]) {
      expect(pkg.dependencies[gone]).toBeUndefined();
    }
  });

  it("depends on none of the JS crypto libraries at all", () => {
    // MUTATION: one of them put back — a second implementation of a primitive the
    // core serves, or a dependency nothing imports. Test devDeps (tests/package.json)
    // keep them as REFERENCES for the vectors and the differential specs.
    for (const gone of [
      "@noble/ciphers",
      "@noble/hashes",
      "react-native-quick-crypto",
      "expo-crypto",
    ]) {
      expect(pkg.dependencies[gone]).toBeUndefined();
    }
    expect(Object.keys(ALLOWED)).toEqual([]);
  });
});
