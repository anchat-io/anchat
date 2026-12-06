/**
 * Marks the activity rows that put a lookalike address in front of the user
 * (address poisoning), and says what a row proves about who
 * sent it.
 *
 * A KNOWN counterparty is an address this account has sent to, as the chain
 * proves it (knownRecipients.ts): the account's kept set
 * (`wallet_known_recipients`, never trimmed by a page), the
 * proven sends of the rows on screen, and the account's own address. An "out"
 * row it did not sign — a counterfeit token's forged `Transfer(you → lookalike,
 * 5)` — is not one of its sends, so it never makes its lookalike known (and so
 * never marks the real recipient's rows); it is itself marked when it imitates a
 * real one. A row whose counterparty looks like a known one — a different
 * address with the same first and last four characters — carries `lookalikeOf`,
 * the known address it imitates, and the screens draw it as suspicious: never as
 * a normal receive, never as a friend, and the address is not offered to copy. A
 * row for the very address that was sent to is not marked.
 *
 * Done on what the screen draws, never on what is persisted: the activity cache
 * holds the rows as the network gave them, and the mark follows the set known at
 * that moment (a send that happens later marks an older lookalike too).
 *
 * Pure — tested in tests/specs/activity-lookalike.test.ts.
 */
import { findLookalike, type AddressKind } from "@/shared/addressLookalike";
import type { ActivityItem } from "./hooks/useSolanaActivity";
import { knownRecipients, shortAddress } from "./knownRecipients";

/**
 * The rows with `lookalikeOf` set where their counterparty imitates an address
 * of `kept` (the account's kept set and own addresses) or a proven send among
 * the rows themselves.
 */
export function markLookalikes(
  items: ActivityItem[],
  kind: AddressKind,
  kept: readonly string[] = [],
): ActivityItem[] {
  const known = new Set([...kept, ...knownRecipients(items)]);
  if (known.size === 0) return items;
  return items.map(item => {
    if (item.direction === "swap" || !item.counterparty) return item;
    const imitated = findLookalike(kind, item.counterparty, known);
    return imitated === null ? item : { ...item, lookalikeOf: imitated };
  });
}

/**
 * What an outgoing row proves about who sent it:
 * `signed` — this account signed it (or this device sent it);
 * `forged` — the chain proves it did NOT (an event names this wallet as the
 *   sender, which a counterfeit token emits without its key);
 * `unchecked` — not settled yet (asked again at the next refresh).
 * Null for a row that is not outgoing.
 */
export function sendProofOf(
  tx: Pick<ActivityItem, "direction" | "signedByAccount">,
): "signed" | "forged" | "unchecked" | null {
  if (tx.direction !== "out") return null;
  if (tx.signedByAccount === true) return "signed";
  if (tx.signedByAccount === false) return "forged";
  return "unchecked";
}

/** The row's title word: "Received", "Sent", or "Not sent by you" for a forged send. */
export function activityVerb(tx: Pick<ActivityItem, "direction" | "signedByAccount">): string {
  if (tx.direction === "in") return "Received";
  return sendProofOf(tx) === "forged" ? "Not sent by you" : "Sent";
}

/**
 * What a row says about its counterparty, and whether it is a warning. `plain`
 * is how the screen names an ordinary counterparty (a friend's @name or the
 * address cut in the middle); a lookalike, and the recipient of a forged send,
 * are never named by their own address (nothing to copy). An outgoing row whose
 * sender is not settled says so.
 */
export function counterpartyView(
  tx: Pick<ActivityItem, "lookalikeOf" | "direction" | "signedByAccount">,
  plain: string,
): { text: string; suspicious: boolean } {
  if (tx.lookalikeOf) {
    return { text: `Suspicious: looks like ${shortAddress(tx.lookalikeOf)}`, suspicious: true };
  }
  const proof = sendProofOf(tx);
  if (proof === "forged") {
    return { text: "Suspicious: a transfer event this wallet did not sign", suspicious: true };
  }
  if (proof === "unchecked")
    return { text: `${plain} (sender not checked yet)`, suspicious: false };
  return { text: plain, suspicious: false };
}
