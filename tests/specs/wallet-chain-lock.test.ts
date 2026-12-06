/**
 * Which chains the Wallet screen opens and which it draws as locked
 * rows (src/features/wallet/chainLock.ts). An unknown tier is not Free; the
 * server's refusal outranks this phone's rows until the tier changes.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  chainHidden,
  lockedWalletChains,
  manageableChains,
  modalOpensOn,
  visibleLockedChains,
  walletChainOfBalance,
  walletChainOpen,
  type ChainLockView,
} from "@/features/wallet/chainLock";

const view = (over: Partial<ChainLockView>): ChainLockView => ({
  tier: "FREE",
  tierKnown: true,
  serverRefusedTier: null,
  ...over,
});

describe("a Free account", () => {
  it("has Solana open and the three paid chains locked, in the screen's order", () => {
    expect(walletChainOpen("solana", view({}))).toBe(true);
    expect(lockedWalletChains(view({}))).toEqual(["ethereum", "base", "bitcoin"]);
    for (const c of ["ethereum", "base", "bitcoin"] as const) {
      expect(walletChainOpen(c, view({}))).toBe(false);
    }
  });
});

describe("a paid account", () => {
  it.each(["PREMIUM", "VIP"] as const)("%s has every chain open and none locked", tier => {
    // MUTATION: a paid chain drawn locked, or a Free chain open.
    expect(lockedWalletChains(view({ tier }))).toEqual([]);
    expect(walletChainOpen("bitcoin", view({ tier }))).toBe(true);
  });

  it("a switch of tier locks and unlocks with no other state (the live re-read)", () => {
    expect(lockedWalletChains(view({ tier: "FREE" }))).toHaveLength(3);
    expect(lockedWalletChains(view({ tier: "PREMIUM" }))).toHaveLength(0);
    expect(lockedWalletChains(view({ tier: "FREE" }))).toHaveLength(3);
  });
});

describe("an unknown tier is not Free", () => {
  it("fetches nothing for a paid chain and draws no lock; Solana stays open", () => {
    const unknown = view({ tier: "FREE", tierKnown: false });
    // MUTATION: the tierKnown test dropped — a Premium account sees a lock flash.
    expect(lockedWalletChains(unknown)).toEqual([]);
    expect(walletChainOpen("ethereum", unknown)).toBe(false);
    expect(walletChainOpen("solana", unknown)).toBe(true);
    // The tier field is a placeholder until known, whatever it holds.
    const placeholder = view({ tier: "PREMIUM", tierKnown: false });
    expect(walletChainOpen("bitcoin", placeholder)).toBe(false);
    expect(lockedWalletChains(placeholder)).toEqual([]);
  });
});

describe("the server's refusal (rpc-evm TIER_GATE)", () => {
  it("locks the paid chains while the tier is the one it refused, and opens when it changes", () => {
    const refused = view({ tier: "PREMIUM", serverRefusedTier: "PREMIUM" });
    // MUTATION: the refusal ignored.
    expect(lockedWalletChains(refused)).toEqual(["ethereum", "base", "bitcoin"]);
    expect(walletChainOpen("solana", refused)).toBe(true);
    expect(lockedWalletChains({ ...refused, tier: "VIP" })).toEqual([]);
  });
});

describe("the Wallet screen's wiring (source readings)", () => {
  const src = readFileSync(
    join(__dirname, "../../src/features/wallet/screens/WalletScreen.tsx"),
    "utf8",
  );

  it("has no whole-wallet lock: the old gate is gone and Solana is never gated", () => {
    // MUTATION: the whole-wallet lock back.
    expect(src).not.toContain("canUseWallet(");
    expect(src).not.toContain("walletAccessAllowed");
    expect(src).not.toContain("Wallet is a Premium feature");
  });

  it("gates the paid chains' balances, draws their locked rows and opens the modal with the reason", () => {
    expect(src).toContain('walletChainOpen("ethereum", chainLockView)');
    expect(src).toContain('walletChainOpen("bitcoin", chainLockView)');
    expect(src).toContain("evmOpen\n    ? evmAddrRef.current");
    expect(src).toContain("btcOpen ? btcAddrRef.current");
    expect(src).toContain("<LockedChainRow");
    expect(src).toContain('reason="wallet-chains"');
  });

  // The view is one hook, shared with the NFT list, so the two never disagree.
  const lockSrc = readFileSync(
    join(__dirname, "../../src/features/wallet/hooks/useWalletChainLockView.ts"),
    "utf8",
  );

  it("re-reads the own tier live and takes rpc-evm's refusal as the locked state", () => {
    expect(src).toContain("const chainLockView = useWalletChainLockView();");
    expect(lockSrc).toContain("useSubscription(userId || undefined)");
    expect(lockSrc).toContain("WALLET_CHAIN_LOCKED_EVENT");
    expect(lockSrc).toContain("setServerRefusedTier(tierRef.current)");
  });

  it("opens the upgrade modal on a row tap and nowhere else", () => {
    // MUTATION: the listener opens the modal again (the pop-up on every return).
    const listener = lockSrc.slice(
      lockSrc.indexOf("addListener(WALLET_CHAIN_LOCKED_EVENT"),
      lockSrc.indexOf("return () => sub.remove()"),
    );
    expect(listener).toContain("setServerRefusedTier");
    expect(listener).not.toContain("setUpgradeVisible");
    expect(src.match(/setUpgradeVisible\(true\)/g)).toBeNull();
    expect(src.match(/setUpgradeVisible\(modalOpensOn\("row-tap"\)\)/g)).toHaveLength(1);
  });

  it("draws only the locked chains the person did not hide, and manages the rest", () => {
    expect(src).toContain("visibleLockedChains(lockedChains, chainPrefs)");
    expect(src).toContain("shownLockedChains.map(");
    expect(src).toContain("chains={managedChains}");
  });
});

describe("the upgrade modal rule", () => {
  it("a tap opens it; a server refusal, a focus, a refresh and a warm do not", () => {
    // MUTATION: any trigger but the tap opens it.
    expect(modalOpensOn("row-tap")).toBe(true);
    for (const t of ["server-refusal", "focus", "refresh", "warm"] as const) {
      expect(modalOpensOn(t)).toBe(false);
    }
  });
});

describe("hiding a locked chain (Manage tokens)", () => {
  const locked = lockedWalletChains(view({}));

  it("a hidden chain draws no locked row; the others still do", () => {
    // MUTATION: the preference ignored.
    expect(visibleLockedChains(locked, { bitcoin: "hidden" })).toEqual(["ethereum", "base"]);
    expect(visibleLockedChains(locked, { bitcoin: "shown" })).toEqual(locked);
    expect(visibleLockedChains(locked, {})).toEqual(locked);
    expect(chainHidden({ base: "hidden" }, "base")).toBe(true);
    expect(chainHidden({ base: "hidden" }, "ethereum")).toBe(false);
  });

  it("Manage tokens lists the locked chains, and a hidden one after the upgrade", () => {
    expect(manageableChains(locked, {})).toEqual(["ethereum", "base", "bitcoin"]);
    expect(manageableChains([], {})).toEqual([]);
    // Upgraded: nothing is locked, the hidden chain stays hidden and stays listed.
    const upgraded = lockedWalletChains(view({ tier: "PREMIUM" }));
    expect(manageableChains(upgraded, { ethereum: "hidden", base: "shown" })).toEqual(["ethereum"]);
    // Solana has no switch.
    expect(manageableChains(upgraded, { solana: "hidden" })).toEqual([]);
  });

  it("a hidden chain takes its balance rows with it", () => {
    expect(walletChainOfBalance("evm")).toBe("ethereum");
    expect(walletChainOfBalance("base")).toBe("base");
    expect(walletChainOfBalance("btc")).toBe("bitcoin");
    expect(walletChainOfBalance("sol")).toBe("solana");
    expect(walletChainOfBalance(undefined)).toBe("solana");
    const hook = readFileSync(
      join(__dirname, "../../src/features/wallet/hooks/useWalletBalance.ts"),
      "utf8",
    );
    expect(hook).toContain("!chainHidden(prefs.chains, walletChainOfBalance(t.chain))");
  });

  it("the sheet lists the chains with the same switch, kept in the one visibility store", () => {
    const sheet = readFileSync(
      join(__dirname, "../../src/features/wallet/components/TokenManagementSheet.tsx"),
      "utf8",
    );
    expect(sheet).toContain("useChainVisibility(chain)");
    expect(sheet).toContain("chains.map(chain =>");
    const store = readFileSync(
      join(__dirname, "../../src/features/wallet/state/hiddenItemsStore.ts"),
      "utf8",
    );
    expect(store).toContain("chains: parsed.chains || {}");
  });
});
