/**
 * useUnreadAnchor — where the "New messages" divider goes, resolved in ONE read.
 *
 * The divider needs two local-DB facts: this user's read cursor, and the
 * sent_at of the message it points at. Those used to be fetched by two effects,
 * each behind its own `await import("@/infrastructure/CompositionRoot")`, one
 * feeding the other:
 *
 *   focus effect  -> import -> participantRepo.find -> setUnreadCursorMsgId
 *   freeze effect -> import -> SELECT sent_at        -> setUnreadAnchorId
 *   messagesWithSeparators recomputes and splices the divider MID-LIST
 *
 * Four serial hops after the rows were already painted, and the divider then
 * arrived by moving every row below it. That is what the owner sees as "the
 * messages come first, then the divider, and it jumps".
 *
 * It is one query now (`findUnreadBoundary`, one row) behind a static
 * import, so the boundary lands with — or one read after — the rows rather than
 * three commits later.
 *
 * The behaviours below were each paid for by a shipped bug. They are the point
 * of this file, not incidental detail.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useFocusEffect } from "expo-router";
import type { Message } from "@/db/types";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import { anchorForBoundary, boundaryFromRow, type UnreadBoundary } from "@/shared/unreadDivider";

interface UseUnreadAnchorOptions {
  /** The conversation actually being rendered — the room when one is selected. */
  conversationId: string;
  userId: string | null | undefined;
  visibleMessages: Message[];
  /**
   * The lowest position the chat's window shows (0 at the start of the
   * conversation), null before its first read. The divider is placed
   * only once the window reaches the read cursor: a first unread message below
   * the window is not in `visibleMessages`, and placing against what is would
   * put the divider above the wrong message. The screen opens the window there
   * (`showFromSeq`) and the divider follows.
   */
  windowFloorSeq: number | null;
  /**
   * Called ONCE per open, after the boundary read has resolved — successfully
   * or not.
   *
   * This exists to keep an ordering that used to be implicit in the statement
   * order of one async block: the cursor MUST be read before `markAsRead`
   * advances it, or the boundary reads back as "everything read" and the
   * divider never appears at all. Hanging the caller's markAsRead off this
   * callback states that dependency instead of leaving it to the shape of a
   * file someone will reorganise.
   */
  onBoundaryResolved?: () => void;
}

interface UseUnreadAnchorReturn {
  /** The message the divider renders above, or null for no divider. */
  unreadAnchorId: string | null;
  /** Drop the divider — the user has read down to the newest message. */
  dismissAnchor: () => void;
  /**
   * False until the boundary read for THIS open has come back.
   *
   * Anything that advances the read cursor must wait for it. `onBoundaryResolved`
   * covers the once-per-open call; this covers the other writer — the effect
   * that re-runs markAsRead whenever a new message arrives while focused, which
   * on a cold open can fire the moment the window lands and beat the read.
   */
  boundaryResolved: boolean;
  /** The read boundary of this open, once read; what the screen opens the window at. */
  boundary: UnreadBoundary | null;
}

export function useUnreadAnchor({
  conversationId,
  userId,
  visibleMessages,
  windowFloorSeq,
  onBoundaryResolved,
}: UseUnreadAnchorOptions): UseUnreadAnchorReturn {
  const [unreadAnchorId, setUnreadAnchorId] = useState<string | null>(null);
  const [boundaryResolved, setBoundaryResolved] = useState(false);
  const [boundary, setBoundary] = useState<UnreadBoundary | null>(null);
  const floorRef = useRef(windowFloorSeq);
  useEffect(() => {
    floorRef.current = windowFloorSeq;
  }, [windowFloorSeq]);

  // Which conversation the in-flight / completed read belongs to.
  //
  // Switching the General channel to a room changes conversationId WITHOUT a
  // screen blur, and the read is async, so one started for the previous room
  // can resolve after the switch. Without this tag the divider anchors against
  // the OTHER conversation's cursor — a false "New messages" that persists.
  const readForConvRef = useRef<string | null>(null);
  // The boundary, once known, held across renders so the placement below can
  // retry when the rows arrive.
  const boundaryRef = useRef<UnreadBoundary | null>(null);
  // The anchor is placed once per open, so the divider does not walk down the
  // list as markAsRead advances the cursor under a reader.
  const placedRef = useRef(false);
  // Latest rows. Written in an EFFECT, never during render: React can begin a
  // render and discard it, and a ref written during that render survives where
  // the commit does not.
  const messagesRef = useRef(visibleMessages);
  useEffect(() => {
    messagesRef.current = visibleMessages;
  }, [visibleMessages]);

  const onResolvedRef = useRef(onBoundaryResolved);
  useEffect(() => {
    onResolvedRef.current = onBoundaryResolved;
  }, [onBoundaryResolved]);

  const place = useCallback(() => {
    if (placedRef.current) return;
    const boundary = boundaryRef.current;
    if (!boundary) return; // boundary not known yet
    const rows = messagesRef.current;
    // The window has not loaded. Stay unplaced so the effect below can try
    // again when the rows land, rather than freezing on an empty list.
    if (rows.length === 0) return;
    // The window does not reach the cursor yet: the first unread message is
    // below it. Stay unplaced until the screen has opened the window there.
    if (boundary.kind === "after") {
      const floor = floorRef.current;
      if (floor === null || floor > boundary.seq + 1) return;
    }
    placedRef.current = true;
    setUnreadAnchorId(anchorForBoundary(rows, userId, boundary));
  }, [userId]);

  // Read the boundary once per (open, conversation).
  useFocusEffect(
    useCallback(() => {
      let cancelled = false;

      if (conversationId && userId && readForConvRef.current !== conversationId) {
        readForConvRef.current = conversationId;
        const captureConv = conversationId;

        void (async () => {
          let boundary: UnreadBoundary;
          try {
            boundary = boundaryFromRow(
              await getLocalFirstInfra().participantRepo.findUnreadBoundary(captureConv, userId),
            );
          } catch (err) {
            // A failed read must not masquerade as "never read" and flash a
            // full divider. No divider for this open; the next visit re-reads
            // and self-heals.
            logger.warn("unread.boundary_read_failed", {
              conversationId: captureConv,
              error: err instanceof Error ? err.message : String(err),
            });
            boundary = { kind: "none" };
          }

          // Still the conversation this read was started for?
          if (cancelled || readForConvRef.current !== captureConv) return;
          boundaryRef.current = boundary;
          setBoundary(boundary);
          place();
          // Only now may anything advance the cursor.
          setBoundaryResolved(true);
          onResolvedRef.current?.();
        })();
      }

      return () => {
        cancelled = true;
        // Re-arm for the next visit, so it recomputes against the cursor as it
        // stands then instead of staying frozen at this open's position.
        readForConvRef.current = null;
        boundaryRef.current = null;
        placedRef.current = false;
        setUnreadAnchorId(null);
        setBoundaryResolved(false);
        setBoundary(null);
      };
    }, [conversationId, userId, place]),
  );

  // The boundary can resolve before the window does — one indexed row reads
  // faster than the enriched window query. Place the divider as soon as both
  // exist rather than waiting for another visit.
  useEffect(() => {
    place();
  }, [visibleMessages, windowFloorSeq, place]);

  const dismissAnchor = useCallback(() => setUnreadAnchorId(null), []);

  return { unreadAnchorId, dismissAnchor, boundaryResolved, boundary };
}
