/**
 * Whose a tapped notification is: no wake names an account, so the account a tap is
 * for is resolved on this phone, by the same mapping the background wake uses
 * (`PushTopicKeeper.accountForTag`), and compared with the account signed in when it is tapped.
 * On a phone with several accounts a tap on account B's notification while A is signed in would
 * otherwise open A's copy of the chat (or A's requests, its Space, its settings).
 *
 *   - an iPhone's notification carries its wake: the tag `t`, mapped here;
 *   - an Android notification was posted natively for the account its tag mapped to then
 *     (`accountId`, carried by the tap): the same mapping, read at the post;
 *   - a notification the app posted itself for the signed-in account (a missed call) carries
 *     neither, and is that account's.
 *
 * What a tap that is not the signed-in account's does is the deposit tap's rule: refused by name,
 * nothing opened, no switch. Pure: the tag lookup is handed in.
 */
import type { PushTapData } from "./pushTapRoute";

export type TapAccount =
  | { kind: "account"; accountId: string }
  /** A tag this phone does not map: an account that left it, or a pair long rotated away. */
  | { kind: "tag_unknown" }
  /** The tag table could not be read: never taken for any account. */
  | { kind: "tag_store_unreadable" }
  /** Neither a tag nor an account: a notification the app posted for the signed-in account. */
  | { kind: "unnamed" };

/** Opened, or refused for its named reason. */
export type TapVerdict = "open" | "other_account" | "tag_unknown" | "tag_store_unreadable";

export async function tapAccountOf(
  data: Pick<PushTapData, "t" | "accountId">,
  deps: { accountForTag(tag: string): Promise<string | null> },
): Promise<TapAccount> {
  if (data.accountId) return { kind: "account", accountId: data.accountId };
  if (!data.t) return { kind: "unnamed" };
  let account: string | null;
  try {
    account = await deps.accountForTag(data.t);
  } catch {
    return { kind: "tag_store_unreadable" };
  }
  return account ? { kind: "account", accountId: account } : { kind: "tag_unknown" };
}

/** Whether the tap opens for `signedIn` (the account signed in when it is tapped). */
export function tapVerdict(account: TapAccount, signedIn: string): TapVerdict {
  switch (account.kind) {
    case "unnamed":
      return "open";
    case "account":
      // MUTATION: the account not compared — B's notification opens A's chat.
      return account.accountId === signedIn ? "open" : "other_account";
    default:
      return account.kind;
  }
}
