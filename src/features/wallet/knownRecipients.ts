/**
 * The addresses this account has sent to, as the chain PROVES it (address poisoning).
 *
 * The lookalike rule (activityLookalike.ts, and the send sheet's check of the
 * recipient) compares an address with the ones the user really paid. That set
 * used to be the counterparty of every "out" row — and an "out" row is any
 * transfer whose event names this wallet as the sender. Anyone can make one: a
 * counterfeit ERC-20 contract emits `Transfer(victim → lookalike, 5)` without the
 * victim's key; a Token-2022 mint with a permanent delegate moves the victim's
 * airdropped units out of the victim's account. Such a row put the attacker's
 * lookalike into the known set, and since the rule is symmetric, the REAL
 * recipient's rows were then marked suspicious as well.
 *
 * THE SET IS KEPT, NOT READ FROM A WINDOW. It lives in the
 * account's database (`wallet_known_recipients`, migration 0280), written:
 *
 * - when this device sends: the recipient of its own signed send, when the wallet
 *   hands back the hash (`ownSendEntry`, SendSheet / SendNFTSheet);
 * - from activity rows proven signed by this account TO that recipient
 *   (`provenSendEntries`):
 *   - EVM: an `external` transfer is the transaction itself, its `to` the
 *     recipient the key signed; a token or NFT row counts only when the
 *     transaction's `from` is this account, its `to` is the token contract and
 *     its calldata names the row's recipient (`transfer`, `transferFrom`,
 *     `safeTransferFrom`) — asked once (`eth_getTransactionByHash`,
 *     `proveOwnSends`). A row this account signed whose calldata names nobody
 *     (a router, a multicall) is drawn as its send and feeds nothing
 *     (`recipientUnproven`): a victim-signed call to a scam contract may emit
 *     transfers to any address.
 *   - Solana: the transaction's fee payer is always one of its signers.
 *   - Bitcoin: never. A spend of the anchor address is signed by it, but its
 *     history may name the change address as the counterparty (useBtcActivity's
 *     KNOWN GAP), so Bitcoin's set is fed by this device's sends alone.
 *
 * Nothing else counts, whatever the value it moved, and an incoming transfer
 * never does. The table is never trimmed by a page or a cache size: ten fake
 * transfers newer than the real send no longer push it out of the comparison.
 *
 * WHAT THE PROOF RESTS ON (W-6 — the residual, stated). The facts are
 * read through our own namespace's relays (rpc-evm → Alchemy, rpc-solana →
 * Helius): public chain data, read by our function, not verified on this phone
 * (the EVM sender is not recovered from the signature, the Solana message's
 * ed25519 signature is not checked here). A relay that lies can mark an address
 * known or hide a real send. What it buys is bounded to this warning: it moves
 * no money, signs nothing and changes no recipient — the worst it does is draw a
 * lookalike unwarned, which is where the wallet was before this check, or warn on
 * an honest address. The same chain data reaches every wallet through some RPC
 * provider; verifying it locally would need a light client.
 *
 * Pure — tested in tests/specs/wallet-known-recipients.test.ts.
 */
import { canonicalAddress, findLookalike, type AddressKind } from "@/shared/addressLookalike";
import type {
  KnownRecipientChain,
  KnownRecipientEntry,
} from "@/data/repositories/WalletKnownRecipientRepository";
import type { ActivityItem } from "./hooks/useSolanaActivity";

/** The chains a kind's set reads together: one EVM address on Ethereum and Base. */
export function chainsOfKind(
  kind: AddressKind,
): readonly [KnownRecipientChain] | readonly [KnownRecipientChain, KnownRecipientChain] {
  if (kind === "evm") return ["ethereum", "base"];
  return [kind];
}

/**
 * The chain a send or an activity row is on, in the table's terms: the SDK's
 * ids (`solana`, `bitcoin`, 1, 8453) and the sheets' names (`ethereum`,
 * `base`). Null for a chain the wallet does not send on.
 */
export function knownRecipientChain(chain: string | number): KnownRecipientChain | null {
  if (chain === "solana" || chain === "bitcoin" || chain === "ethereum" || chain === "base") {
    return chain;
  }
  if (chain === 1 || chain === "1") return "ethereum";
  if (chain === 8453 || chain === "8453") return "base";
  return null;
}

export function kindOfChain(chain: KnownRecipientChain): AddressKind {
  return chain === "ethereum" || chain === "base" ? "evm" : chain;
}

/** True when the row is a send this account signed to its counterparty. */
function provesSendTo(item: ActivityItem): boolean {
  return (
    item.direction === "out" &&
    item.signedByAccount === true &&
    item.recipientUnproven !== true &&
    !!item.counterparty
  );
}

