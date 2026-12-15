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
 * A held address is offered only while the friend is confirmed (`standing`, from
 * `recipientStanding.ts`: an open door from them, in the relation the answer was given in).
 * An unconfirmed friend's address is kept (the friend may return; labels and the lookalike
 * check read it) and listed apart, never picked: an account that is gone never announces, so
 * its last answer would otherwise be sent to for ever.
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

/** Whether a friend may receive a send now: only a confirmed standing. */
function confirmed(f: FriendWallet): boolean {
  // MUTATION: `true` — a gone friend's last answer is offered for ever.
  return f.standing === "confirmed";
}

/** The friends who can receive on `chain`, confirmed only. None when the chain is unknown. */
export function friendsOnChain(friends: FriendWallet[], chain: DbChain | null): FriendWallet[] {
  if (!chain) return [];
  return friends.filter(f => !!f.addresses[chain] && confirmed(f));
}

/**
 * The friends who shared an address on `chain` but cannot be confirmed now: listed apart,
 * dimmed, never picked. None when the chain is unknown.
 */
export function unconfirmedOnChain(friends: FriendWallet[], chain: DbChain | null): FriendWallet[] {
  if (!chain) return [];
  return friends.filter(f => !!f.addresses[chain] && !confirmed(f));
}

/** EVM (hex) and Bitcoin bech32 addresses compare in any case; base58 (Solana, legacy Bitcoin) exactly. */
function caseless(chain: DbChain, address: string): boolean {
  if (chain === "ETH") return true;
  return chain === "BTC" && /^(bc1|tb1)/i.test(address);
}

/** The line under an unconfirmed friend in a picker. */
export const UNCONFIRMED_FRIEND_LINE = "Not reachable right now. Their address can't be confirmed.";

/**
 * The unconfirmed friend whose held address on `chain` is `address`, if any: a pasted address
 * that is a friend's who cannot be confirmed is named, so the paste is not taken for a stranger's.
 */
export function unconfirmedFriendForAddress(
  friends: FriendWallet[],
  chain: DbChain,
  address: string,
): FriendWallet | undefined {
  const same = (held: string) =>
    caseless(chain, held) ? held.toLowerCase() === address.toLowerCase() : held === address;
  return unconfirmedOnChain(friends, chain).find(f => same(f.addresses[chain] ?? ""));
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
  // MUTATION: the "none shares" line — friends who share, unreachable now, read as none sharing.
  if (unconfirmedOnChain(friends, chain).length > 0) {
    return `None of your friends with a ${assetLabel} wallet can be reached right now. You can still send to a wallet address.`;
  }
  return `None of your friends shares a ${assetLabel} wallet with you. You can still send to a wallet address.`;
}

/**
 * The friend as the recipient of a send on `chain`. A friend with no address on
 * that chain, or one not confirmed, is never offered (friendsOnChain), so asking
 * for one is a bug — it throws rather than send to an address of another chain or
 * of an account that may be gone.
 */
export function recipientOnChain(friend: FriendWallet, chain: DbChain): SendRecipient {
  const address = friend.addresses[chain];
  if (!address) {
    throw new Error(`friend ${friend.userId} has no ${chain} address to send to`);
  }
  // MUTATION: not checked — an unconfirmed friend picked by a stale list is sent to.
  if (!confirmed(friend)) {
    throw new Error(`friend ${friend.userId} is not confirmed as a recipient`);
  }
  const { addresses: _addresses, ...who } = friend;
  return { ...who, walletAddress: address, chainType: chain };
}

/** The user id a pasted recipient carries: no friend, nothing to confirm. */
export const PASTED_RECIPIENT_ID = "address";

/** Whether `recipient` is a pasted address rather than a friend. */
export function isPastedRecipient(recipient: Pick<SendRecipient, "userId">): boolean {
  return recipient.userId === PASTED_RECIPIENT_ID;
}

/**
 * A pasted address as a recipient. It has no profile and no conversation —
 * `conversationId: ""` is what hides the note field for it.
 */
export function pastedRecipient(address: string, chain: DbChain, label: string): SendRecipient {
  return {
    userId: PASTED_RECIPIENT_ID,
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
