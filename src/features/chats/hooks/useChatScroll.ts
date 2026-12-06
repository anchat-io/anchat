/**
 * useChatScroll Hook
 * Manages chat list scrolling behavior
 * Extracted from ChatScreen.tsx
 */

import { useCallback, useRef, useEffect, RefObject } from "react";
import { FlatList } from "react-native";
import { logger } from "@/infrastructure/logger";
import {
  landingWithinClamp,
  type JumpAnchor,
  type MeasuredCell,
} from "@/features/chats/jumpViewPosition";
import { FollowHold, type FollowHoldTicket } from "@/features/chats/followHold";

interface ScrollToIndexFailedInfo {
  index: number;
  highestMeasuredFrameIndex: number;
  averageItemLength: number;
}

export type ScrollOutcome = "landed" | "failed";

interface UseChatScrollReturn {
  flatListRef: RefObject<FlatList | null>;
  scrollToBottom: () => void;
  scrollToMessage: (
    messageId: string,
    messages: any[] | (() => any[]),
    animated?: boolean,
    /**
     * Which part of the message the reader came for. Omitted means the message
     * itself, which is what a reply, a pinned bar or a push tap means.
     */
    anchor?: JumpAnchor,
    /**
     * Told once how the scroll ended: issued against a measured row
     * (`landed`), or not (`failed`: no such row, gone, never mounted, out of
     * range, or unmeasured — the last one handed to the window replacement).
     * What lets a jump release its hold on the follow when it has landed.
     */
    onDone?: (outcome: ScrollOutcome) => void,
  ) => void;
  /** Wire straight to the FlatList's `onScrollToIndexFailed`. */
  handleScrollToIndexFailed: (info: ScrollToIndexFailedInfo) => void;
  /**
   * Hold the AUTOMATIC follow of the newest message for one jump; returns that
   * jump's release (see followHold.ts). Never holds `scrollToBottom`.
   */
  holdFollow: () => FollowHoldTicket;
  /** The reader dragged the list: any jump's hold on the follow ends now. */
  releaseFollowHold: () => void;
}

// Attempts while the list is still mounting or committing the rows the jump
// asked for. Not a walk: each attempt re-resolves the index against the list
// as it is by then, and an index the list holds but has not laid out is not
// retried at all (see handleScrollToIndexFailed).
const MAX_SCROLL_ATTEMPTS = 8;
// The wait before the first attempt, for the rows the jump asked for to commit.
const SCROLL_SETTLE_MS = 200;
// The slowest retry schedule below (out of range: 200 ms × attempt number).
const SCROLL_RETRY_STEP_MS = 200;

/**
 * The longest a jump may hold the automatic follow. It is released
 * by the jump itself once it landed; this bound only ends a hold whose release
 * never came, so it is the longest a jump can legitimately take to land:
 * the settle wait, every retry of the slowest schedule
 * (200 × (1 + … + MAX_SCROLL_ATTEMPTS) = 7.2 s), and one second for the
 * animated scroll and the landing indicator (350 ms) after it.
 */
export const FOLLOW_HOLD_BOUND_MS =
  SCROLL_SETTLE_MS +
  (SCROLL_RETRY_STEP_MS * MAX_SCROLL_ATTEMPTS * (MAX_SCROLL_ATTEMPTS + 1)) / 2 +
  1000;

/**
 * What the list has measured of row `index`, read from VirtualizedList — the
 * same numbers its own `scrollToIndex` formula uses, so the clamp correction
 * (`landingWithinClamp`) works in the list's own terms.
 *
 * RN exposes no public getter for a cell's frame, so this reads the instance
 * fields `scrollToIndex` reads (`_listRef._listMetrics.getCellMetrics`,
 * `_listRef._scrollMetrics.visibleLength`); `tests/specs/chat-jump-clamp.test.ts`
 * holds the installed react-native to that shape. Three answers, kept apart:
 * the metrics; `null`, the row has not been laid out exactly (the scroll then
 * goes as asked and RN reports an unmeasured row itself); `"unreadable"`, the
 * internals moved — said in the log by the caller, never read as "unmeasured".
 */
