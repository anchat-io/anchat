/**
 * Block explorer for a transaction, derived from the chain we are on.
 *
 * The wallet SDK also hands back an `explorerUrl`, but this app does not control
 * which host that points at, so naming it meant sniffing the string — and an
 * unrecognised host got mislabelled (a Solana transfer once offered "View on
 * Etherscan"). We know the chain for certain at every call site, and the activity
 * list already pins one explorer per chain, so deriving both the URL and the label
 * from the chain is exact and keeps the send flows consistent with Activity:
 *
 *   Solana   → solscan.io       (useSolanaActivity)
 *   Base     → basescan.org     (useEvmActivity)
 *   Ethereum → etherscan.io     (useEvmActivity)
 *   Bitcoin  → mempool.space    (useBtcActivity)
 *
 * An unknown chain returns null so the caller shows no explorer button at all,
 * rather than a button that lies about where it goes.
 */

type ExplorerChain = "solana" | "bitcoin" | "ethereum" | "base" | number | null | undefined;

interface ExplorerLink {
  url: string;
  label: string;
}

export function explorerFor(chain: ExplorerChain, txHash: string): ExplorerLink | null {
  if (!txHash) return null;

  if (chain === "solana") {
    return { url: `https://solscan.io/tx/${txHash}`, label: "View on Solscan" };
  }
  if (chain === "bitcoin") {
    return { url: `https://mempool.space/tx/${txHash}`, label: "View on Mempool" };
  }
  // EVM chains are addressed by string in the send flow and by numeric chainId in
  // the NFT flow — accept both spellings of the same chain.
  if (chain === "base" || chain === 8453) {
    return { url: `https://basescan.org/tx/${txHash}`, label: "View on BaseScan" };
  }
  if (chain === "ethereum" || chain === 1) {
    return { url: `https://etherscan.io/tx/${txHash}`, label: "View on Etherscan" };
  }

  return null;
}