/** The counterparties of the rows this account proved it sent to (what a window holds). */
export function knownRecipients(items: Iterable<ActivityItem>): Set<string> {
  const known = new Set<string>();
  for (const item of items) {
    if (provesSendTo(item)) known.add(item.counterparty);
  }
  return known;
}

/**
 * The row of this device's own send, signed here: its recipient, canonical. Null
 * when either address is not one of the chain's (nothing is recorded then).
 */
export function ownSendEntry(
  chain: KnownRecipientChain,
  ownAddress: string,
  recipient: string,
  txHash: string,
): KnownRecipientEntry | null {
  const kind = kindOfChain(chain);
  const own = canonicalAddress(kind, ownAddress);
  const to = canonicalAddress(kind, recipient);
  if (!own || !to || !txHash) return null;
  return { chain, ownAddress: own, recipient: to, source: "sent", txHash };
}

/**
 * The rows the chain proves this account signed to their recipient. Bitcoin
 * gives none (see the header).
 */
export function provenSendEntries(
  chain: KnownRecipientChain,
  ownAddress: string,
  items: Iterable<ActivityItem>,
): KnownRecipientEntry[] {
  if (chain === "bitcoin") return [];
  const kind = kindOfChain(chain);
  const own = canonicalAddress(kind, ownAddress);
  if (!own) return [];
  const out: KnownRecipientEntry[] = [];
  for (const item of items) {
    if (!provesSendTo(item)) continue;
    const to = canonicalAddress(kind, item.counterparty);
    if (to)
      out.push({ chain, ownAddress: own, recipient: to, source: "proven", txHash: item.hash });
  }
  return out;
}

/** What the chain says of an EVM transaction (`eth_getTransactionByHash`). */
export interface EvmTxFacts {
  from: string;
  /** The contract or account it calls; null for a contract creation. */
  to: string | null;
  /** The calldata, `0x…`. */
  input: string;
}

const SELECTOR_TRANSFER = "a9059cbb"; // transfer(address,uint256)
const SELECTORS_FROM_TO = new Set([
  "23b872dd", // transferFrom(address,address,uint256)
  "42842e0e", // safeTransferFrom(address,address,uint256)
  "b88d4fde", // safeTransferFrom(address,address,uint256,bytes)
  "f242432a", // safeTransferFrom(address,address,uint256,uint256,bytes) — ERC-1155
]);

/** The address in the `index`th 32-byte word of the calldata, or null. */
function addressWord(input: string, index: number): string | null {
  const start = 10 + index * 64;
  const word = input.slice(start, start + 64);
  if (!/^0{24}[0-9a-f]{40}$/.test(word)) return null;
  return "0x" + word.slice(24);
}

/**
 * Whether transaction `facts` is this account's signed send of `item` to the
 * row's recipient, as the calldata names it. `signed`: the account is the
 * transaction's `from`. `recipient`: its calldata, on the row's token contract,
 * names the row's counterparty as the one paid.
 */
export function evmSendProof(
  item: Pick<ActivityItem, "counterparty" | "tokenMint">,
  facts: EvmTxFacts,
  walletAddress: string,
): { signed: boolean; recipient: boolean } {
  const own = walletAddress.toLowerCase();
  const signed = facts.from.toLowerCase() === own;
  if (!signed) return { signed, recipient: false };
  const contract = item.tokenMint?.toLowerCase();
  const input = facts.input.toLowerCase();
  const to = item.counterparty.toLowerCase();
  if (!contract || facts.to?.toLowerCase() !== contract) return { signed, recipient: false };
  const selector = input.slice(2, 10);
  if (selector === SELECTOR_TRANSFER) {
    return { signed, recipient: addressWord(input, 0) === to };
  }
  if (SELECTORS_FROM_TO.has(selector)) {
    return { signed, recipient: addressWord(input, 0) === own && addressWord(input, 1) === to };
  }
  return { signed, recipient: false };
}

/** Why an outgoing row's signer is not settled yet (it is asked again). */
export type UnprovenReason =
  /** The network answered that it has no such transaction (a node behind, a reorg). */
  | "signer-unknown"
  /** The question failed (an error answer, a relay down). */
  | "lookup-failed";

export interface ProveOptions {
  /**
   * The rows this device already holds, by hash: a row held with its signer
   * settled carries the verdict, and its transaction is not asked again.
   */
  held: ReadonlyMap<string, ActivityItem>;
  /** At most this many questions in flight at once. */
  concurrency: number;
  /** A question that failed, named (its row stays unproven, the page does not fail). */
  onLookupFailed?: (hash: string, err: unknown) => void;
}

