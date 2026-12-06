/**
 * Who may START a chat with whom is ONE table, and the
 * Add-friend search applies it before anything is queued.
 *
 * The server (TinyGo wasm) and the client cannot import each other, so what they
 * share is held here: the rows live in `contactRequestTiers.json`, the Go side
 * (`oh.CanSendContactRequestTo`) reads a table generated from it, and the client's
 * `canSendContactRequestTo` reads the JSON itself. Each test names the rule it
 * holds; the MUTATION lines say what breaks it.
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { searchRowTier } from "@/features/friends/searchRowTier";
import table from "@/features/subscription/contactRequestTiers.json";
import { canSendContactRequestTo } from "@/features/subscription/gates";
import type { Tier } from "@/features/subscription/types";
import { contactTierRefusalText } from "@/shared/errorMessages";

const ROOT = join(__dirname, "..", "..");
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), "utf8");
const TIERS: Tier[] = ["FREE", "PREMIUM", "VIP"];

/** The rule as it was written by hand before the table: the proof the switch changed nothing. */
function ruleBeforeTheTable(sender: Tier, recipient: Tier): boolean {
  if (sender === "VIP") return true;
  if (sender === "PREMIUM") return recipient !== "VIP";
  return recipient === "FREE";
}

describe("the contact rule is one table", () => {
  it("the client's answer is the hand-written rule's, for every pair of tiers", () => {
    for (const from of TIERS)
      for (const to of TIERS)
        // MUTATION: a row of the JSON edited away from the rule.
        expect(canSendContactRequestTo(from, to)).toBe(ruleBeforeTheTable(from, to));
  });

  it("the Go table holds the JSON's rows, exactly", () => {
    const go = read("serverless", "oramahost", "contacttiers_gen.go");
    const rows = [...go.matchAll(/"(FREE|PREMIUM|VIP)":\s*\{([^}]*)\}/g)].map(m => [
      m[1],
      [...m[2].matchAll(/"([A-Z]+)"/g)].map(x => x[1]),
    ]);
    // MUTATION: a row edited in the Go file alone — the server refuses what the search allowed.
    expect(Object.fromEntries(rows)).toEqual(table);
  });

  it("neither side keeps a hand-written copy of the rule", () => {
    // MUTATION: the old if-chain back in either file, beside the table.
    expect(read("src", "features", "subscription", "gates.ts")).not.toMatch(
      /recipientTier\s*(!==|===)/,
    );
    expect(read("serverless", "oramahost", "rpc.go")).not.toMatch(
      /senderTier\s*==\s*"(VIP|PREMIUM)"|recipientTier\s*(!=|==)/,
    );
  });

  const generator = (root: string) =>
    spawnSync(
      "node",
      [join(ROOT, "scripts", "contact-tiers-codegen.mjs"), "--check", "--root", root],
      {
        encoding: "utf8",
      },
    );
  const dirs: string[] = [];
  afterAll(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));

  /** A copy of the two files the generator reads and checks, to be changed. */
  function scratch(): string {
    const dir = mkdtempSync(join(tmpdir(), "contact-tiers-"));
    dirs.push(dir);
    for (const f of [
      ["src", "features", "subscription", "contactRequestTiers.json"],
      ["serverless", "oramahost", "contacttiers_gen.go"],
    ]) {
      cpSync(join(ROOT, ...f), join(dir, ...f), { recursive: true });
    }
    return dir;
  }
  const jsonIn = (dir: string) =>
    join(dir, "src", "features", "subscription", "contactRequestTiers.json");

  it("check passes on the repository as it is", () => {
    const r = generator(ROOT);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  it("check fails when the JSON changes and the Go side is not regenerated", () => {
    const dir = scratch();
    writeFileSync(jsonIn(dir), JSON.stringify({ ...table, FREE: ["FREE", "PREMIUM"] }));
    // MUTATION: --check comparing nothing — the two ends drift without a word.
    const r = generator(dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("DRIFT");
  });

  it("check fails when the generated file is edited by hand", () => {
    const dir = scratch();
    const file = join(dir, "serverless", "oramahost", "contacttiers_gen.go");
    writeFileSync(file, readFileSync(file, "utf8").replace('{"FREE"},', '{"FREE", "VIP"},'));
    expect(generator(dir).status).toBe(1);
  });

  it("check fails when the generated file is missing", () => {
    const dir = scratch();
    rmSync(join(dir, "serverless", "oramahost", "contacttiers_gen.go"));
    const r = generator(dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("MISSING");
  });

  it.each([
    ["a tier the product does not have", { ...table, FREE: ["FREE", "GOLD"] }],
    ["a sender missing", { FREE: ["FREE"], PREMIUM: ["FREE"] }],
    ["a sender with nobody to reach", { ...table, FREE: [] }],
    ["a tier listed twice", { ...table, VIP: ["FREE", "FREE"] }],
  ])("the generator refuses %s", (_name, bad) => {
    const dir = scratch();
    writeFileSync(jsonIn(dir), JSON.stringify(bad));
    const r = generator(dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("[contact-tiers]");
    expect(r.stderr).not.toContain("DRIFT");
  });
});

describe("the refusal's words", () => {
  it("names both tiers", () => {
    expect(contactTierRefusalText("FREE", "PREMIUM")).toBe(
      "Free accounts can't start a chat with Premium accounts",
    );
    expect(contactTierRefusalText("PREMIUM", "VIP")).toBe(
      "Premium accounts can't start a chat with VIP accounts",
    );
  });
});

describe("the Add-friend search row applies the rule before anything is queued", () => {
  it("Free finds Premium: the badge, refused, with the reason as text", () => {
    // MUTATION: the refusal dropped, or the tier read as FREE.
    expect(searchRowTier("FREE", "PREMIUM", true)).toEqual({
      badge: "PREMIUM",
      refusal: "Free accounts can't start a chat with Premium accounts",
    });
    expect(searchRowTier("FREE", "VIP", true).refusal).toBe(
      "Free accounts can't start a chat with VIP accounts",
    );
    expect(searchRowTier("PREMIUM", "VIP", true).refusal).toBe(
      "Premium accounts can't start a chat with VIP accounts",
    );
  });

  it("Premium finds Free, and VIP finds anyone: the badge, allowed", () => {
    expect(searchRowTier("PREMIUM", "FREE", true)).toEqual({ badge: "FREE", refusal: null });
    expect(searchRowTier("PREMIUM", "PREMIUM", true).refusal).toBeNull();
    expect(searchRowTier("FREE", "FREE", true).refusal).toBeNull();
    for (const t of TIERS)
      expect(searchRowTier("VIP", t, true)).toEqual({ badge: t, refusal: null });
  });

  it("an unknown tier draws no badge and refuses nothing: unknown is not FREE", () => {
    // MUTATION: null read as FREE — a Premium account found while unreadable is refused to a Free searcher
    // (and a Free account shown to a Premium one). The server's TIER_GATE still covers it.
    for (const mine of TIERS) {
      expect(searchRowTier(mine, null, true)).toEqual({ badge: null, refusal: null });
      expect(searchRowTier(mine, undefined, true)).toEqual({ badge: null, refusal: null });
    }
  });

  it("this account's own tier not resolved yet refuses nothing, and still draws the badge", () => {
    expect(searchRowTier(null, "VIP", true)).toEqual({ badge: "VIP", refusal: null });
  });

  it("a list of accepted friends (group add-member) is never refused: adding is not initiating", () => {
    expect(searchRowTier("FREE", "VIP", false)).toEqual({ badge: "VIP", refusal: null });
  });

  it("the search panel reads the search's tier from the lookup answer and the friends' from user.tiers, never one for the other", () => {
    const src = read("src", "features", "friends", "components", "UserSearchPanel.tsx");
    expect(src).toContain("lookupTiers.get(item.user_id)");
    expect(src).toContain("userTiers.get(item.user_id)");
    // user.tiers is asked for friends only: a stranger is outside the relation it answers for.
    expect(src).toMatch(/!active \|\| !friendsOnly \|\| users\.length === 0/);
    // The rule is applied through the one helper, not by a second copy in the panel.
    expect(src).not.toContain("canSendContactRequestTo");
  });
});
