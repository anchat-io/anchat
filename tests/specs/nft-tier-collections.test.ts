/**
 * The NFT collections that grant a tier are the secret
 * NFT_TIER_COLLECTIONS, never code; the tier is decided on the server alone
 * (nft-reconcile, from the chain, for the account's sign-in wallet); and no
 * text in the app says that an NFT unlocks or grants anything (App Store 3.1.1).
 *
 * The old DeBros collection addresses are named here by their SHA-256 only, so
 * this spec does not itself carry the addresses it forbids.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(__dirname, "..", "..");

// sha256 of the two retired DeBros collection addresses (team, member).
const RETIRED_COLLECTION_DIGESTS = new Set([
  "240cce9fa0934df06e176e143eabeddbb91c44c79d38af64ee69558dfba24e8b",
  "7933ae3640bf559be2ec0a01a246d8a741ea0ca013e8a3bdac36f3d13ce3c3ed",
]);

function walk(dir: string, exts: RegExp): string[] {
  return readdirSync(dir).flatMap(name => {
    if (name === "node_modules" || name === "_generated" || name.startsWith(".")) return [];
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return walk(path, exts);
    return exts.test(name) ? [path] : [];
  });
}

const CODE = /\.(ts|tsx|js|mjs|cjs|go|json|yaml|yml|sql)$/;
const scanned = ["src", "serverless", "scripts"].flatMap(d => walk(join(ROOT, d), CODE));

function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

describe("no NFT tier collection is written in code", () => {
  it("no file of src/, serverless/ or scripts/ names a retired DeBros collection", () => {
    const offenders: string[] = [];
    for (const path of scanned) {
      const tokens = readFileSync(path, "utf8").match(/[1-9A-HJ-NP-Za-km-z]{32,44}/g) ?? [];
      for (const t of tokens) {
        if (RETIRED_COLLECTION_DIGESTS.has(createHash("sha256").update(t).digest("hex"))) {
          offenders.push(relative(ROOT, path));
        }
      }
    }
    // MUTATION: putting an address back into nft-reconcile's `collectionPriority`
    // or src/config/access-control.ts makes this list non-empty.
    expect(offenders).toEqual([]);
  });

  it("the client holds no list of tier collections", () => {
    const client = walk(join(ROOT, "src"), /\.(ts|tsx)$/);
    const offenders = client
      .filter(p =>
        /DEBROS_(TEAM|MEMBER)_COLLECTION|DEBROS_COLLECTION_ADDRESS|NFT_TIER_COLLECTIONS/.test(
          code(readFileSync(p, "utf8")),
        ),
      )
      .map(p => relative(ROOT, p));
    expect(offenders).toEqual([]);
  });

  it("nft-reconcile reads the collections from the secret, through the one strict reader", () => {
    const fn = code(readFileSync(join(ROOT, "serverless/nft-reconcile/function.go"), "utf8"));
    expect(fn).toContain("oh.NftTierCollections()");
    expect(fn).toContain("oh.AckNftTierCollectionsRefusal(reason)");
    const host = readFileSync(join(ROOT, "serverless/oramahost/nfttiers.go"), "utf8");
    // The literal is what secrets:sync collects the name by.
    expect(host).toContain('GetSecret("NFT_TIER_COLLECTIONS")');
  });

  it("nft-verify relays the caller's own NFTs and names no collection", () => {
    const fn = code(readFileSync(join(ROOT, "serverless/nft-verify/function.go"), "utf8"));
    // MUTATION: a collection allowlist back in the relay — the client would need it too.
    expect(fn).not.toMatch(/grouping|collections/);
    expect(fn).toContain('method != "getAssetsByOwner"');
    expect(fn).toContain("p.OwnerAddress != wallet");
  });
});

describe("the tier is the server's word, never the client's", () => {
  it("no server function but nft-reconcile and nft-tier-sweep writes users.preferences, except the vanish that clears it", () => {
    const writesPreferences = (p: string) =>
      /UPDATE users\s+SET[^`]*preferences\s*=/.test(readFileSync(p, "utf8"));
    const writers = walk(join(ROOT, "serverless"), /^function\.go$/)
      .filter(writesPreferences)
      .map(p => relative(join(ROOT, "serverless"), p).split("/")[0])
      .sort();
    // The grant's one writer is shared (oramahost/nftgrant.go, CommitNftGrant).
    const shared = walk(join(ROOT, "serverless", "oramahost"), /\.go$/)
      .filter(p => !p.endsWith("_test.go") && writesPreferences(p))
      .map(p => relative(join(ROOT, "serverless"), p));
    const callers = walk(join(ROOT, "serverless"), /^function\.go$/)
      .filter(p => /oh\.CommitNftGrant\(/.test(readFileSync(p, "utf8")))
      .map(p => relative(join(ROOT, "serverless"), p).split("/")[0])
      .sort();
    // MUTATION: a client-callable writer that takes `preferences` — a modified
    // client self-grants VIP by writing nft_collection_type.
    expect(writers).toEqual(["account-vanish"]);
    expect(shared).toEqual(["oramahost/nftgrant.go"]);
    expect(callers).toEqual(["nft-reconcile", "nft-tier-sweep"]);
  });

  it("the client asks for a reconcile; it never writes the tier itself", () => {
    const client = walk(join(ROOT, "src"), /\.(ts|tsx)$/);
    const offenders = client
      .filter(p => /nft_collection_type["']?\s*[:=]/.test(code(readFileSync(p, "utf8"))))
      .map(p => relative(ROOT, p));
    expect(offenders).toEqual([]);
  });
});

describe("no in-app text says an NFT unlocks or grants anything (App Store 3.1.1)", () => {
  // The places a tier is sold, described or shown. The wallet's own NFT screens
  // (gallery, details, send, hide) and the avatar picker show NFTs, and say
  // nothing about tiers.
  const COPY_DIRS = [
    "src/channels",
    "src/features/plans",
    "src/features/subscription",
    "src/features/notices",
    "src/features/settings",
  ];
  const userText = /(["'`])(?:(?!\1).)*\bNFTs?\b(?:(?!\1).)*\1|>[^<{}]*\bNFTs?\b[^<{}]*</g;

  it("names no NFT in the copy of plans, subscriptions, notices, settings or the paywalls", () => {
    const offenders: string[] = [];
    for (const dir of COPY_DIRS) {
      for (const path of walk(join(ROOT, dir), /\.(ts|tsx)$/)) {
        const rel = relative(ROOT, path);
        // The NFT avatar choice in Settings is about a picture, and allowed.
        const hits = (code(readFileSync(path, "utf8")).match(userText) ?? []).filter(
          h => !/Choose an NFT/.test(h),
        );
        if (hits.length) offenders.push(`${rel}: ${hits.join(" | ")}`);
      }
    }
    // MUTATION: "Real tier (subscriptions and NFT)" back on the dev tier switch.
    expect(offenders).toEqual([]);
  });
});
