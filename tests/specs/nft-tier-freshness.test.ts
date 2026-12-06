/**
 * The tier an NFT grant gives is bounded in time. The server stores
 * when a chain read proved the grant (`users.preferences.nft_verified_at`, beside
 * `nft_collection_type`), and the grant counts only while that proof is younger
 * than 8 days — on the server (`oh.NftTierAt`, serverless/oramahost/nftgrant.go,
 * the NFT input of every tier read) and on the device (`getNftCollectionType`,
 * src/features/subscription/tier.ts). `nft-tier-sweep` proves every holder again
 * daily (an hourly cron over the holders whose proof is older than 20 h).
 *
 * Held here: the two bounds are one number; no other reader decides from the
 * grant's keys (the rule is not copied); the device's rule at its boundary; the
 * sweep's trigger and its internal function.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import {
  getNftCollectionType,
  getUserTier,
  NFT_VERIFIED_FOR_MS,
} from "@/features/subscription/tier";

const ROOT = join(__dirname, "..", "..");

function walk(dir: string, exts: RegExp): string[] {
  return readdirSync(dir).flatMap(name => {
    if (name === "node_modules" || name === "_generated" || name.startsWith(".")) return [];
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return walk(path, exts);
    return exts.test(name) ? [path] : [];
  });
}

function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

describe("the server's bound and the device's are one number", () => {
  it("oh.NftVerifiedForMs equals NFT_VERIFIED_FOR_MS", () => {
    const m = /const NftVerifiedForMs = ([\d\s*]+)\n/.exec(
      read("serverless/oramahost/nftgrant.go"),
    );
    expect(m).not.toBeNull();
    const goMs = m![1]
      .split("*")
      .map(s => Number(s.trim()))
      .reduce((a, b) => a * b, 1);
    // MUTATION: one side moved to 7 days — the phone shows VIP the server refuses.
    expect(goMs).toBe(NFT_VERIFIED_FOR_MS);
    expect(NFT_VERIFIED_FOR_MS).toBe(8 * 86_400_000);
  });
});

describe("no reader copies the rule", () => {
  it("on the server, only nftgrant.go reads the grant's keys (the sweep orders by the proof time)", () => {
    const readers = walk(join(ROOT, "serverless"), /\.go$/)
      .filter(p => !p.endsWith("_test.go"))
      .filter(p => /nft_collection_type|nft_verified_at/.test(code(readFileSync(p, "utf8"))))
      .map(p => relative(join(ROOT, "serverless"), p))
      .sort();
    // MUTATION: a tier read that parses nft_collection_type itself — a grant
    // whose proof ran out still counts there.
    expect(readers).toEqual(["nft-tier-sweep/function.go", "oramahost/nftgrant.go"]);
  });

  it("on the device, only tier.ts reads the proof time", () => {
    const readers = walk(join(ROOT, "src"), /\.(ts|tsx)$/)
      .filter(p => /nft_verified_at/.test(code(readFileSync(p, "utf8"))))
      .map(p => relative(ROOT, p));
    expect(readers).toEqual(["src/features/subscription/tier.ts"]);
  });

  it("every server tier read asks nftTier (NftTierAt now)", () => {
    const rpc = code(read("serverless/oramahost/rpc.go"));
    // ResolveTier, ResolveTierStrict, ResolveTiersStrict, ResolveTiersForUsers.
    expect((rpc.match(/nftTier\(/g) ?? []).length).toBe(4);
  });
});

describe("the device counts a grant 8 days from its proof", () => {
  const now = Date.UTC(2026, 10, 23, 12);
  const prefs = (extra: Record<string, unknown>) => ({
    preferences: JSON.stringify({ nft_collection_type: "100", ...extra }),
  });

  it("counts a fresh proof, not one 8 days old, and never one without a proof time", () => {
    expect(getNftCollectionType(prefs({ nft_verified_at: now }), now)).toBe("100");
    expect(
      getNftCollectionType(prefs({ nft_verified_at: now - NFT_VERIFIED_FOR_MS + 1 }), now),
    ).toBe("100");
    // MUTATION: `>` for `>=` — the phone outlives the server's bound by a tick.
    expect(
      getNftCollectionType(prefs({ nft_verified_at: now - NFT_VERIFIED_FOR_MS }), now),
    ).toBeNull();
    // MUTATION: a missing proof read as fresh — a grant written before the bound counts for ever.
    expect(getNftCollectionType(prefs({}), now)).toBeNull();
    expect(getNftCollectionType(prefs({ nft_verified_at: String(now) }), now)).toBeNull();
  });

  it("the tier rule applies it", () => {
    const fresh = prefs({ nft_verified_at: Date.now() });
    const stale = prefs({ nft_verified_at: Date.now() - NFT_VERIFIED_FOR_MS });
    expect(getUserTier(fresh, null, null)).toBe("VIP");
    expect(getUserTier(stale, null, null)).toBe("FREE");
  });
});

describe("the sweep runs on the server's schedule", () => {
  it("is an internal function with an hourly cron in the manifest", () => {
    const triggers = JSON.parse(read("serverless/triggers.json")) as Record<string, string[]>;
    expect(triggers["nft-tier-sweep"]).toEqual(["cron:50 * * * *"]);
    const yaml = read("serverless/nft-tier-sweep/function.yaml");
    expect(yaml).toMatch(/^internal: true$/m);
    expect(yaml).not.toMatch(/invocable_by/);
  });
});
