/**
 * Spam filter for tokens + NFTs.
 *
 * Heuristics based on common scam patterns on Solana/EVM:
 *   • URLs in the name or symbol (visit my.site, http://…)
 *   • "airdrop/claim/reward/free/bonus" keywords
 *   • Pure-emoji or name-less assets with no metadata
 *   • Untracked tokens (no price, no USD value) are also filtered.
 */

// Words that almost never appear in legitimate token/NFT names but are the
// backbone of scam-drop naming. Match is case-insensitive.
const SPAM_KEYWORDS = [
  "claim",
  "airdrop",
  "airdrp",
  "visit",
  "rewards",
  "reward",
  "bonus",
  "free$",
  "www.",
  "t.me/",
  "telegra",
  ".xyz",
  ".site",
  ".online",
  ".store",
  ".shop",
  ".net",
  ".info",
  ".live",
  ".click",
  ".fun/",
  ".pw",
  "eligible",
  "winner",
  "giveaway",
];
// Urls anywhere in the text
const URL_RE =
  /\bhttps?:\/\/|\bwww\.|\b[a-z0-9-]+\.(com|org|io|xyz|site|online|shop|click|live|info|net|pw|app|fun|gift)\b/i;

function looksLikeSpamText(...parts: Array<string | undefined | null>): boolean {
  const text = parts.filter(Boolean).join(" ").toLowerCase();
  if (!text) return true;
  if (URL_RE.test(text)) return true;
  return SPAM_KEYWORDS.some(kw => text.includes(kw));
}

interface TokenLike {
  symbol: string;
  name: string;
  isNative: boolean;
  verified?: boolean;
  usdValue: number | null;
  priceUsd?: number | null;
  /** Null when the token's decimals are unknown: there is no amount to weigh. */
  balance: string | null;
}

/**
 * Decide whether a token should be hidden as likely spam.
 * Natives + verified are NEVER filtered.
 */
export function isSpamToken(t: TokenLike): boolean {
  if (t.isNative) return false;
  if (t.verified) return false;
  // Spammy name/symbol pattern
  if (looksLikeSpamText(t.name, t.symbol)) return true;
  // No price signal at all → likely dust/airdrop. Keep if user has meaningful balance anyway.
  const hasPrice = (t.usdValue != null && t.usdValue > 0) || (t.priceUsd != null && t.priceUsd > 0);
  const bal = t.balance == null ? NaN : parseFloat(t.balance);
  if (!hasPrice && (isNaN(bal) || bal < 1)) return true;
  return false;
}

interface NftLike {
  name?: string | null;
  description?: string | null;
  collectionName?: string | null;
  imageUri?: string | null;
}

/** Which NFT field a spam rule matched in ("joined": only the fields read together). */
type NftSpamField = "name" | "description" | "collectionName" | "joined";

/**
 * Which rule hides an NFT as likely spam, or null when none does (diagnostics,
 * The wallet logs the rule for each hidden NFT). The verdict is exactly
 * {@link isSpamNft}'s, which is defined by this.
 */
export type NftSpamRule =
  | { rule: "no_text" }
  | { rule: "url"; field: NftSpamField }
  | { rule: "keyword"; keyword: string; field: NftSpamField }
  | { rule: "no_name_no_image" };

function textOf(...parts: Array<string | undefined | null>): string {
  return parts.filter(Boolean).join(" ").toLowerCase();
}

export function nftSpamRule(n: NftLike): NftSpamRule | null {
  const fields: [NftSpamField, string | null | undefined][] = [
    ["name", n.name],
    ["description", n.description],
    ["collectionName", n.collectionName],
  ];
  const text = textOf(n.name, n.description, n.collectionName);
  if (!text) return { rule: "no_text" };
  if (URL_RE.test(text)) {
    const hit = fields.find(([, v]) => !!v && URL_RE.test(v.toLowerCase()));
    return { rule: "url", field: hit ? hit[0] : "joined" };
  }
  const keyword = SPAM_KEYWORDS.find(kw => text.includes(kw));
  if (keyword) {
    const hit = fields.find(([, v]) => !!v && v.toLowerCase().includes(keyword));
    return { rule: "keyword", keyword, field: hit ? hit[0] : "joined" };
  }
  // Completely metadata-less items (no name, no image) are almost always spam drops.
  if (!n.name && !n.imageUri) return { rule: "no_name_no_image" };
  return null;
}

/**
 * Decide whether an NFT should be hidden as likely spam.
 */
export function isSpamNft(n: NftLike): boolean {
  return nftSpamRule(n) !== null;
}
