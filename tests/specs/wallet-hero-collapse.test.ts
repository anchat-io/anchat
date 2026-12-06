/**
 * The chain page's hero collapses into the bar over a fixed
 * distance, the compact balance (inside its PrivacyShield) appears at the end,
 * and Send / Receive stay pinned under the bar.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  HERO_COLLAPSE_DISTANCE,
  compactOpacity,
  heroCollapsed,
  heroOpacity,
  heroProgress,
  pinTranslate,
} from "@/features/wallet/heroCollapse";

it("progress runs 0 → 1 over the distance, from the offset at rest", () => {
  expect(heroProgress(-100, -100)).toBe(0);
  expect(heroProgress(-200, -100)).toBe(0); // a pull to refresh
  expect(heroProgress(-100 + HERO_COLLAPSE_DISTANCE / 2, -100)).toBeCloseTo(0.5);
  expect(heroProgress(1000, -100)).toBe(1);
});

it("the hero fades out and the compact balance in, never both at full", () => {
  expect(heroOpacity(0)).toBe(1);
  expect(heroOpacity(1)).toBe(0);
  expect(compactOpacity(0.5)).toBe(0);
  expect(compactOpacity(1)).toBe(1);
});

it("the actions row pins at the bar and not before", () => {
  // Laid out at 300, bar at 100: free until the page has scrolled 200.
  expect(pinTranslate(150, 300, 100)).toBe(0);
  expect(pinTranslate(260, 300, 100)).toBe(60);
  // Not measured yet: never moved.
  expect(pinTranslate(500, 0, 100)).toBe(0);
});

it("the screen wires it: Animated.ScrollView, the title panel shared", () => {
  const src = readFileSync(
    join(__dirname, "../../src/features/wallet/screens/ChainDetailScreen.tsx"),
    "utf8",
  );
  expect(src).toContain("<Animated.ScrollView");
  expect(src).toContain("onScroll={scroll.onScroll}");
  // The bar's title is the shared panel (the friend's), not a second compact balance.
  expect(src).toContain("<ProfileTitlePanel");
  expect(src).toContain("useProfileScroll(iconRange, restOffset)");
  expect(src).not.toContain("local.compact");
  // MUTATION: the chip drawn with an unknown change (a lone dash).
  expect(src).toContain("showChangeChip(");
  // The kept pieces.
  expect(src).toContain("inset={0}");
  expect(src).toContain("<PricesPausedNotice pausedUntil={pricesPausedUntil}");
  expect(src).toContain("<RelayPausedNotice");
  // The copy pill confirms with a toast.
  expect(src).toContain('showToast("Address copied")');
  // NFT filters kept: hidden, shown, spam; and the pending send.
  expect(src).toContain('if (pref === "hidden") return false;');
  expect(src).toContain("return !isSpamNft(n);");
  expect(src).toContain("nftPendingKey(nft.chain, nft.contractAddress, nft.tokenId)");
  // A collection of several opens the grid sheet; one shows directly.
  expect(src).toContain("coll.items.length > 1 ?");
  expect(src).toContain("<NftCollectionSheet");
  // The hero takes no touch once collapsed; the bar's balance takes the reveal tap.
  expect(src).toContain('pointerEvents={collapsed ? "none" : "auto"}');
});

it("collapsed means the hero has faded out", () => {
  expect(heroCollapsed(0.5)).toBe(false);
  expect(heroCollapsed(1)).toBe(true);
});

describe("NFT counts and the sending dim", () => {
  const read = (rel: string) =>
    readFileSync(join(__dirname, "../../src/features/wallet", rel), "utf8");
  const src = read("screens/ChainDetailScreen.tsx");

  it("every NFT count stays inside its PrivacyShield", () => {
    // MUTATION: the summary or the stack's badge drawn bare.
    expect(src).toMatch(/<PrivacyShield kind="text">\s*<Text[^>]*>\s*\{` · \$\{nftSummary\}`\}/);
    expect(src).toMatch(
      /<PrivacyShield kind="text">\s*<Text style=\{local\.stackCountText\}>\{collection\.items\.length\}/,
    );
    expect(src).not.toContain("NFTs{nftSummary");
  });

  it("a sending NFT is dimmed once, by the disabled press, never by a second opacity", () => {
    // MUTATION: `opacity: sending ? 0.45 : 1` beside `disabled={sending}` — 0.45 × 0.4.
    for (const rel of ["screens/ChainDetailScreen.tsx", "components/NftCollectionSheet.tsx"]) {
      const text = read(rel);
      expect(text).not.toMatch(/opacity:\s*sending \?/);
      expect(text).toContain("disabled={sending}");
    }
  });
});
