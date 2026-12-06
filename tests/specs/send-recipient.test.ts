/**
 * Who a send goes to, and at which address.
 *
 * Send → EVM or BTC → Pick a Friend showed every
 * friend's Solana address. A friend carried a `walletAddress` filled from the
 * sign-in chain (always Solana) beside its per-chain `addresses`; the picker
 * showed the first, and picking fell back to it wherever the chain's own was
 * missing (`chainAddr || f.walletAddress`) — an EVM send to a Solana address.
 * Now a friend carries `addresses` alone, and a send uses the one on its chain.
 */
import type { FriendWallet } from "@/features/wallet/hooks/useFriendWallets";
import {
  dbChainOf,
  friendForCounterparty,
  friendsOnChain,
  pastedRecipient,
  recipientOnChain,
} from "@/features/wallet/sendRecipient";

const SOL = "GraUjrFEA5J4n25cX3pxZ2QNdZGjKkB2wyCWpVCGLdXP";
const EVM = "0x267613734Fa2a01bE542d83ce2319D1Cd28F9cD9";
const BTC = "bc1q8hwrqw7k9q9vrpra87xxva7cn9urn6l8e2xua0";

function friend(id: string, addresses: Record<string, string>): FriendWallet {
  return {
    userId: id,
    username: id,
    handle: "",
    displayName: id,
    profilePictureUrl: null,
    avatarEncryptionKey: null,
    isCustomAvatar: false,
    conversationId: `dm-${id}`,
    addresses,
  };
}

const all = friend("all", { SOL, ETH: EVM, BTC });
const solOnly = friend("sol-only", { SOL });

it("maps every wallet chain to its chain_type", () => {
  expect(dbChainOf("solana")).toBe("SOL");
  expect(dbChainOf("ethereum")).toBe("ETH");
  expect(dbChainOf("base")).toBe("ETH");
  expect(dbChainOf("bitcoin")).toBe("BTC");
  expect(dbChainOf(8453)).toBe("ETH"); // an SDK EVM chain id
  expect(dbChainOf(null)).toBeNull();
  expect(dbChainOf("dogecoin")).toBeNull();
});

it("offers for a chain only the friends who have an address on it", () => {
  expect(friendsOnChain([all, solOnly], "ETH").map(f => f.userId)).toEqual(["all"]);
  expect(friendsOnChain([all, solOnly], "BTC").map(f => f.userId)).toEqual(["all"]);
  expect(friendsOnChain([all, solOnly], "SOL").map(f => f.userId)).toEqual(["all", "sol-only"]);
  // MUTATION: no chain → everyone, who would then be sent to on some other chain.
  expect(friendsOnChain([all, solOnly], null)).toEqual([]);
});

it("sends to the friend's address on the send's chain", () => {
  // MUTATION: the Solana address under an EVM or Bitcoin send (the bug).
  expect(recipientOnChain(all, "ETH")).toMatchObject({ walletAddress: EVM, chainType: "ETH" });
  expect(recipientOnChain(all, "BTC")).toMatchObject({ walletAddress: BTC, chainType: "BTC" });
  expect(recipientOnChain(all, "SOL")).toMatchObject({ walletAddress: SOL, chainType: "SOL" });
  expect(recipientOnChain(all, "ETH")).toMatchObject({
    userId: "all",
    conversationId: "dm-all",
  });
  // One address, the send's: the recipient carries no others to fall back on.
  expect(recipientOnChain(all, "ETH")).not.toHaveProperty("addresses");
});

it("never sends to an address of another chain", () => {
  // MUTATION: falling back to any address the friend has.
  expect(() => recipientOnChain(solOnly, "ETH")).toThrow(/no ETH address/);
  expect(() => recipientOnChain(solOnly, "BTC")).toThrow(/no BTC address/);
});

it("takes a pasted address as a recipient with no conversation", () => {
  expect(pastedRecipient(EVM, "ETH", "0x2676…9cD9")).toMatchObject({
    walletAddress: EVM,
    chainType: "ETH",
    conversationId: "",
  });
});

it("names the friend a transaction's counterparty is, on any chain they list", () => {
  // MUTATION: matching the Solana address alone leaves an EVM/BTC payment unnamed.
  expect(friendForCounterparty([solOnly, all], EVM.toLowerCase())?.userId).toBe("all");
  expect(friendForCounterparty([solOnly, all], BTC.toUpperCase())?.userId).toBe("all");
  expect(friendForCounterparty([solOnly, all], SOL)?.userId).toBe("sol-only");
  // A Solana address is case-sensitive base58.
  expect(friendForCounterparty([solOnly], SOL.toLowerCase())).toBeUndefined();
});
