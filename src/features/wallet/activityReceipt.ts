/**
 * What an activity row and its receipt say about a transaction.
 *
 * The row's tap used to open a system alert carrying the receipt as a text
 * block; it now opens `ActivityReceiptSheet`. The row and the sheet name the
 * counterparty through ONE function, so a lookalike address is named
 * as such in both and never by its own address, and a friend is matched by the
 * exact address only.
 *
 * Pure — tested in tests/specs/activity-receipt.test.ts.
 */
import { friendLabel, type FriendWallet } from "./hooks/useFriendWallets";
import type { ActivityItem } from "./hooks/useSolanaActivity";
import { friendForCounterparty } from "./sendRecipient";
import { activityVerb, counterpartyView } from "./activityLookalike";

export function truncateMiddle(s: string, head = 6, tail = 4): string {
  if (!s) return "—";
  if (s.length <= head + tail + 3) return s;
  return `${s.slice(0, head)}…${s.slice(-tail)}`;
}

/** The counterparty as the row names it, and whether that name is a warning. */
export function activityCounterparty(
  tx: ActivityItem,
  friends: FriendWallet[],
): { text: string; suspicious: boolean } {
  const friend = friendForCounterparty(friends, tx.counterparty);
  // A lookalike of an address the user sent to is named as such and never by its
  // own address; a friend is matched by the exact address only.
  return counterpartyView(tx, friend ? friendLabel(friend) : truncateMiddle(tx.counterparty, 4, 4));
}

/** The explorer button's words, read from the transaction's own link. */
export function explorerLabelOf(explorerUrl: string): string {
  if (explorerUrl.includes("solscan")) return "View on Solscan";
  if (explorerUrl.includes("basescan")) return "View on BaseScan";
  if (explorerUrl.includes("mempool")) return "View on Mempool";
  return "View on Etherscan";
}

/** The network a transaction's explorer link names. */
export function networkOf(explorerUrl: string): string {
  if (explorerUrl.includes("solscan")) return "Solana";
  if (explorerUrl.includes("basescan")) return "Base";
  if (explorerUrl.includes("mempool")) return "Bitcoin";
  return "Ethereum";
}

/** The receipt's title: what happened, with the full amount (as the alert said it). */
export function receiptTitle(tx: ActivityItem): string {
  if (tx.direction === "swap") {
    return `Swapped ${tx.swapFrom?.symbol || ""} → ${tx.swapTo?.symbol || tx.tokenSymbol}`;
  }
  return `${activityVerb(tx)} ${tx.amount} ${tx.tokenSymbol}`;
}

/** The signed amount: "+" for what came in (or a swap's side that did), "−" for what went out. */
export function signedAmountPrefix(tx: Pick<ActivityItem, "direction">): "+" | "−" {
  return tx.direction === "in" || tx.direction === "swap" ? "+" : "−";
}

export function formatReceiptDate(ms: number): string {
  try {
    return new Date(ms).toLocaleString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return "—";
  }
}

/**
 * Day groups for the activity list, newest first, in the order given:
 * "Today", "Yesterday", then "3 Nov" (with the year when it is not this year).
 */
export function activityDayGroups<T extends { timestamp: number }>(
  items: readonly T[],
  now: number,
): { label: string; items: T[] }[] {
  const groups: { label: string; items: T[] }[] = [];
  const startOf = (ms: number) => {
    const d = new Date(ms);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  };
  const today = startOf(now);
  const yesterday = startOf(today - 1);
  const thisYear = new Date(now).getFullYear();
  for (const item of items) {
    const day = startOf(item.timestamp);
    let label: string;
    if (day === today) label = "Today";
    else if (day === yesterday) label = "Yesterday";
    else {
      const d = new Date(day);
      const month = d.toLocaleDateString("en-US", { month: "short" });
      label =
        d.getFullYear() === thisYear
          ? `${d.getDate()} ${month}`
          : `${d.getDate()} ${month} ${d.getFullYear()}`;
    }
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.items.push(item);
    else groups.push({ label, items: [item] });
  }
  return groups;
}
