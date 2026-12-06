/**
 * Which wallet chains are open to the signed-in account right now, and which the
 * Wallet screen draws as locked rows.
 *
 * The rule itself is `canUseWalletChain` (Solana always, Ethereum/Base/Bitcoin on
 * Premium and VIP). This adds the two facts around it that the screen must not
 * confuse with "Free":
 *
 *  - the tier may be UNKNOWN (still resolving; `useSubscription` reads "FREE" as a
 *    placeholder): nothing is fetched for a paid chain and nothing is drawn locked,
 *    so a Premium account never sees a lock flash;
 *  - the server may have refused a read for this tier (rpc-evm TIER_GATE) while this
 *    phone's rows still say a paid tier: the chain is locked for as long as the tier
 *    stays what it was when the server refused, and opens again the moment it changes.
 *
 * It also holds three rules that sit beside the lock and must not be confused with it:
 *
 *  - the upgrade modal opens ONLY on the person's tap on a locked row
 *    ({@link modalOpensOn}); a server refusal, a focus, a refresh or a warm lock the
 *    rows silently;
 *  - a person may hide a chain (a chain-level preference in the visibility store,
 *    one representation beside the per-token ones): a hidden chain draws no locked
 *    row, and stays hidden after an upgrade until the person shows it again;
 *  - Manage tokens lists the chains that are locked or hidden ({@link manageableChains}),
 *    so a hidden chain can always be shown again.
 *
 * Pure — tested in tests/specs/wallet-chain-lock.test.ts.
 */

import { canUseWalletChain, type WalletChain } from "@/features/subscription/gates";
import type { Tier } from "@/features/subscription/types";

/** The chains' names, where a row or a switch draws one. */
export const CHAIN_LABEL: Record<WalletChain, string> = {
  solana: "Solana",
  ethereum: "Ethereum",
  base: "Base",
  bitcoin: "Bitcoin",
};

/** The chains a paid tier adds, in the order the screen lists them. */
const PAID_CHAINS: readonly WalletChain[] = ["ethereum", "base", "bitcoin"];

export interface ChainLockView {
  tier: Tier;
  /** Whether `tier` is the account's resolved tier (`useSubscription().tierKnown`). */
  tierKnown: boolean;
  /** The tier the server refused a wallet read for, or null. */
  serverRefusedTier: Tier | null;
}

/** May the chain be read and drawn? */
export function walletChainOpen(chain: WalletChain, view: ChainLockView): boolean {
  if (chain === "solana") return true;
  if (!view.tierKnown) return false;
  if (view.serverRefusedTier === view.tier) return false;
  return canUseWalletChain(view.tier, chain);
}

/** The chains drawn as locked rows: only once the tier is known, never while it resolves. */
export function lockedWalletChains(view: ChainLockView): WalletChain[] {
  if (!view.tierKnown) return [];
  return PAID_CHAINS.filter(c => !walletChainOpen(c, view));
}

/** What a person's preference about a chain says; absent means "shown". */
export type ChainPref = "shown" | "hidden";
export type ChainPrefs = Partial<Record<WalletChain, ChainPref>>;

/** The things that happen to the Wallet screen about a locked chain. */
export type ChainLockTrigger = "row-tap" | "server-refusal" | "focus" | "refresh" | "warm";

/**
 * Whether the upgrade modal opens. Only the person's own tap on a locked row asks
 * for it: the modal popped up on every return to the Wallet while the server's
 * TIER_GATE was re-read, and a modal nobody asked for is a modal the person learns
 * to dismiss without reading.
 */
export function modalOpensOn(trigger: ChainLockTrigger): boolean {
  return trigger === "row-tap";
}

export function chainHidden(prefs: ChainPrefs, chain: WalletChain): boolean {
  return prefs[chain] === "hidden";
}

/** The locked rows the Wallet draws: the locked chains the person has not hidden. */
export function visibleLockedChains(
  locked: readonly WalletChain[],
  prefs: ChainPrefs,
): WalletChain[] {
  return locked.filter(c => !chainHidden(prefs, c));
}

/**
 * The chains Manage tokens offers a chain switch for: the locked ones and the ones
 * the person hid (a chain hidden while locked is still hidden once it opens, and
 * this is where it is shown again).
 */
export function manageableChains(locked: readonly WalletChain[], prefs: ChainPrefs): WalletChain[] {
  return PAID_CHAINS.filter(c => locked.includes(c) || chainHidden(prefs, c));
}

/** The wallet chain a balance row belongs to (`TokenBalance.chain`; absent is Solana). */
export function walletChainOfBalance(
  chain: "sol" | "evm" | "base" | "btc" | undefined,
): WalletChain {
  if (chain === "evm") return "ethereum";
  if (chain === "base") return "base";
  if (chain === "btc") return "bitcoin";
  return "solana";
}
