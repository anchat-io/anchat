/**
 * "Missed call", told by the app itself: the server holds no call and sends no
 * missed-call wake any more (`call.missed` is gone with `call-push-handler`), so the device a
 * ring was missed on — the only one that knows — posts it, on both platforms. One notice per
 * call (its identifier), its data the shape the tap has always routed (`type: "call.missed"`,
 * the call log; no `conversationId`, so opening the chat never takes it down). It goes through
 * `postLocalNotification`, so "Show in notifications: Nothing" shows "AnChat" / "Missed call" and
 * never the caller.
 *
 * The notice names no call: the operating system keeps its identifier and data while it shows
 * (on disk on the iPhone, in a bug report's notification dump on Android), so both carry this
 * phone's log tag of the call (`callTag`) instead of its id. With no tag (no key, the phone
 * locked) the identifier is random and the data carries nothing of the call; such a notice is
 * taken down by the Calls tab, which takes them all, not by a sibling's "seen".
 */

import * as Notifications from "expo-notifications";
import { Platform } from "react-native";
import { logger } from "@/infrastructure/logger";
import { CALL_TAG_PATTERN, callTag } from "@/infrastructure/logger/callTag";
import { postLocalNotification } from "@/services/localNotification";
import { generateUUID } from "@/shared/uuid";

/** The Android channel incoming calls ring on (`PushNotificationService`'s "calls"). */
const CALLS_CHANNEL = "calls";

/** The tag of `callId` when there is a real one, else null. */
function realTag(callId: string): string | null {
  const tag = callTag(callId);
  return CALL_TAG_PATTERN.test(tag) ? tag : null;
}

/** The notice's identifier and data: the call's tag, or nothing of the call at all. */
function noticeNaming(callId: string): { identifier: string; data: Record<string, unknown> } {
  const tag = callTag(callId);
  if (CALL_TAG_PATTERN.test(tag)) {
    // MUTATION: the call id in the identifier — the OS keeps it while the notice shows.
    return {
      identifier: `missed-call:${tag.slice(1)}`,
      data: { type: "call.missed", callTag: tag },
    };
  }
  // A fixed word (`#nokey`, `#locked`, ...): the same shape, random, said by name. Not key
  // material: ten hex characters of a v4 UUID (the platform's CSPRNG; the first ten carry no
  // version or variant bits).
  logger.info("call.missed_notice_untagged", { why: tag });
  return {
    identifier: `missed-call:${generateUUID().replace(/-/g, "").slice(0, 10)}`,
    data: { type: "call.missed" },
  };
}

/** Posts the notice; answers its identifier, or null when it could not be posted. */
export async function noticeMissedCall(input: {
  callId: string;
  callerName?: string | null;
}): Promise<string | null> {
  try {
    const { identifier, data } = noticeNaming(input.callId);
    await postLocalNotification({
      identifier,
      title: "Missed call",
      body: input.callerName ? input.callerName : "",
      genericBody: "Missed call",
      data,
      trigger: Platform.OS === "android" ? { channelId: CALLS_CHANNEL } : null,
    });
    logger.info("call.missed_noticed", {});
    return identifier;
  } catch (err) {
    logger.warn("call.missed_notice_failed", {
      error: err instanceof Error ? err.name : "unknown",
    });
    return null;
  }
}

/**
 * Post the missed-call notice, then ask again whether the call is still an unseen miss, and take
 * the notice down if not. The writer decided "a notice is owed" inside its transaction and posts
 * after it; a sibling's `calls.seen` (or this device's own Calls tab) can mark the call seen in
 * between, and its dismissal then ran before there was a notice to dismiss.
 * MUTATION: no second look — a notice of a call already seen stays in the tray.
 */
export async function noticeMissedCallUnlessSeen(
  input: { callId: string; callerName?: string | null },
  stillUnseen: () => Promise<boolean>,
): Promise<void> {
  const posted = await noticeMissedCall(input);
  if (posted === null) return;
  let unseen: boolean;
  try {
    unseen = await stillUnseen();
  } catch (err) {
    // Not known: the notice stays (a notice too many, never a missed call untold).
    logger.warn("call.missed_notice_recheck_failed", {
      error: err instanceof Error ? err.name : "unknown",
    });
    return;
  }
  if (unseen) return;
  // By the identifier just posted: a notice with no tag is matched by nothing else.
  try {
    await Notifications.dismissNotificationAsync(posted);
    logger.info("call.missed_notices_dismissed", { count: 1 });
  } catch (err) {
    logger.warn("call.missed_notices_dismiss_failed", {
      error: err instanceof Error ? err.name : "unknown",
    });
  }
}

/** How long a late ring's notice waits for the mailbox read before it is posted anyway. */
export const LATE_MISSED_NOTICE_BOUND_MS = 15_000;

/**
 * The bound while the app is not in front: iOS suspends it and Android stops its
 * timers soon after a wake, so a longer wait risks the notice never being posted. A brief flash
 * is the lesser evil.
 */
