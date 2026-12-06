/**
 * Whose a ring is, on this phone (review fix of b46).
 *
 * No wake names an account any more: every wake is `{v, type, t, …}` and the tag `t` is mapped to
 * the account on this phone (`PushTopicKeeper.accountForTag`, the native `PushTagStore`). A ring's
 * payload reaches JS in one of two shapes:
 *
 *   - OPENED (`ringState: "opened"`): the native side (the AppDelegate's PushKit handler, Android's
 *     `CallNotifications`) opened the seal with the keys of the account the tag mapped to HERE, and
 *     wrote that account into the payload as `recipientUserId`. That field is this phone's own
 *     mapping, never a wake's (the opened payload overwrites whatever the wake carried), so it is
 *     taken as the account, as a natively posted notification's `accountId` is (`pushTapAccount`).
 *   - anything else (a ring locked before the first unlock, `ringState: "unopened_locked"`): the
 *     native side could not read its tables, and the payload is the wake's own fields. A
 *     `recipientUserId` there would be the WAKE's claim, and is never read: the tag is mapped now.
 *
 * Pure: the tag lookup is handed in (`tapAccountOf`'s contract: a lookup that throws is
 * `tag_store_unreadable`, a tag that maps nowhere `tag_unknown`, never taken for an account).
 */
import { tapAccountOf, type TapAccount } from "@/shared/pushTapAccount";

export async function ringAccountOf(
  data: Record<string, unknown> | null | undefined,
  deps: { accountForTag(tag: string): Promise<string | null> },
): Promise<TapAccount> {
  if (!data) return { kind: "unnamed" };
  const accountId = openedRingAccount(data) ?? undefined;
  const t = typeof data.t === "string" && data.t !== "" ? data.t : undefined;
  return tapAccountOf({ t, accountId }, deps);
}

/**
 * The account the native side opened the ring for (an OPENED ring's `recipientUserId`), or null:
 * any other payload's `recipientUserId` is a wake's claim and is never read. Synchronous, for a
 * path that must record the ring before it awaits anything (a CallKit report).
 */
export function openedRingAccount(data: Record<string, unknown>): string | null {
  return data.ringState === "opened" &&
    typeof data.recipientUserId === "string" &&
    data.recipientUserId !== ""
    ? data.recipientUserId
    : null;
}

/** The account a ring is for, or null when it names none this phone can map (said by the caller). */
export function ringAccountId(account: TapAccount): string | null {
  return account.kind === "account" ? account.accountId : null;
}

/** The phone's tag table, loaded when asked (the keeper's runtime pulls the secure store in). */
export async function accountForWakeTag(tag: string): Promise<string | null> {
  const { pushTopicKeeper } = await import("@/infrastructure/notify/pushTopicRuntime");
  return pushTopicKeeper().accountForTag(tag);
}
