/**
 * useChatMessageJump — every way the chat is taken to one message: a push or a
 * deep link, the pinned bar, a search result, a quoted message, the unread
 * reaction and mention pills.
 *
 * One path for all of them. A message the list shows is scrolled to. Any other
 * one REPLACES the window: `showAroundMessage` renders the range that holds it,
 * around it — fetching the context first when this device does not hold it —
 * and the list, remounted on that window, is scrolled to it ONCE. From there
 * the reader pages outward in both directions.
 *
 * What this replaced, and why it could not work: the window was "the newest
 * N", grown until it reached back far enough, and the scroll walked the
 * measured frontier towards an index that kept moving as the gap above the
 * target filled. The target landed, and then the rows inserted above it moved
 * it — or the newest N stopped reaching it and it left the list under the
 * reader.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import * as Haptics from "expo-haptics";
import type { Message } from "@/db/types";
import { logger } from "@/infrastructure/logger";
import type { JumpAnchor } from "@/features/chats/jumpViewPosition";
import type { FollowHoldTicket } from "@/features/chats/followHold";
import type { JumpOutcome } from "@/presentation/hooks/useMessages.types";

interface MessageItem {
  type: "message" | "date_separator" | "unread_separator";
  key: string;
  data: Message | Date | null;
}

interface UseChatMessageJumpOptions {
  messagesWithSeparators: MessageItem[];
  /** Replace the window with the range holding the message, around it. */
  showAroundMessage: (messageId: string) => Promise<JumpOutcome>;
  /**
   * Told when a jump cannot land, and why: the message does not exist
   * (`missing`), or it could not be fetched (`failed`) — two facts the screen
   * says differently.
   */
  onJumpUnavailable?: (outcome: Exclude<JumpOutcome, "shown">) => void;
  scrollToMessage: (
    messageId: string,
    items: MessageItem[] | (() => MessageItem[]),
    animated?: boolean,
    /** Which part of the message the jump means — see jumpLanding. */
    anchor?: JumpAnchor,
    /** Told once whether the scroll landed — when this jump releases its hold. */
    onDone?: (outcome: "landed" | "failed") => void,
  ) => void;
  /**
   * Hold the chat's automatic follow of the newest message for one jump, from
   * the moment it starts until it has landed; returns that jump's release
   * (followHold.ts). Never holds the scroll-to-bottom button.
   */
  holdFollow: () => FollowHoldTicket;
  markReactionsAsSeen: (timestamp: string) => void;
  markMentionsAsSeen: (timestamp: string) => void;
}

interface UnreadItem {
  message_id: string;
  created_at?: string;
  sent_at?: string;
}

type JumpKind = "pin" | "mention" | "reaction" | "reply" | null;

/** A jump whose window has been replaced and whose one scroll is still to come. */
interface PendingJump {
  messageId: string;
  kind: JumpKind;
  anchor: JumpAnchor;
  /** Run once the scroll is issued — the seen-cursors a pill jump advances. */
  onLanded?: () => void;
  /** This jump's hold on the automatic follow. */
  follow: FollowHoldTicket;
}

// How many renders the replaced window gets to show the target before the wait
// is abandoned. `showAroundMessage` resolves once the list holds the window, so
// this is the commit it takes to reach the FlatList — bounded so a jump can
// never sit on the spinner forever.
const MAX_LIST_CATCHUP_RUNS = 10;
// Long enough for the list remounted on the new window to lay out its first
// rows, which is where the target sits (`JUMP_CONTEXT_ABOVE`).
const SCROLL_AFTER_REWINDOW_MS = 250;
const INDICATOR_AFTER_SCROLL_MS = 350;
// How long a jump keeps the automatic follow held after its scroll was issued:
// the animated scroll (iOS ≈ 300 ms, Android 250 ms) and the landing indicator
// that follows it (INDICATOR_AFTER_SCROLL_MS), so a message arriving while the
// list is still moving to the target does not carry it to the bottom.
const FOLLOW_HOLD_AFTER_SCROLL_MS = INDICATOR_AFTER_SCROLL_MS + 400;

