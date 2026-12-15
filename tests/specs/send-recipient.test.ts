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
  isPastedRecipient,
  noFriendOnChainMessage,
  pastedRecipient,
  recipientOnChain,
  unconfirmedFriendForAddress,
  unconfirmedOnChain,
} from "@/features/wallet/sendRecipient";

const SOL = "GraUjrFEA5J4n25cX3pxZ2QNdZGjKkB2wyCWpVCGLdXP";
const EVM = "0x267613734Fa2a01bE542d83ce2319D1Cd28F9cD9";
const BTC = "bc1q8hwrqw7k9q9vrpra87xxva7cn9urn6l8e2xua0";

function friend(
  id: string,
  addresses: Record<string, string>,
  standing: FriendWallet["standing"] = "confirmed",
): FriendWallet {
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
    standing,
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

describe("a friend who cannot be confirmed is never a recipient", () => {
  const gone = friend("gone", { SOL, ETH: EVM, BTC }, "unconfirmed");
  const unknown = friend("unknown", { SOL }, undefined);
  unknown.standing = undefined;

  it("is listed apart on every chain it shared, never among the recipients", () => {
    for (const chain of ["SOL", "ETH", "BTC"] as const) {
      // MUTATION (sendRecipient.confirmed → true): the gone friend is offered.
      expect(friendsOnChain([all, gone], chain).map(f => f.userId)).toEqual(["all"]);
      expect(unconfirmedOnChain([all, gone], chain).map(f => f.userId)).toEqual(["gone"]);
    }
    // A friend read without a standing (the share list's rows) is not a recipient either.
    expect(friendsOnChain([unknown], "SOL")).toEqual([]);
    expect(unconfirmedOnChain([all, gone], null)).toEqual([]);
  });

  it("cannot be made a recipient, even from a stale list", () => {
    // MUTATION (recipientOnChain unchecked): a stale pick of a gone friend is sent to.
    expect(() => recipientOnChain(gone, "ETH")).toThrow(/not confirmed/);
    expect(() => recipientOnChain(gone, "SOL")).toThrow(/not confirmed/);
  });

  it("says friends who share are unreachable, not that none shares", () => {
    expect(noFriendOnChainMessage([gone], "ETH", "Ethereum")).toMatch(/can be reached right now/);
    expect(noFriendOnChainMessage([solOnly], "ETH", "Ethereum")).toMatch(
      /shares a Ethereum wallet/,
    );
    expect(noFriendOnChainMessage([gone, all], "ETH", "Ethereum")).toBeNull();
  });

  it("names the friend whose held address is pasted, in the chain's own comparison", () => {
    expect(unconfirmedFriendForAddress([all, gone], "ETH", EVM.toLowerCase())?.userId).toBe("gone");
    expect(unconfirmedFriendForAddress([all, gone], "SOL", SOL)?.userId).toBe("gone");
    // Solana is base58: case matters.
    expect(unconfirmedFriendForAddress([gone], "SOL", SOL.toLowerCase())).toBeUndefined();
    // A confirmed friend's address pasted is not warned about.
    expect(unconfirmedFriendForAddress([all], "ETH", EVM)).toBeUndefined();
  });

  it("still labels history and checks lookalikes with every held address", () => {
    expect(friendForCounterparty([gone], EVM)?.userId).toBe("gone");
  });
});

it("tells a pasted recipient from a friend", () => {
  expect(isPastedRecipient(pastedRecipient(EVM, "ETH", "x"))).toBe(true);
  expect(isPastedRecipient(recipientOnChain(all, "ETH"))).toBe(false);
});

it("compares a legacy Bitcoin address exactly, a bech32 one in any case", () => {
  const LEGACY = "1BoatSLRHtKNngkdXEeobR76b53LETtpyT";
  const legacy = friend("legacy", { BTC: LEGACY }, "unconfirmed");
  const segwit = friend("segwit", { BTC }, "unconfirmed");
  expect(unconfirmedFriendForAddress([legacy], "BTC", LEGACY)?.userId).toBe("legacy");
  expect(unconfirmedFriendForAddress([legacy], "BTC", LEGACY.toLowerCase())).toBeUndefined();
  expect(unconfirmedFriendForAddress([segwit], "BTC", BTC.toUpperCase())?.userId).toBe("segwit");
});
