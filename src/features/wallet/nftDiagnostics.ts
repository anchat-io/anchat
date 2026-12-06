/**
 * What the wallet says about its NFT list: enough
 * to tell on a phone why an NFT the chain holds is not drawn. Asset ids and token
 * ids only, never an owner's address.
 *
 *  - `wallet.nfts_chain_read`  one per chain read: ok | locked | paused | error,
 *    the upstream's item count, the mapped count, every dropped item (its
 *    interface and the mapper's reason) and the mapped asset ids;
 *  - `wallet.nfts_chain_shown` when what a chain draws changes: live or cache,
 *    with both sizes;
 *  - `wallet.nft_hidden`       each NFT the chain screen does not draw: the
 *    person's preference or the spam rule that matched;
 *  - `wallet.nfts_fungible_candidate` (cause B, a semi-fungible / Token-2022 NFT
 *    classed fungible by DAS): each zero-decimal fungible-classed asset the
 *    BALANCE read saw, with its interface, decimals and supply and whether the
 *    last NFT read listed it.
 */
import { logger } from "@/infrastructure/logger";
import type { NftRead } from "./rpc/walletRpc";
import type { NftChain, NftChainView, NftReadOutcome } from "./nftChains";
import type { NftSpamRule } from "./utils/spamFilter";

/** The asset ids the last Solana NFT read listed (diagnostics only, never a source of the list). */
let lastSolanaNftIds: ReadonlySet<string> | null = null;

export function logNftChainRead(
  chain: NftChain,
  outcome: NftReadOutcome,
  read: NftRead | null,
): void {
  if (chain === "solana" && read) lastSolanaNftIds = new Set(read.nfts.map(n => n.contractAddress));
  logger.info("wallet.nfts_chain_read", {
    chain,
    outcome: outcome.kind,
    raw_count: read ? read.raw : null,
    mapped_count: read ? read.nfts.length : null,
    dropped: read
      ? read.dropped.map(d => ({
          id: d.id,
          interface: d.interface,
          reason: d.reason,
          decimals: d.decimals,
          supply: d.supply,
        }))
      : null,
    ids: read
      ? read.nfts.map(n => (n.tokenId ? `${n.contractAddress}:${n.tokenId}` : n.contractAddress))
      : null,
    error:
      outcome.kind === "error" || outcome.kind === "paused"
        ? outcome.error instanceof Error
          ? `${outcome.error.name}: ${outcome.error.message}`
          : String(outcome.error)
        : null,
  });
}

export function logNftChainShown(
  chain: NftChain,
  view: NftChainView,
  sizes: { live: number | null; cached: number | null },
): void {
  logger.debug("wallet.nfts_chain_shown", {
    chain,
    phase: view.phase,
    source: view.source,
    shown_count: view.shown.length,
    live_count: sizes.live,
    cache_count: sizes.cached,
  });
}

export function logHiddenNft(
  id: string,
  verdict: { by: "pref" } | { by: "spam"; rule: NftSpamRule },
): void {
  logger.debug("wallet.nft_hidden", {
    id,
    by: verdict.by,
    ...(verdict.by === "spam" ? { rule: verdict.rule } : {}),
  });
}

/** The fields of a DAS asset this reads (a subset of what the balance read gets). */
interface DasAssetFacts {
  id: string;
  interface?: string;
  content?: { metadata?: { token_standard?: string } };
  token_info?: { decimals?: number; supply?: number; balance?: number };
}

/**
 * Cause B: an NFT DAS classes fungible (a Token-2022 / semi-fungible mint with
 * decimals 0) is left out of the NFT read by `showFungible: false` and lands in
 * the balance read instead. Each such zero-decimal fungible-classed asset is
 * named, with whether the last NFT read had it.
 */
export function logFungibleNftCandidates(items: readonly DasAssetFacts[]): void {
  for (const a of items) {
    const iface = (a.interface || "").toLowerCase();
    if (!iface.includes("fungible")) continue;
    if (a.token_info?.decimals !== 0) continue;
    logger.info("wallet.nfts_fungible_candidate", {
      id: a.id,
      interface: a.interface ?? null,
      token_standard: a.content?.metadata?.token_standard ?? null,
      decimals: a.token_info.decimals,
      supply: typeof a.token_info.supply === "number" ? a.token_info.supply : null,
      balance: typeof a.token_info.balance === "number" ? a.token_info.balance : null,
      in_nft_read: lastSolanaNftIds === null ? null : lastSolanaNftIds.has(a.id),
    });
  }
}
