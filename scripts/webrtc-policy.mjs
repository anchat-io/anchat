#!/usr/bin/env node
/**
 * webrtc-policy — sets the WebRTC policy of a namespace's rooms (Orama 0.3.8)
 * to serverless/webrtc-policy.json and reads back what the gateway holds.
 * `require_admission: true`: the SFU admits to a room only a person a function
 * admitted (`webrtc_admit_with_mutes` — space-join, for a person holding a seat), so a
 * person removed from a Space, or never in one, cannot join its room with a
 * session of the namespace. Set it after the functions that admit are
 * deployed: before them, it closes every Space's room to everyone.
 *
 *   (the namespace's admin key in ORAMA_TOKEN, from your vault)
 *     node scripts/webrtc-policy.mjs --network <network> --namespace <namespace> [--dry-run]
 *
 * Refuses (exit 2) unless the CLI points at the target (orama-target.mjs). The
 * admin key reaches the process only from the operator's vault. The deploy
 * guard holds the namespace to the same file.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { applyWebRTC, heldWebRTC } from "./namespace-admin.mjs";
import { requireTarget } from "./orama-target.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");

const target = requireTarget(argv, "webrtc-policy", ROOT);
const wanted = JSON.parse(readFileSync(join(ROOT, "serverless", "webrtc-policy.json"), "utf8"));
if (typeof wanted.require_admission !== "boolean") {
  console.error(
    "[webrtc-policy] serverless/webrtc-policy.json names no require_admission — refusing",
  );
  process.exit(2);
}

try {
  const before = await heldWebRTC(target);
  console.log(
    `[webrtc-policy] ${target.network}/${target.namespace}: require_admission ${before.require_admission} → ${wanted.require_admission}`,
  );
  if (dryRun) {
    console.log("[webrtc-policy] dry run — nothing set");
    process.exit(0);
  }
  const held = await applyWebRTC(target, "webrtc-policy", ROOT, {
    require_admission: wanted.require_admission,
  });
  if (held.require_admission !== wanted.require_admission) {
    console.error(
      `[webrtc-policy] FAIL — the gateway holds require_admission ${held.require_admission}`,
    );
    process.exit(1);
  }
  console.log(
    `[webrtc-policy] OK — ${target.namespace}'s rooms hold require_admission ${held.require_admission}`,
  );
} catch (err) {
  console.error(`[webrtc-policy] ${err.message}`);
  process.exit(2);
}
