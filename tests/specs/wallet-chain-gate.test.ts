/**
 * Free has the Solana wallet; Premium and VIP unlock Ethereum, Base
 * and Bitcoin. ONE rule (`canUseWalletChain`), the table written out here
 * independently of the implementation, and the upgrade modal's words.
 */
import { canUseWalletChain, type WalletChain } from "@/features/subscription/gates";
import * as gates from "@/features/subscription/gates";
import { copyFor } from "@/features/subscription/components/upgradeCopy";
import type { Tier } from "@/features/subscription/types";

const CHAINS: WalletChain[] = ["solana", "ethereum", "base", "bitcoin"];
const TIERS: Tier[] = ["FREE", "PREMIUM", "VIP"];

const TABLE: Record<Tier, Record<WalletChain, boolean>> = {
  FREE: { solana: true, ethereum: false, base: false, bitcoin: false },
  PREMIUM: { solana: true, ethereum: true, base: true, bitcoin: true },
  VIP: { solana: true, ethereum: true, base: true, bitcoin: true },
};

describe("canUseWalletChain", () => {
  it.each(TIERS.flatMap(t => CHAINS.map(c => [t, c] as const)))("%s x %s", (tier, chain) => {
    // MUTATION: Solana gated like the others, or a paid chain open to Free.
    expect(canUseWalletChain(tier, chain)).toBe(TABLE[tier][chain]);
  });

  it("canUseWallet (the whole-wallet lock) is gone", () => {
    expect((gates as Record<string, unknown>).canUseWallet).toBeUndefined();
  });

  it("Wallet Cloak is unchanged: Premium and VIP only", () => {
    expect(TIERS.map(gates.canUseWalletCloak)).toEqual([false, true, true]);
  });
});

describe("the wallet-chains upgrade modal", () => {
  it("says what is free, what unlocks, and what happens when the plan ends", () => {
    const c = copyFor("wallet-chains", "FREE", "PREMIUM");
    expect(c.title).toBe("Unlock more wallets");
    expect(c.cta).toBe("View plans");
    expect(c.body).toContain("Your Solana wallet is free.");
    expect(c.body).toContain("Premium and VIP also unlock Ethereum, Base and Bitcoin.");
    // MUTATION: the lapse sentence dropped.
    expect(c.body).toContain("the funds stay on their chains under your recovery phrase");
  });
});