function anchorFor(kind: JumpKind): JumpAnchor {
  // A reaction row sits at the bubble's BOTTOM, a mention near its TOP;
  // centring a long message put either far outside the readable band.
  return kind === "mention" ? "start" : kind === "reaction" ? "end" : "message";
}

export function useChatMessageJump({
  messagesWithSeparators,
  showAroundMessage,
  onJumpUnavailable,
  scrollToMessage,
  holdFollow,
  markReactionsAsSeen,
  markMentionsAsSeen,
}: UseChatMessageJumpOptions) {
  // Per-SOURCE jump indicators so effects never cross-trigger (a reply jump must
  // not fire the reaction pulse; a mention shows its own indicator, not the
  // invisible glow):
  //  - jumpIndicator: the "pop" — pushpin for a pinned-message jump, @ for a
  //    mention jump.
  //  - reactionHighlightId: the MessageReactions emoji pulse — reaction jumps ONLY.
  const [jumpIndicator, setJumpIndicator] = useState<{
    id: string;
    kind: "pin" | "mention";
  } | null>(null);
  const [reactionHighlightId, setReactionHighlightId] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingJump | null>(null);
  const [isJumpingToMessage, setIsJumpingToMessage] = useState(false);
  const catchupRunsRef = useRef(0);
  // The jumps that already replaced their window because the in-list scroll
  // could not reach the target; a second failure for one is given up on, said.
  const rewindowedRef = useRef<Set<string>>(new Set());
  // The replaced window's one scroll, waiting SCROLL_AFTER_REWINDOW_MS. In a
  // ref, never an effect's cleanup: the effect that arms it clears `pending` in
  // the same run, and the re-render that follows ran the cleanup and cancelled
  // the scroll — no scroll, no indicator, no seen cursor, `isJumpingToMessage`
  // left true. Cleared only by a newer jump or the unmount.
  const scrollTimerRef = useRef<{
    timer: ReturnType<typeof setTimeout>;
    jump: PendingJump;
  } | null>(null);
  // Every jump is a generation; a window replacement that resolves after a
  // newer jump began does nothing.
  const generationRef = useRef(0);
  // The settle timers that release a landed jump's hold, cleared on unmount.
  const releaseTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  useEffect(() => {
    const releaseTimers = releaseTimersRef.current;
    return () => {
      if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current.timer);
      scrollTimerRef.current = null;
      for (const timer of releaseTimers) clearTimeout(timer);
      releaseTimers.clear();
    };
  }, []);

  /** The release a jump hands its scroll: once it landed, after the settle; at once otherwise. */
  const releaseWhenSettled = useCallback((follow: FollowHoldTicket) => {
    return (outcome: "landed" | "failed") => {
      if (outcome !== "landed") {
        follow.release();
        return;
      }
      const timer = setTimeout(() => {
        releaseTimersRef.current.delete(timer);
        follow.release();
      }, FOLLOW_HOLD_AFTER_SCROLL_MS);
      releaseTimersRef.current.add(timer);
    };
  }, []);

  /**
   * A newer jump began: the older one's waiting scroll is cancelled and its
   * state ended here (its hold passes to the newer jump's `take`), so nothing
   * of it lands in the middle of the newer one.
   */
  const supersede = useCallback(() => {
    generationRef.current += 1;
    const armed = scrollTimerRef.current;
    if (armed) {
      clearTimeout(armed.timer);
      scrollTimerRef.current = null;
      armed.jump.follow.release();
      logger.info("jump.superseded", { messageId: armed.jump.messageId });
    }
    setPending(null);
    setIsJumpingToMessage(false);
  }, []);

  // The list as it is NOW, not as it was when the jump started. Updated in an
  // EFFECT, not during render: React can begin a render and discard it, and a
  // ref written during that render survives where the commit does not — which
  // is precisely "scrollToIndex out of range: requested index 58 is out of 0 to
  // 55".
  const itemsRef = useRef(messagesWithSeparators);
  useEffect(() => {
    itemsRef.current = messagesWithSeparators;
  }, [messagesWithSeparators]);
  const liveItems = useCallback(() => itemsRef.current, []);

  // The screen's answer to a jump that cannot land, read when it is needed: the
  // screen hands a new function on every render, and as a dependency it would
  // give every handler below — each row's quote tap among them — a new identity
  // on every render. The newest one is still the one called. Written during
  // render, unlike `itemsRef` above: a discarded render leaves behind only an
  // equivalent callback (it shows an alert), never a list the commit does not
  // hold, and an effect would leave a jump that fails before it runs telling the
  // previous render's callback.
  const onJumpUnavailableRef = useRef(onJumpUnavailable);
  onJumpUnavailableRef.current = onJumpUnavailable;

  const findMessageIndex = useCallback((targetId: string, items: MessageItem[]) => {
    return items.findIndex(
      item => item.type === "message" && (item.data as Message).message_id === targetId,
    );
  }, []);

  // Fire the indicator matching the jump source, then auto-clear.
  const fireJumpIndicator = useCallback((id: string, kind: JumpKind) => {
    if (kind === "reply") {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      return;
    }
    if (!kind) {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      return;
    }
    // A tap of haptic feedback the moment the jump lands, on every jump kind.
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    if (kind === "reaction") {
      setReactionHighlightId(id);
      setTimeout(() => setReactionHighlightId(null), 2000);
    } else {
      setJumpIndicator({ id, kind });
      setTimeout(() => setJumpIndicator(null), 1500);
    }
  }, []);

  /**
   * Replace the window around the target, then hand it to the completion effect.
   * Takes its own hold on the follow (a new owner: an earlier jump's release no
   * longer ends it), released when its scroll has landed or the jump ends.
   */
  const rewindow = useCallback(
    async (target: Omit<PendingJump, "follow">): Promise<void> => {
      const generation = generationRef.current;
      const jump: PendingJump = { ...target, follow: holdFollow() };
      setIsJumpingToMessage(true);
      let outcome: JumpOutcome;
      try {
        outcome = await showAroundMessage(jump.messageId);
      } catch (error) {
        jump.follow.release();
        if (generation === generationRef.current) setIsJumpingToMessage(false);
        throw error;
      }
      logger.info("jump.window", { messageId: jump.messageId, outcome });
      if (generation !== generationRef.current) {
        // A newer jump owns the screen; this one ends without a scroll.
        jump.follow.release();
        logger.info("jump.window_superseded", { messageId: jump.messageId });
        return;
      }
      if (outcome === "shown") {
        catchupRunsRef.current = 0;
        setPending(jump);
        return;
      }
      setIsJumpingToMessage(false);
      jump.follow.release();
      onJumpUnavailableRef.current?.(outcome);
    },
    [showAroundMessage, holdFollow],
  );

  /** The one entry every jump goes through. */
  const jump = useCallback(
    (messageId: string, kind: JumpKind, onLanded?: () => void) => {
      const anchor = anchorFor(kind);
      const index = findMessageIndex(messageId, itemsRef.current);
      logger.info("jump.start", {
        messageId,
        index,
        listLen: itemsRef.current.length,
        source: kind ?? "target",
      });
      supersede();
      if (index !== -1) {
        rewindowedRef.current.delete(messageId);
        // An in-window jump holds the automatic follow too: a message landing in
        // this beat (the mention's own arrival arms it) scrolled to the bottom
        // on top of the landing.
        const follow = holdFollow();
        scrollToMessage(messageId, liveItems, true, anchor, releaseWhenSettled(follow));
        setTimeout(() => {
          fireJumpIndicator(messageId, kind);
          onLanded?.();
        }, INDICATOR_AFTER_SCROLL_MS);
        return;
      }
      rewindowedRef.current.add(messageId);
      void rewindow({ messageId, kind, anchor, onLanded });
    },
    [
      findMessageIndex,
      supersede,
      scrollToMessage,
      holdFollow,
      releaseWhenSettled,
      liveItems,
      fireJumpIndicator,
      rewindow,
    ],
  );

  /**
   * The scroll could not reach a message the list holds: it has never been laid
   * out (`onScrollToIndexFailed`). The window is replaced around it, where it
   * sits within the first rows the list lays out, and scrolled to once. Never
   * walked to: a walk along the measured frontier is what crawled 143 rows
   * while the rows under it moved.
   */
  const handleUnreachable = useCallback(
    (messageId: string) => {
      if (rewindowedRef.current.has(messageId)) {
        logger.warn("jump.scroll_unreachable_after_rewindow", { messageId });
        rewindowedRef.current.delete(messageId);
        setIsJumpingToMessage(false);
        return;
      }
      rewindowedRef.current.add(messageId);
      void rewindow({ messageId, kind: null, anchor: "message" });
    },
    [rewindow],
  );

  // The replaced window has reached the list: scroll to the target once.
  useEffect(() => {
    if (!pending) return;
    const index = findMessageIndex(pending.messageId, messagesWithSeparators);
    if (index === -1) {
      if (catchupRunsRef.current < MAX_LIST_CATCHUP_RUNS) {
        catchupRunsRef.current += 1;
        return;
      }
      // Bounded, so this cannot hang — and a LIST problem, not a missing
      // message: the window was read with the target in it.
      logger.warn("jump.list_never_showed", {
        messageId: pending.messageId,
        listLen: messagesWithSeparators.length,
        runs: catchupRunsRef.current,
      });
      setPending(null);
      setIsJumpingToMessage(false);
      pending.follow.release();
      return;
    }
    logger.info("jump.pending_found", { messageId: pending.messageId, index });
    const jumpNow = pending;
    setPending(null);
    if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current.timer);
    const timer = setTimeout(() => {
      scrollTimerRef.current = null;
      // The hold was taken before the window's fetch; restarted here, where
      // the scroll is issued, so a slow fetch cannot have used its bound up.
      jumpNow.follow.renew();
      scrollToMessage(
        jumpNow.messageId,
        liveItems,
        true,
        jumpNow.anchor,
        releaseWhenSettled(jumpNow.follow),
      );
      setIsJumpingToMessage(false);
      jumpNow.onLanded?.();
      setTimeout(
        () => fireJumpIndicator(jumpNow.messageId, jumpNow.kind),
        INDICATOR_AFTER_SCROLL_MS,
      );
    }, SCROLL_AFTER_REWINDOW_MS);
    scrollTimerRef.current = { timer, jump: jumpNow };
  }, [
    pending,
    messagesWithSeparators,
    findMessageIndex,
    scrollToMessage,
    releaseWhenSettled,
    liveItems,
    fireJumpIndicator,
  ]);

  // Unread reaction pill: the OLDEST unread reaction's message.
  const handleUnreadReactionPress = useCallback(
    async (unreadReactions: UnreadItem[]) => {
      const oldest = unreadReactions[0];
      if (!oldest) return;
      const seenAt = (oldest.created_at || "").replace(" ", "T");
      jump(oldest.message_id, "reaction", () => markReactionsAsSeen(seenAt));
    },
    [jump, markReactionsAsSeen],
  );

  // Unread mention pill: the OLDEST unread mention.
  const handleUnreadMentionPress = useCallback(
    async (unreadMentions: UnreadItem[]) => {
      const oldest = unreadMentions[0];
      if (!oldest) return;
      const seenAt = (oldest.sent_at || "").replace(" ", "T");
      jump(oldest.message_id, "mention", () => markMentionsAsSeen(seenAt));
    },
    [jump, markMentionsAsSeen],
  );

  // A quoted message: wherever it is, including far outside the window.
  // By id: a quote whose original this device does not hold has no
  // row to hand over, and still jumps (`showAroundMessage` fetches it).
  const scrollToOriginalMessage = useCallback(
    (originalMessageId: string) => {
      jump(originalMessageId, "reply");
    },
    [jump],
  );

  /**
   * Jump to a specific message by id — a push tap, a deep link, the pinned bar,
   * a search result. THE public entry point; its
   * signature stays.
   *
   * `pin`: show the pushpin when it lands. No seen-cursor is advanced: the
   * message itself is the read target, and the receipt cursor advances through
   * the ordinary viewing path.
   */
  const jumpToTargetMessage = useCallback(
    (messageId: string, opts?: { pin?: boolean }) => {
      jump(messageId, opts?.pin ? "pin" : null);
    },
    [jump],
  );

  return {
    jumpIndicator,
    reactionHighlightId,
    isJumpingToMessage,
    handleUnreadReactionPress,
    handleUnreadMentionPress,
    scrollToOriginalMessage,
    jumpToTargetMessage,
    handleUnreachable,
    findMessageIndex,
  };
}
