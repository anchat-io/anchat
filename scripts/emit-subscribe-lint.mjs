#!/usr/bin/env node
/**
 * emit-subscribe-lint — guardrail against orphaned emit/subscribe pairs.
 *
 * Architectural premise: every `tx.emit("X")` / `emitter.emit("X")` in the
 * data + apply layer should have at least one corresponding `emitter.on("X")`
 * in the presentation layer (or downstream), and vice versa. Orphans drift in
 * during refactors (a hook stops subscribing but the emit stays, or a hook
 * adds a subscription whose emit never landed) and silently break reactive UI.
 *
 * This script:
 *   1. Scans src/data/**, src/infrastructure/** for `tx.emit(...)` /
 *      `emitter.emit(...)` literals.
 *   2. Scans src/presentation/**, src/features/**, src/contexts/**,
 *      src/providers/**, src/ui/**, src/state/** for `emitter.on(...)`.
 *   3. Normalises template literals (replaces `${...}` with `*`) so per-id
 *      topics map to a stable pattern.
 *   4. Reports orphan emits (no subscriber) and orphan subscribes (no emitter).
 *
 * Exit status 0 even on orphans by default — surfaces info, doesn't block
 * commits yet. Pass `--strict` to exit 1 on orphans (for CI).
 *
 * Run: `node scripts/emit-subscribe-lint.mjs` or `pnpm emit-subscribe:lint`.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(new URL(".", import.meta.url).pathname, "..");
const STRICT = process.argv.includes("--strict");

// Scan the entire src tree for both sides — the directory-based separation
// of producers vs consumers is an aspiration, not a constraint, and treating
// it as such hides legitimate cross-layer wiring (AuthProvider emitting
// user_changed, WsRpcClient consuming manager events, etc.). One pass over
// the whole tree, then cross-reference.
const SRC_DIRS = ["src"];

// Cross-module change-emitter patterns ONLY. We deliberately exclude
// `this.emit(...)` (EventEmitter subclasses use that for class-internal events
// such as JwtSessionManager state_changed, ConnectionLayer auth:*) — those
// are not the global change emitter and a separate consumer pattern applies.
//
// Match: `tx.emit("X")`, `infra.emitter.emit("X")`, `deps.emitter.emit("X")`.
// Same for `.on(...)` subscriptions.
const EMIT_RE =
  /(?:\btx\.emit|\binfra\.emitter\.emit|\bdeps\.emitter\.emit|\bemitter\.emit)\(\s*(?:`([^`]+)`|"([^"]+)"|'([^']+)')/g;
const SUBSCRIBE_RE =
  /(?:\binfra\.emitter\.on|\bdeps\.emitter\.on|\bemitter\.on)\(\s*(?:`([^`]+)`|"([^"]+)"|'([^']+)')/g;

const TS_EXT = /\.(ts|tsx|mjs|js)$/;

/** Recursively list files under a directory. */
function walk(dir) {
  const out = [];
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = join(dir, name);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) out.push(...walk(p));
    else if (TS_EXT.test(name)) out.push(p);
  }
  return out;
}

/** Normalise `${...}` segments to `*` for stable pattern grouping. */
function normaliseTopic(s) {
  return s.replace(/\$\{[^}]+\}/g, "*");
}

function collect(dirs, regex) {
  /** @type {Map<string, Set<string>>} */
  const map = new Map();
  for (const d of dirs) {
    const abs = join(ROOT, d);
    for (const file of walk(abs)) {
      const src = readFileSync(file, "utf8");
      let m;
      regex.lastIndex = 0;
      while ((m = regex.exec(src)) !== null) {
        const raw = m[1] ?? m[2] ?? m[3];
        if (!raw) continue;
        const norm = normaliseTopic(raw);
        if (!map.has(norm)) map.set(norm, new Set());
        map.get(norm).add(file.replace(ROOT + "/", ""));
      }
    }
  }
  return map;
}

const emits = collect(SRC_DIRS, EMIT_RE);
const subs = collect(SRC_DIRS, SUBSCRIBE_RE);

const orphanEmits = []; // emits with no subscriber
const orphanSubs = []; // subs with no emitter

for (const [topic, files] of emits) {
  if (!subs.has(topic)) orphanEmits.push({ topic, files });
}
for (const [topic, files] of subs) {
  if (!emits.has(topic)) orphanSubs.push({ topic, files });
}

const total = orphanEmits.length + orphanSubs.length;
if (total === 0) {
  console.log("[emit-subscribe-lint] OK — all emit topics have subscribers and vice versa.");
  process.exit(0);
}

console.log(`[emit-subscribe-lint] ${total} orphaned topic(s) found:\n`);

if (orphanEmits.length > 0) {
  console.log(`Emits with NO subscriber (${orphanEmits.length}):`);
  for (const { topic, files } of orphanEmits) {
    console.log(`  - ${topic}`);
    for (const f of files) console.log(`      ${f}`);
  }
  console.log("");
}
if (orphanSubs.length > 0) {
  console.log(`Subscriptions with NO emitter (${orphanSubs.length}):`);
  for (const { topic, files } of orphanSubs) {
    console.log(`  - ${topic}`);
    for (const f of files) console.log(`      ${f}`);
  }
  console.log("");
}

console.log("[emit-subscribe-lint] Orphans are reported as info; pass --strict for non-zero exit.");
process.exit(STRICT ? 1 : 0);
