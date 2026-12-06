/**
 * One ERC-20 holding as the wallet lists it.
 *
 * The balance is stated from the raw integer the chain holds and the token's
 * decimals — `formatTokenAmount`, the digits `shareOfBalance` also works with — so
 * a 0-decimal token's 100 is "100" (a "trim the trailing zeros" pattern made it
 * "1", and Max sent that). A token whose decimals the network did not give keeps
 * them unknown: `decimals: null`, `balance: null`, `usdValue: null`. It is never
 * read at an assumed 18 — the wallet SDK refuses to guess too
 * (TOKEN_METADATA_UNAVAILABLE) — and the send sheet offers nothing to send.
 *
 * Pure — tested in tests/specs/evm-token-balance.test.ts.
 */
import { EVM_TOKENS } from "./config/tokenList";
import { formatTokenAmount } from "./sendAmount";
import { isSpamToken } from "./utils/spamFilter";
import type { TokenBalance } from "./hooks/useWalletBalance";

/** What the Alchemy Data API gives for one holding (the fields read here). */
export interface EvmHolding {
  tokenBalance: string; // hex
  tokenMetadata?: {
    symbol?: string | null;
    decimals?: number | null;
    name?: string | null;
    logo?: string | null;
  } | null;
  tokenPrices?: { currency?: string; value?: string }[] | null;
}

// Alchemy's token logo is the CoinMarketCap 64x64 image
// (static.alchemyapi.io/images/assets/<cmcId>.png). Upgrade it to the CMC
// 128x128 of the same id for a sharper icon (≈3.5× the pixels). Non-Alchemy
// logos pass through unchanged; a missing CMC image falls back at render.
function upgradeTokenLogo(logo: string | null | undefined): string | null {
  if (!logo) return null;
  const m = logo.match(/static\.alchemyapi\.io\/images\/assets\/(\d+)\.png/i);
  return m ? `https://s2.coinmarketcap.com/static/img/coins/128x128/${m[1]}.png` : logo;
}

/** The listed token, or null for one that is held at zero or is spam. */
export function evmTokenBalance(
  t: EvmHolding,
  tokenAddress: string,
  chainId: number,
): TokenBalance | null {
  const rawBal = BigInt(t.tokenBalance || "0x0");
  if (rawBal === 0n) return null; // skip zero ERC-20 balances

  const meta = t.tokenMetadata;
  const priceStr = t.tokenPrices?.find(p => p.currency === "usd")?.value;
  const priceUsd = priceStr ? parseFloat(priceStr) : null;
  const hasPrice = priceUsd != null && Number.isFinite(priceUsd);

  const decimals = typeof meta?.decimals === "number" ? meta.decimals : null;
  const symbol = meta?.symbol || "";
  const name = meta?.name || symbol || "Unknown Token";
  const human = decimals === null ? null : Number(rawBal) / Math.pow(10, decimals);
  if (human === 0) return null;

  // Curated override gives the canonical name/icon for well-known tokens.
  const curated = EVM_TOKENS.find(
    c => c.addresses[chainId]?.toLowerCase() === tokenAddress.toLowerCase(),
  );

  const token: TokenBalance = {
    symbol: curated?.symbol || symbol || "?",
    name: curated?.name || name,
    balance: decimals === null ? null : formatTokenAmount(rawBal.toString(), decimals),
    balanceRaw: rawBal.toString(),
    usdValue: hasPrice && human !== null ? human * priceUsd! : null,
    priceUsd: hasPrice ? priceUsd! : undefined,
    iconUrl: curated?.iconUrl || upgradeTokenLogo(meta?.logo) || null,
    isNative: false,
    verified: hasPrice,
    contractAddress: tokenAddress,
    decimals,
  };

  // One complete spam decision: keeps verified (priced) tokens, drops scam-text
  // names and no-price dust (<1 balance). ANYONE etc. (priced) pass; a clean
  // unpriced token with a real balance shows as unverified.
  return isSpamToken(token) ? null : token;
}
