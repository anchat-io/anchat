#!/usr/bin/env node
/**
 * Embeds case 0 of tests/vectors/ring-seal.json into the native ring-seal self-tests, or checks that
 * what is embedded equals the JSON (`--check`, exit 1 on a difference).
 *
 *   modules/anchat-notify/ios/RingSealSelfTest.swift
 *   modules/anchat-notify/android/src/debug/java/expo/modules/anchatnotify/RingSealSelfTest.kt
 *
 * The block between `// BEGIN ring-seal-vector` and `// END ring-seal-vector` is this script's: one
 * string map, the same keys in both languages, sorted. Neither file compiles under Node, so the check
 * is on the text (`tests/specs/ring-seal-native-source.test.ts` runs it); the debug self-test on each
 * phone is what proves the code reads what is embedded.
 *
 *   node scripts/ring-vectors-native.mjs           # write
 *   node scripts/ring-vectors-native.mjs --check   # verify
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const VECTORS = join(ROOT, "tests/vectors/ring-seal.json");
const KEYS = join(ROOT, "tests/vectors/ring-key.json");
export const SWIFT = join(ROOT, "modules/anchat-notify/ios/RingSealSelfTest.swift");
export const KOTLIN = join(
  ROOT,
  "modules/anchat-notify/android/src/debug/java/expo/modules/anchatnotify/RingSealSelfTest.kt",
);
const BEGIN = "// BEGIN ring-seal-vector";
const END = "// END ring-seal-vector";

/** Case 0 as the flat string map both self-tests read. */
export function embeddedVector() {
  const c = JSON.parse(readFileSync(VECTORS, "utf8")).cases[0];
  const key = JSON.parse(readFileSync(KEYS, "utf8")).cases.find(k => k.peer_user_id === c.key_peer);
  if (!key || key.key_b64 !== c.key_b64)
    throw new Error("ring-seal case 0's key is not ring-key.json's");
  const f = c.fields;
  const map = {
    call_id: f.call_id,
    call_kind: f.call_kind,
    caller_device_id: f.caller_device_id,
    caller_user_id: f.caller_user_id,
    key_b64: c.key_b64,
    key_generation: String(key.generation),
    key_peer: c.key_peer,
    locked_uuid: c.locked_uuid,
    mailbox_id: c.mailbox_id,
    media: f.media,
    party_user_ids: f.party_user_ids.join(","),
    phase: f.phase,
    r_b64: c.r_b64,
    r_hash: c.r_hash,
    ring_deposit_id: f.ring_deposit_id,
    ring_id: f.ring_id,
    started_at_ms: String(f.started_at_ms),
  };
  for (const v of Object.values(map)) {
    if (!/^[A-Za-z0-9+/=:._,-]*$/.test(v)) throw new Error("a vector value needs escaping");
  }
  return map;
}

function swiftBlock(map) {
  const lines = Object.entries(map).map(([k, v]) => `        "${k}": "${v}",`);
  return [
    `    ${BEGIN} (scripts/ring-vectors-native.mjs, from tests/vectors/ring-seal.json case 0; never edit by hand)`,
    "    static let vector: [String: String] = [",
    ...lines,
    "    ]",
    `    ${END}`,
  ].join("\n");
}

function kotlinBlock(map) {
  const lines = Object.entries(map).map(([k, v]) => `    "${k}" to "${v}",`);
  return [
    `  ${BEGIN} (scripts/ring-vectors-native.mjs, from tests/vectors/ring-seal.json case 0; never edit by hand)`,
    "  private val vector: Map<String, String> = mapOf(",
    ...lines,
    "  )",
    `  ${END}`,
  ].join("\n");
}

/** The file with its block replaced by `block`. */
function withBlock(text, block, file) {
  const begin = text.indexOf(BEGIN);
  const end = text.indexOf(END);
  if (begin < 0 || end < begin) throw new Error(`${file}: no ring-seal-vector block`);
  const lineStart = text.lastIndexOf("\n", begin) + 1;
  return text.slice(0, lineStart) + block + text.slice(end + END.length);
}

/** Each self-test's text as it should be, beside the text it is. */
export function expectedSources() {
  const map = embeddedVector();
  return [
    [SWIFT, swiftBlock(map)],
    [KOTLIN, kotlinBlock(map)],
  ].map(([file, block]) => {
    const now = readFileSync(file, "utf8");
    return { file, now, want: withBlock(now, block, file) };
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes("--check");
  let differs = 0;
  for (const { file, now, want } of expectedSources()) {
    if (now === want) continue;
    if (check) {
      console.error(`ring vectors: ${file} does not embed ring-seal.json case 0`);
      differs += 1;
    } else {
      writeFileSync(file, want);
      console.log(`ring vectors: wrote ${file}`);
    }
  }
  if (differs) process.exit(1);
  if (check) console.log("ring vectors: the Swift and Kotlin self-tests embed case 0");
}
