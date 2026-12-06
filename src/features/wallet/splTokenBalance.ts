/**
 * One SPL token holding as the wallet lists it (the Solana half).
 *
 * Same rule as the EVM path (evmTokenBalance.ts): the balance is stated from the
 * raw integer and the decimals with `formatTokenAmount`, and a token whose
 * decimals the network did not give keeps them unknown — `decimals: null`,
 * `balance: null`, `usdValue: null` — instead of being read at 0 (which showed a
 * 9-decimal token's raw units as whole tokens). Such a token cannot be sent from
 * the app; the send sheet says why.
 *
 * Pure — tested in tests/specs/spl-token-balance.test.ts.
 */
import { formatTokenAmount } from "./sendAmount";
import type { TokenBalance } from "./hooks/useWalletBalance";

/** What Helius DAS `getAssetsByOwner` gives for one asset (the fields read here). */
export interface HeliusAsset {
  id: string;
  content?: {
    metadata?: { name?: string; symbol?: string; token_standard?: string };
    links?: { image?: string };
    files?: { uri?: string; cdn_uri?: string }[];
  };
  token_info?: {
    balance?: number;
    decimals?: number;
    symbol?: string;
    price_info?: {
      price_per_token?: number;
      total_price?: number;
      currency?: string;
    };
  };
  interface?: string;
  /** Helius verification flag */
  authorities?: { address?: string; scopes?: string[] }[];
}

/** A listed SPL token, with the mint and amount the price pass reads. */
export type SplTokenBalance = TokenBalance & { _mint: string; _humanBalance?: number };

/** The listed token for a DAS asset, or null when it is not a held fungible. */
export function splTokenFromAsset(asset: HeliusAsset): SplTokenBalance | null {
  // Accept any fungible token interface variant
  const iface = asset.interface || "";
  const isFungible =
    iface === "FungibleToken" ||
    iface === "FungibleAsset" ||
    iface === "Fungible" ||
    iface.toLowerCase().includes("fungible");
  if (!isFungible) return null;

  const tokenInfo = asset.token_info;
  if (!tokenInfo?.balance || tokenInfo.balance === 0) return null;

  // Determine if token is verified:
  // - Has price_info from Helius (Helius only provides prices for known/verified tokens)
  // - OR has proper metadata (name + symbol + image)
  const hasPrice = !!tokenInfo.price_info?.price_per_token;
  const hasMetadata = !!(asset.content?.metadata?.name && asset.content?.metadata?.symbol);
  const hasImage = !!(asset.content?.links?.image || asset.content?.files?.[0]?.cdn_uri);
  const isVerified = hasPrice || (hasMetadata && hasImage);

  // Decimals the network did not give stay unknown: never read at 0.
  const decimals = typeof tokenInfo.decimals === "number" ? tokenInfo.decimals : null;
  const balanceRaw = BigInt(tokenInfo.balance).toString();
  const humanBalance = decimals === null ? undefined : tokenInfo.balance / Math.pow(10, decimals);

  const symbol = tokenInfo.symbol || asset.content?.metadata?.symbol || "???";
  const name = asset.content?.metadata?.name || symbol;
  const iconUrl =
    asset.content?.links?.image ||
    asset.content?.files?.[0]?.cdn_uri ||
    asset.content?.files?.[0]?.uri ||
    null;

  // USD value from Helius price_info — only for a balance whose scale is known.
  const pricePerToken = tokenInfo.price_info?.price_per_token ?? null;
  const usdValue =
    humanBalance === undefined
      ? null
      : (tokenInfo.price_info?.total_price ??
        (pricePerToken != null ? humanBalance * pricePerToken : null));

  return {
    symbol,
    name,
    // From the raw integer and the decimals, the one formatter: a pattern that
    // trimmed "trailing zeros" turned a 0-decimal 100 into "1".
    balance: decimals === null ? null : formatTokenAmount(balanceRaw, decimals),
    balanceRaw,
    usdValue,
    priceUsd: pricePerToken,
    iconUrl,
    isNative: false,
    verified: isVerified,
    contractAddress: asset.id,
    decimals,
    _mint: asset.id,
    _humanBalance: humanBalance,
  };
}

/** One entry of `getTokenAccountsByOwner` (jsonParsed): `parsed.info`. */
export interface ParsedTokenAccountInfo {
  mint?: string;
  tokenAmount?: {
    amount?: string;
    decimals?: number;
    uiAmount?: number | null;
    uiAmountString?: string;
  };
}

/** The fallback listing's token (no metadata, no icon), or null for a zero account. */
export function splTokenFromAccount(info: ParsedTokenAccountInfo): TokenBalance | null {
  const amount = info.tokenAmount;
  if (!amount || amount.uiAmount === 0) return null;
  if (typeof amount.amount !== "string" || !/^\d+$/.test(amount.amount)) {
    throw new Error(`token account of ${info.mint ?? "?"} has no raw amount`);
  }

  const mint = info.mint || "unknown";
  const decimals = typeof amount.decimals === "number" ? amount.decimals : null;
  return {
    symbol: mint.slice(0, 4) + "...",
    name: `SPL Token (${mint.slice(0, 6)}...)`,
    balance: decimals === null ? null : formatTokenAmount(amount.amount, decimals),
    balanceRaw: amount.amount,
    usdValue: null,
    iconUrl: null,
    isNative: false,
    verified: false,
    contractAddress: mint,
    decimals,
  };
}
