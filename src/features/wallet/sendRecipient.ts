/**
 * Who a send goes to, and at which address.
 *
 * A friend lists an address per chain (`addresses`, keyed by `wallets.chain_type`).
 * A send goes to the friend's address ON THE SEND'S CHAIN, and to nothing else:
 * a friend with no address there is not offered and cannot be picked.
 *
 * It used to carry one more address, `walletAddress`, filled from the chain the
 * user signed in with — always Solana — so "Pick a Friend" showed a friend's
 * Solana address under an EVM or Bitcoin send, and picking fell back to it
 * (`chainAddr || f.walletAddress`) wherever the chain's own address was missing:
 * an EVM send addressed to a Solana address. Two facts in one field; now one.
 *
 * Pure — no React, no I/O — so the rules are tested as written
 * (tests/specs/send-recipient.test.ts).
 */
import type { FriendWallet } from "./hooks/useFriendWallets";

/** A `wallets.chain_type` a friend can receive on. Ethereum and Base share one. */
export type DbChain = "SOL" | "ETH" | "BTC";

/**
 * The chain_type of a wallet chain: a UI chain ("solana", "ethereum", "base",
 * "bitcoin") or an SDK chain id (a number is an EVM chain). Null for none.
 */
export function dbChainOf(chain: string | number | null | undefined): DbChain | null {
  if (typeof chain === "number") return "ETH";
  if (chain === "solana") return "SOL";
  if (chain === "ethereum" || chain === "base") return "ETH";
  if (chain === "bitcoin") return "BTC";
  return null;
}

/** The recipient of one send: who, and their address on the send's chain. */
export type SendRecipient = Omit<FriendWallet, "addresses"> & {
  walletAddress: string;
  chainType: DbChain;
};

/** The friends who can receive on `chain`. None when the chain is unknown. */
export function friendsOnChain(friends: FriendWallet[], chain: DbChain | null): FriendWallet[] {
  if (!chain) return [];
  return friends.filter(f => !!f.addresses[chain]);
}

/**
 * What the picker says when no friend can receive on the send's chain, or null
 * when there are friends to list (it lists only those) or none at all (the
 * picker's own "No friends yet"). Once, by name: "no friend shares a wallet for
 * this chain" is not "you have no friends".
 */
export function noFriendOnChainMessage(
  friends: FriendWallet[],
  chain: DbChain | null,
  assetLabel: string,
): string | null {
  // MUTATION: said with no friends at all — "no friends" reads as "none shares".
  if (friends.length === 0 || friendsOnChain(friends, chain).length > 0) return null;
  return `None of your friends shares a ${assetLabel} wallet with you. You can still send to a wallet address.`;
}

/**
 * The friend as the recipient of a send on `chain`. A friend with no address on
 * that chain is never offered (friendsOnChain), so asking for one is a bug — it
 * throws rather than send to an address of another chain.
 */
export function recipientOnChain(friend: FriendWallet, chain: DbChain): SendRecipient {
  const address = friend.addresses[chain];
  if (!address) {
    throw new Error(`friend ${friend.userId} has no ${chain} address to send to`);
  }
  const { addresses: _addresses, ...who } = friend;
  return { ...who, walletAddress: address, chainType: chain };
}

/**
 * A pasted address as a recipient. It has no profile and no conversation —
 * `conversationId: ""` is what hides the note field for it.
 */
export function pastedRecipient(address: string, chain: DbChain, label: string): SendRecipient {
  return {
    userId: "address",
    username: address,
    handle: "",
    displayName: label,
    profilePictureUrl: null,
    avatarEncryptionKey: null,
    isCustomAvatar: false,
    conversationId: "",
    walletAddress: address,
    chainType: chain,
  };
}

/**
 * The friend a transaction's counterparty address belongs to, on any chain they
 * list. EVM and Bitcoin (bech32) addresses compare in any case; a Solana address
 * (base58) only exactly.
 */
export function friendForCounterparty(
  friends: FriendWallet[],
  counterparty: string,
): FriendWallet | undefined {
  return friends.find(f =>
    Object.entries(f.addresses).some(([chain, address]) =>
      chain === "SOL"
        ? address === counterparty
        : address.toLowerCase() === counterparty.toLowerCase(),
    ),
  );
}