type ListInternals = {
  _listRef?: {
    props?: unknown;
    _listMetrics?: {
      getCellMetrics?: (index: number, props: unknown) => MeasuredCell | null | undefined;
    };
    _scrollMetrics?: { visibleLength?: number };
  };
};
function readMeasuredCell(
  list: FlatList,
  index: number,
): { cell: MeasuredCell; visibleLength: number } | null | "unreadable" {
  const inner = (list as unknown as ListInternals)._listRef;
  const getCellMetrics = inner?._listMetrics?.getCellMetrics;
  const visibleLength = inner?._scrollMetrics?.visibleLength;
  if (!inner || typeof getCellMetrics !== "function" || typeof visibleLength !== "number") {
    return "unreadable";
  }
  const cell = getCellMetrics.call(inner._listMetrics, index, inner.props);
  if (!cell || visibleLength <= 0) return null;
  return { cell: { offset: cell.offset, length: cell.length }, visibleLength };
}

export function useChatScroll(
  messagesLength: number,
  isJumping: boolean = false,
  lastMessageId?: string,
  isScrolledUp: boolean = false,
  /**
   * How a jumped-to message should land, given which part of it was jumped to.
   *
   * A ref holding a FUNCTION, not a number, for two reasons that pull the same
   * way: the caller recomputes the band from a measured height on every render
   * and this hook must not re-create `scrollToMessage` each time — the jump
   * machinery below keys its retries off a stable identity — and the answer now
   * depends on the anchor, which is only known when the jump is made.
   *
   * Omitted, it is the frame's centre. That is what this used to hardcode, and
   * it is wrong wherever the frame is taller than what the reader can see —
   * see the caller for why.
   */
  jumpLandingRef?: {
    current: (anchor: JumpAnchor) => { viewPosition: number; viewOffset: number };
  },
  /**
   * Told when a scroll asked for a message the list holds but has never laid
   * out. The jump hook replaces the window around it, where it is
   * among the first rows the remounted list lays out, and scrolls once. A ref,
   * because the jump hook is built after this one and takes its scroll.
   */
  onUnreachableRef?: { current: ((messageId: string) => void) | null },
): UseChatScrollReturn {
  const flatListRef = useRef<FlatList>(null);
  const prevLastMessageId = useRef<string | undefined>(lastMessageId);
  const prevLength = useRef(messagesLength);
  // The button and the send call this: never held by a jump.
  const scrollToBottom = useCallback(() => {
    if (flatListRef.current && messagesLength > 0) {
      // Use a slightly longer timeout to ensure layout is ready
      setTimeout(() => {
        flatListRef.current?.scrollToOffset({ offset: 0, animated: true });
      }, 150);
    }
  }, [messagesLength]);

  // Read when a hold ends, after the renders that moved it: the latest
  // committed values (written in an effect, never during render).
  const isScrolledUpRef = useRef(isScrolledUp);
  const messagesLengthRef = useRef(messagesLength);
  useEffect(() => {
    isScrolledUpRef.current = isScrolledUp;
    messagesLengthRef.current = messagesLength;
  }, [isScrolledUp, messagesLength]);
  // The automatic follow's own timer, so an unmount clears it.
  const followTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // The AUTOMATIC follow of a new message. Asked about the hold twice: when it
  // is scheduled, and when it fires — a message that arrived just before the
  // pill was tapped has its scroll already scheduled, and must not land on top
  // of the jump. A follow the hold suppressed is owed, and run when
  // the jump's hold ends if the reader is still at the bottom.
  const followHoldRef = useRef<FollowHold | null>(null);
  const followNewestRef = useRef<() => void>(() => undefined);
  if (followHoldRef.current === null) {
    followHoldRef.current = new FollowHold(() => {
      if (isScrolledUpRef.current) {
        logger.info("chat.follow_owed_dropped", { reason: "scrolled_up" });
        return;
      }
      followNewestRef.current();
    });
  }
  const followHold = followHoldRef.current;

  const followNewest = useCallback(() => {
    if (!flatListRef.current || messagesLengthRef.current === 0) return;
    if (followHold.held) {
      followHold.markOwed();
      return;
    }
    if (followTimerRef.current !== null) clearTimeout(followTimerRef.current);
    followTimerRef.current = setTimeout(() => {
      followTimerRef.current = null;
      if (followHold.held) {
        logger.info("chat.follow_held_by_jump");
        followHold.markOwed();
        return;
      }
      flatListRef.current?.scrollToOffset({ offset: 0, animated: true });
    }, 150);
  }, [followHold]);
  useEffect(() => {
    followNewestRef.current = followNewest;
  }, [followNewest]);

  // Unmount: neither the hold's bound nor a scheduled follow outlives the list.
  useEffect(
    () => () => {
      followHold.dispose();
      if (followTimerRef.current !== null) clearTimeout(followTimerRef.current);
      followTimerRef.current = null;
    },
    [followHold],
  );

  const holdFollow = useCallback(() => followHold.take(FOLLOW_HOLD_BOUND_MS), [followHold]);
  const releaseFollowHold = useCallback(() => followHold.releaseAll(), [followHold]);

  // A scroll that is waiting to hear whether it landed.
  //
  // scrollToIndex has TWO failure modes and they are not symmetric
  // (@react-native/virtualized-lists, VirtualizedList.js):
  //
  //   index >= itemCount            -> invariant THROWS   -> the catch retries
  //   index > highestMeasuredIndex  -> onScrollToIndexFailed, RETURNS, no throw
  //
  // The second one is silent, so the slot below is what lets the failure
  // handler know which jump it failed. It is published BEFORE the call
  // because RN invokes the handler SYNCHRONOUSLY from inside scrollToIndex — by
  // the time the call returns, the handler has already run.
  const pendingScrollRef = useRef<{
    token: number;
    messageId: string;
    attempt: number;
    onDone?: (outcome: ScrollOutcome) => void;
  } | null>(null);
  const scrollTokenRef = useRef(0);

  // `animated` defaults to true (the jump UX for reactions/mentions/deep-links).
  // Pass false to position WITHOUT the slide animation — used by the unread
  // "New messages" open so the chat appears already at the divider.
  /**
   * `items` may be a live GETTER rather than a snapshot, and callers whose list
   * can change under them should pass one.
   *
   * The index used to be resolved once, then reused by the timeout below and by
   * all three retries. When the list changed in between — the read window
   * resizing while a jump is in flight — every attempt failed on the same stale
   * number and the fallback guessed an offset from it:
   *
   *   scrollToIndex out of range: requested index 60 is out of 0 to 55
   *
   * Re-resolving per attempt is what makes the retries mean anything: each one
   * asks where the message is NOW.
   */
  const scrollToMessage = useCallback(
    (
      messageId: string,
      items: any[] | (() => any[]),
      animated: boolean = true,
      anchor: JumpAnchor = "message",
      onDone?: (outcome: ScrollOutcome) => void,
    ) => {
      let told = false;
      const done = (outcome: ScrollOutcome) => {
        if (told) return;
        told = true;
        onDone?.(outcome);
      };
      const resolve = () => {
        const list = typeof items === "function" ? items() : items;
        if (!list || list.length === 0) return -1;
        return list.findIndex(item => {
          if (item.message_id === messageId) return true;
          if (item.type === "message" && item.data?.message_id === messageId) return true;
          return false;
        });
      };

      // NOT gated on `flatListRef.current` up front. A jump can arrive before
      // the list exists — tapping a notification mounts the screen and issues
      // the jump while the app is still coming to the foreground — and the old
      // guard dropped it silently, with no retry and nothing in the log. Three
      // taps produced three "Jumping to push target message" lines and no
      // scroll at all. Readiness is part of the retry now.
      const entryIndex = resolve();
      if (entryIndex === -1) {
        // The caller asked for a message the list does not contain. Was silent —
        // no log, no retry — so a jump that died here was indistinguishable from
        // one that scrolled perfectly.
        logger.info("jump.scroll_no_index", { messageId });
        done("failed");
        return;
      }
      logger.info("jump.scroll_start", { messageId, index: entryIndex });

      // Increased timeout for better compatibility with older devices (XR)
      // and to ensure rendering is complete
      setTimeout(() => {
        const performScroll = (retryCount = 0) => {
          const index = resolve();
          if (index === -1) {
            // Gone from the list between attempts — deleted, or the window
            // moved past it. Scrolling to where it USED to be would land the
            // user somewhere arbitrary, which is worse than not moving.
            pendingScrollRef.current = null;
            logger.info("jump.scroll_vanished", { messageId, attempt: retryCount });
            done("failed");
            return;
          }
          if (!flatListRef.current) {
            // Still mounting. Wait rather than give up — this is the common
            // case for a cold push tap, not an error. The room-switch skeleton
            // UNMOUNTS the FlatList, so this is a normal beat of a room jump.
            if (retryCount < MAX_SCROLL_ATTEMPTS) {
              setTimeout(() => performScroll(retryCount + 1), 150 * (retryCount + 1));
            } else {
              pendingScrollRef.current = null;
              logger.warn("jump.scroll_never_mounted", { messageId });
              done("failed");
            }
            return;
          }

          const token = ++scrollTokenRef.current;
          pendingScrollRef.current = { token, messageId, attempt: retryCount, onDone: done };
          try {
            const asked = jumpLandingRef?.current(anchor) ?? {
              viewPosition: 0.5,
              viewOffset: 0,
            };
            // Corrected for the list's clamp, which turned a mention within the
            // first screenful into a scroll BACK into older messages.
            const measured = readMeasuredCell(flatListRef.current, index);
            if (measured === "unreadable") {
              logger.warn("jump.cell_metrics_unreadable", { messageId, index });
            }
            const landing =
              measured === null || measured === "unreadable"
                ? asked
                : landingWithinClamp(asked, measured.cell, measured.visibleLength);
            flatListRef.current?.scrollToIndex({
              index,
              animated,
              viewPosition: landing.viewPosition,
              viewOffset: landing.viewOffset,
            });
          } catch (error) {
            logger.warn("jump.scroll_out_of_range", {
              messageId,
              index,
              attempt: retryCount,
              error: error instanceof Error ? error.message : String(error),
            });

            if (retryCount < MAX_SCROLL_ATTEMPTS) {
              // Retry with a delay. Each attempt re-resolves the index, so this
              // is genuinely a new question rather than the same one repeated.
              setTimeout(
                () => performScroll(retryCount + 1),
                SCROLL_RETRY_STEP_MS * (retryCount + 1),
              );
            } else {
              // NO offset guess. It used to fall back to `index * 120`, which
              // for index 58 is 6960px against a content length of 4367 — past
              // the end of the list, landing the user nowhere near the message
              // and with no way to tell that is what happened. Staying put is
              // honest; the message is still there to scroll to.
              logger.warn("jump.scroll_gave_up", { messageId, index, reason: "out_of_range" });
              done("failed");
            }
          }
          // The handler clears the slot when it consumes it. Token still ours
          // means it never fired: the scroll reached a measured frame, so this
          // is the ONE place a jump can be called landed. Anything else in this
          // function is a failure, and every one of them now says so.
          if (pendingScrollRef.current?.token === token) {
            pendingScrollRef.current = null;
            logger.info("jump.scroll_landed", { messageId, index, attempt: retryCount });
            done("landed");
          }
        };

        performScroll();
      }, SCROLL_SETTLE_MS);
    },
    [],
  );

  /**
   * The index was in range but past the last MEASURED frame, so RN declined to
   * scroll and said so here instead of throwing.
   *
   * NOT WALKED. This used to scroll to the far edge of what was
   * measured and try again, a frontier walk towards an index that moved while
   * it walked — the rows of a filling gap were inserted under it, and on device
   * one jump crawled 143 rows. A jump whose target the list has not laid out
   * replaces the window around the target instead (`onUnreachableRef`): in the
   * remounted list it sits within the first rows laid out, and one scroll
   * reaches it.
   *
   * It never re-attempts `info.index` itself: that index was captured at
   * failure time, and retrying it threw for real, uncaught.
   */
  const handleScrollToIndexFailed = useCallback(
    (info: ScrollToIndexFailedInfo) => {
      const pending = pendingScrollRef.current;
      pendingScrollRef.current = null;
      // No pending jump: an internal scroll (auto-scroll on a new message,
      // maintainVisibleContentPosition) hit an unmeasured frame. Nobody waits.
      if (!pending) return;
      logger.info("jump.scroll_unmeasured", {
        messageId: pending.messageId,
        wanted: info.index,
        frontier: info.highestMeasuredFrameIndex,
        attempt: pending.attempt,
      });
      onUnreachableRef?.current?.(pending.messageId);
      // After the hand-over: the window replacement takes its own hold first,
      // so this jump's release finds the hold no longer its own.
      pending.onDone?.("failed");
    },
    [onUnreachableRef],
  );

  // Smarter auto-scroll:
  // Only scroll to bottom if:
  // 1. A NEW message arrived (lastMessageId changed)
  // 2. AND no jump is in progress — a remote one (`isJumping`) or any jump
  //    holding the follow until it has landed (`followNewest`)
  // 3. AND we are NOT currently scrolled up (viewing old messages)
  useEffect(() => {
    const isNewMessage = lastMessageId !== prevLastMessageId.current;

    // CRITICAL FIX: If user is scrolled up, do NOT trigger any scroll logic
    // which causes the "small jump" when new messages arrive.
    if (isNewMessage && !isJumping && !isScrolledUp && messagesLength > prevLength.current) {
      followNewest();
    }

    prevLastMessageId.current = lastMessageId;
    prevLength.current = messagesLength;
  }, [messagesLength, lastMessageId, isJumping, isScrolledUp, followNewest]);

  return {
    flatListRef,
    scrollToBottom,
    scrollToMessage,
    handleScrollToIndexFailed,
    holdFollow,
    releaseFollowHold,
  };
}
