#!/usr/bin/env node
/**
 * Compares two builds of the same release and names what differs (docs/VERIFY_BUILD.md).
 *
 *   node scripts/repro/compare.mjs <dir A> <dir B>
 *       Two directories of files: two `bundle-hash.mjs --out` exports, or two
 *       unpacked apps. Every file is compared by its relative path.
 *   node scripts/repro/compare.mjs --manifests <A.sha256> <B.sha256>
 *       Two `<sha256>  <path>` lists (a published hashes file and a local one).
 *   --ignore <regex>   (repeatable, directories only) paths left out of the
 *       comparison, e.g. '^META-INF/' for an APK's signature block.
 *
 * For each file that differs: both sizes, the first differing byte, the bytes
 * around it from each side, and what in each side ties it to a machine or a
 * moment (absolute home and temp paths, its own directory, timestamps).
 *
 * Exit 0: the same. Exit 1: they differ (each difference printed). Exit 2: the
 * comparison could not run.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve, sep } from "node:path";

const require = createRequire(import.meta.url);
const lib = require("./repro-lib.cjs");

function fail(message) {
  console.error(`[compare] ${message}`);
  process.exit(2);
}

function walk(dir) {
  return readdirSync(dir).flatMap(name => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

function listDir(dir, ignore) {
  return walk(dir)
    .map(p => relative(dir, p).split(sep).join("/"))
    .filter(p => !ignore.some(re => re.test(p)))
    .map(path => ({ path, sha256: lib.sha256(readFileSync(join(dir, path))) }));
}

function printList(title, paths) {
  if (paths.length === 0) return;
  console.log(`${title} (${paths.length}):`);
  for (const p of paths) console.log(`  ${p}`);
}

function explain(dirA, dirB, path) {
  const a = readFileSync(join(dirA, path));
  const b = readFileSync(join(dirB, path));
  const at = lib.firstDifference(a, b);
  console.log(`\n${path}`);
  console.log(`  size A ${a.length}, size B ${b.length}, first difference at byte ${at}`);
  const ca = lib.context(a, at);
  const cb = lib.context(b, at);
  console.log(`  A [${ca.start}..${ca.end}): ${ca.text}`);
  console.log(`  B [${cb.start}..${cb.end}): ${cb.text}`);
  for (const [side, bytes, dir] of [
    ["A", a, dirA],
    ["B", b, dirB],
  ])
    for (const h of lib.machineHints(bytes, [dir]))
      console.log(`  ${side} holds ${h.name} at ${h.offset}: ${h.match}`);
}

const argv = process.argv.slice(2);
const ignore = [];
const positional = [];
let manifests = false;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--manifests") manifests = true;
  else if (argv[i] === "--ignore") {
    if (argv[i + 1] === undefined) fail("--ignore needs a regular expression");
    ignore.push(new RegExp(argv[++i]));
  } else positional.push(argv[i]);
}
if (positional.length !== 2)
  fail("usage: node scripts/repro/compare.mjs [--manifests] [--ignore <regex>] <A> <B>");
const [A, B] = positional.map(p => resolve(p));
if (manifests && ignore.length > 0) fail("--ignore applies to directories, not manifests");

let listA;
let listB;
try {
  listA = manifests ? lib.parseManifest(readFileSync(A, "utf8")) : listDir(A, ignore);
  listB = manifests ? lib.parseManifest(readFileSync(B, "utf8")) : listDir(B, ignore);
} catch (e) {
  fail(e.message);
}

const d = lib.diffManifests(listA, listB);
console.log(`A ${A}: ${listA.length} files, overall ${lib.overallHash(listA)}`);
console.log(`B ${B}: ${listB.length} files, overall ${lib.overallHash(listB)}`);
if (d.same) {
  console.log("the same: every file, byte for byte");
  process.exit(0);
}
printList("only in A", d.onlyA);
printList("only in B", d.onlyB);
printList("different", d.differ);
if (!manifests) for (const p of d.differ) explain(A, B, p);
process.exit(1);