/** The questions a list of rows still needs, after what `held` already settles. */
export function hashesToProve(
  items: readonly ActivityItem[],
  held: ReadonlyMap<string, ActivityItem>,
): string[] {
  const hashes = new Set<string>();
  for (const item of items) {
    if (item.direction !== "out" || item.signedByAccount !== undefined) continue;
    if (held.get(item.hash)?.signedByAccount !== undefined) continue;
    hashes.add(item.hash);
  }
  return [...hashes];
}

async function eachBounded<T>(
  inputs: readonly T[],
  limit: number,
  fn: (input: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < inputs.length) {
      const input = inputs[next++];
      await fn(input);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, inputs.length) }, worker));
}

type Answer = { kind: "facts"; facts: EvmTxFacts } | { kind: UnprovenReason };

/**
 * Settles `signedByAccount` on every "out" row that does not carry it yet (an
 * EVM token or NFT row): from the row `held` already settled, else from the
 * transaction (`txOf(hash)`: its facts, or null when the network has no such
 * transaction), one question per transaction, at most `concurrency` at once.
 *
 * Three answers, never two: signed (true), not signed (false),
 * and unknown — `signedByAccount` left undefined with `unproven` naming why
 * (`signer-unknown` for "no such transaction", `lookup-failed` for a failed
 * question). An unknown row is never stored as "not signed by this account", is
 * asked again at the next refresh, and fails nothing else: the rows beside it
 * are proven and drawn.
 */
export async function proveOwnSends(
  items: ActivityItem[],
  walletAddress: string,
  txOf: (hash: string) => Promise<EvmTxFacts | null>,
  opts: ProveOptions,
): Promise<ActivityItem[]> {
  const asked = hashesToProve(items, opts.held);
  const answers = new Map<string, Answer>();
  await eachBounded(asked, opts.concurrency, async hash => {
    try {
      const facts = await txOf(hash);
      answers.set(hash, facts === null ? { kind: "signer-unknown" } : { kind: "facts", facts });
    } catch (err) {
      opts.onLookupFailed?.(hash, err);
      answers.set(hash, { kind: "lookup-failed" });
    }
  });
  return items.map(item => {
    if (item.direction !== "out" || item.signedByAccount !== undefined) return item;
    const held = opts.held.get(item.hash);
    if (held?.signedByAccount !== undefined) {
      return withProof(item, held.signedByAccount, held.recipientUnproven === true);
    }
    const answer = answers.get(item.hash);
    if (!answer) return item;
    if (answer.kind !== "facts") return { ...item, unproven: answer.kind };
    const proof = evmSendProof(item, answer.facts, walletAddress);
    return withProof(item, proof.signed, proof.signed && !proof.recipient);
  });
}

function withProof(item: ActivityItem, signed: boolean, recipientUnproven: boolean): ActivityItem {
  const { unproven: _settled, recipientUnproven: _old, ...rest } = item;
  return { ...rest, signedByAccount: signed, ...(recipientUnproven ? { recipientUnproven } : {}) };
}

/** `0x6a35…fb23`: the edges a wallet shows, enough to compare two addresses by eye. */
export function shortAddress(address: string): string {
  return address.length <= 11 ? address : `${address.slice(0, 6)}…${address.slice(-4)}`;
}

/**
 * The kept set as a reader holds it: being read, unread for a failure (logged),
 * or read. Three facts, never one empty list.
 */
export type KnownSetRead =
  | { state: "reading" }
  | { state: "read-failed" }
  | { state: "read"; addresses: readonly string[] };

/**
 * The addresses a recipient is compared with on the confirm step: the ones this account has
 * sent to, the friends' addresses on the chain,
 * and the account's own address.
 */
export interface ComparedAddresses {
  known: KnownSetRead;
  friends: readonly { address: string; name: string }[];
  own: readonly string[];
}

/** Why the recipient could not be compared: said, never drawn as clean. */
export type UncheckedReason =
  /** The kept set is still being read. */
  | "reading"
  /** Reading it failed (logged). */
  | "read-failed"
  /**
   * The set was read and holds nothing yet: nothing backfills it (a restore on
   * a new phone, an account that never sent from this device), so an empty set
   * says "not known", never "no lookalike".
   */
  | "none-kept"
  /** The send's chain has no address rule. */
  | "no-rule";

