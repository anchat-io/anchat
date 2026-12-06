/**
 * Call blocking is open to every tier. A FREE account sees
 * both controls — the global "Block calls" switch in Settings and the per-person
 * one on a profile — unlocked, and the server takes the write.
 *
 * By source: the screens are React Native trees a spec cannot mount here, so the
 * fact is held where it lives. The gate function is gone (a gate with one answer
 * is dead code), neither screen reads a tier for these rows or draws a lock/upgrade
 * prompt for them, and the server's tier list for settings does not name the flag.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import * as gates from "@/features/subscription/gates";

const ROOT = join(__dirname, "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

describe("call blocking is open to every tier", () => {
  it("has no gate function: nothing in gates.ts decides who may block calls", () => {
    // MUTATION: the gate put back (even returning true for FREE) fails here.
    const named = Object.keys(gates).filter(n => /call/i.test(n) && /block/i.test(n));
    expect(named).toEqual([]);
  });

  it("Settings: the global switch is one unlocked row on the DB flag, for FREE too", () => {
    const src = read("src/features/settings/screens/SettingsScreen.tsx");
    expect(src).not.toMatch(/canManageCallBlocking|canBlockCalls|callBlockLocked/);
    expect(src).not.toMatch(/VIP \/ Premium/);
    const row = src.slice(
      src.indexOf('label="Block calls"') - 80,
      src.indexOf('label="Block calls"') + 700,
    );
    expect(row).toContain("toggleValue={callsDisabled.enabled}");
    expect(row).toContain("callsDisabled.setEnabled(value)");
    // One row only: no locked twin.
    expect(src.match(/label="Block calls"/g)).toHaveLength(1);
  });

  it("Profile: the per-person switch is one unlocked row on the DB state, for FREE too", () => {
    const src = read("src/features/profile/screens/UserProfileScreen.tsx");
    expect(src).not.toMatch(/canManageCallBlocking|canBlockCalls|callBlockLocked/);
    expect(src).not.toMatch(/\blocked\b/);
    expect(src).not.toMatch(/VIP and Premium|VIP \/ Premium/);
    expect(src.match(/label: "Block calls"/g)).toHaveLength(1);
    expect(src).toContain("onValueChange: () => void toggleCallBlock()");
  });

  it("the server's settings write does not tier-gate the flag", () => {
    const go = read("serverless/user-settings-update/function.go");
    const list = go.slice(
      go.indexOf("var premiumToggleFields"),
      go.indexOf("}", go.indexOf("var premiumToggleFields")),
    );
    expect(list).not.toContain("calls_disabled_global");
  });
});