export const LATE_MISSED_NOTICE_BACKGROUND_BOUND_MS = 3_000;

/**
 * How the wait of a late ring's notice ended: the mailbox `read` to its tip, the read `failed`,
 * the `bound` passed first, or the stack `ended` (its lifetime closed, its puller stopped).
 */
export type LateNoticeWait = "read" | "failed" | "bound" | "ended";

/**
 * The notice of a ring this device learned of only after it was over (a ring opened too late or
 * cancelled before it was seated, `CallManager.dropGuard`; a ring the headless judge or the app's
 * inbox settles as past). Its MISSED row is already written (the red dot is right); the notice
 * waits until this device's mailbox has been read once after it, because that read is what
 * carries a sibling's `calls.seen` when the person already saw the call on another device. A
 * device coming back learns the late ring BEFORE that page (the iPhone: the
 * notice was posted, then the sibling's `calls.seen` took it down, a flash of a call already
 * seen). Bounded: a read that fails, a bound that passes or a stack that ends posts it, if the
 * call is still an unseen miss then — a notice too many, never a missed call untold.
 * A ring that rang LIVE here and was missed is not this: the person could have answered it,
 * and its notice goes at once (`noticeMissedCallUnlessSeen`).
 * MUTATION: posted before the wait — the notice of a call seen on a sibling flashes again.
 */
export async function noticeLateMissedCall(
  input: { callId: string; callerName?: string | null },
  deps: {
    /** Waits for the next read of this device's mailbox, at most `boundMs`. */
    mailboxRead: (boundMs: number) => Promise<LateNoticeWait>;
    stillUnseen: () => Promise<boolean>;
    /** The app is in front: the long bound; behind it (or headless), the short one. */
    appActive: () => boolean;
  },
): Promise<void> {
  // MUTATION: the long bound behind — the OS suspends the app inside it and the call goes untold.
  const waited = await deps.mailboxRead(
    deps.appActive() ? LATE_MISSED_NOTICE_BOUND_MS : LATE_MISSED_NOTICE_BACKGROUND_BOUND_MS,
  );
  let unseen = true;
  try {
    unseen = await deps.stillUnseen();
  } catch (err) {
    // Not known: posted (the post's own second look may still take it down).
    logger.warn("call.missed_notice_recheck_failed", {
      error: err instanceof Error ? err.name : "unknown",
    });
  }
  logger.info("call.missed_notice_waited", { waited, posted: unseen });
  // MUTATION: posted whatever — the sibling's `calls.seen` the read brought is ignored.
  if (!unseen) return;
  await noticeMissedCallUnlessSeen(input, deps.stillUnseen);
}

/**
 * Takes the missed-call notices down once the calls are seen (the Calls tab opened,
 * `markMissedCallsSeen`). On Android the launcher's badge is the notices in the tray, so a
 * notice left there kept the badge on until the user cleared it by hand (the Pixel); a message's notice goes when its chat opens, a missed call's never went.
 *
 * `callIds`: only the notices of those calls — the ones another device of the account saw
 * (`MISSED_CALLS_SEEN_ELSEWHERE`); a call missed here after that device looked keeps its notice.
 * A notice is matched by its call's tag, or by the call id an earlier build put in its data: such
 * a notice stays in the tray across an update and cannot be rewritten in place (posting it again
 * would ring again).
 * Absent: every missed-call notice (this device's own Calls tab shows them all).
 * Answers how many went; a refusal of the OS is logged, never thrown at the screen.
 */
export async function dismissMissedCallNotices(callIds?: ReadonlySet<string>): Promise<number> {
  try {
    const presented = await Notifications.getPresentedNotificationsAsync();
    let tags: Set<string> | null = null;
    let dismissed = 0;
    for (const n of presented) {
      const data = n.request.content.data as
        { type?: string; callTag?: unknown; callId?: unknown } | undefined;
      if (data?.type !== "call.missed") continue;
      if (callIds) {
        // Tagged once, and only when a missed-call notice is showing.
        tags ??= new Set([...callIds].map(realTag).filter((t): t is string => t !== null));
        const byTag = typeof data.callTag === "string" && tags.has(data.callTag);
        // MUTATION: the earlier build's match dropped — its notice outlives the call being seen.
        const byOldId = typeof data.callId === "string" && callIds.has(data.callId);
        // MUTATION: the filter dropped — a sibling's ids take down a call it never saw.
        if (!byTag && !byOldId) continue;
      }
      await Notifications.dismissNotificationAsync(n.request.identifier);
      dismissed++;
    }
    if (dismissed > 0) logger.info("call.missed_notices_dismissed", { count: dismissed });
    return dismissed;
  } catch (err) {
    logger.warn("call.missed_notices_dismiss_failed", {
      error: err instanceof Error ? err.name : "unknown",
    });
    return 0;
  }
}