export type RecipientVerdict =
  | { state: "clean" }
  /** The recipient IS one of the account's own addresses on the chain: refused. */
  | { state: "own" }
  | { state: "unchecked"; reason: UncheckedReason }
  | {
      state: "lookalike";
      /** The address it imitates, as the compared set holds it. */
      imitated: string;
      /** Whose that address is. */
      whose:
        | { kind: "sent"; name: string | null }
        | { kind: "friend"; name: string }
        | { kind: "own" };
    };

/**
 * The confirm step's verdict on `recipient`. One of the account's own addresses
 * (the same address, compared in its canonical form) is `own`. A lookalike of the account's own
 * address, of a friend's or of one it has sent to is said by name — even while
 * the kept set is unread (what can be said is said). Otherwise an unread set or
 * a chain with no rule is `unchecked`, never `clean`. No network: everything
 * compared is what this device holds.
 */
export function sendRecipientVerdict(
  kind: AddressKind | null,
  recipient: string,
  compared: ComparedAddresses,
  nameOf: (address: string) => string | null,
): RecipientVerdict {
  if (kind === null) return { state: "unchecked", reason: "no-rule" };
  const canonical = canonicalAddress(kind, recipient);
  // MUTATION: this line removed — sending to yourself reads as clean (or as a lookalike of yourself).
  if (canonical !== null && compared.own.some(a => canonicalAddress(kind, a) === canonical)) {
    return { state: "own" };
  }
  const own = findLookalike(kind, recipient, compared.own);
  if (own !== null) return { state: "lookalike", imitated: own, whose: { kind: "own" } };
  const known = compared.known.state === "read" ? compared.known.addresses : null;
  const sent = known ? findLookalike(kind, recipient, known) : null;
  if (sent !== null) {
    return { state: "lookalike", imitated: sent, whose: { kind: "sent", name: nameOf(sent) } };
  }
  const friend = findLookalike(
    kind,
    recipient,
    compared.friends.map(f => f.address),
  );
  if (friend !== null) {
    const name = compared.friends.find(f => f.address === friend)?.name ?? "";
    return { state: "lookalike", imitated: friend, whose: { kind: "friend", name } };
  }
  if (compared.known.state !== "read") return { state: "unchecked", reason: compared.known.state };
  if (compared.known.addresses.length === 0) return { state: "unchecked", reason: "none-kept" };
  return { state: "clean" };
}

/**
 * Whether the confirm step holds the send: a lookalike until the person says
 * they checked every character, and a set still being read. Every other
 * "could not check" is said and lets the send go (the person reads the whole
 * address). The account's own address is refused outright: no "I checked"
 * lets it go. One rule for both send sheets.
 */
export function recipientSendHeld(verdict: RecipientVerdict | null, checked: boolean): boolean {
  if (verdict === null) return false;
  // MUTATION: `return !checked` — the "I checked" box would release a send to yourself.
  if (verdict.state === "own") return true;
  if (verdict.state === "lookalike") return !checked;
  return verdict.state === "unchecked" && verdict.reason === "reading";
}

/**
 * The address rule a send's chain is compared under: the sheets' names and the
 * SDK's ids (every numeric chain is an EVM chain). Null for a chain with none.
 */
export function addressKindOfSendChain(
  chain: string | number | null | undefined,
): AddressKind | null {
  if (chain === null || chain === undefined) return null;
  const known = knownRecipientChain(chain);
  if (known) return kindOfChain(known);
  return typeof chain === "number" ? "evm" : null;
}

/** What the confirm step says of a verdict, or null for a clean one. */
export function recipientVerdictText(verdict: RecipientVerdict): string | null {
  if (verdict.state === "clean") return null;
  if (verdict.state === "own") return "This is your own address.";
  if (verdict.state === "unchecked") {
    return verdict.reason === "no-rule"
      ? "This address could not be compared with the ones you know. Check every character before you send."
      : verdict.reason === "reading"
        ? "Comparing this address with the ones you have sent to…"
        : verdict.reason === "none-kept"
          ? "No address you have sent to is kept on this phone yet, so this one could not be compared with them. Check every character before you send."
          : "This address could not be compared with the ones you have sent to. Check every character before you send.";
  }
  const short = shortAddress(verdict.imitated);
  const whose =
    verdict.whose.kind === "own"
      ? `your own address ${short}`
      : verdict.whose.kind === "friend"
        ? `${verdict.whose.name}'s address ${short}`
        : verdict.whose.name
          ? `${verdict.whose.name}'s address ${short}, which you have sent to before`
          : `${short}, which you have sent to before`;
  return (
    `This address looks like ${whose}, but it is a different address. ` +
    `Scam transfers plant lookalikes in your activity. Check every character before you send.`
  );
}
