/**
 * The link preview of the draft, asked for while the person types.
 *
 * The send never waits on the network: the preview of the text's first link is
 * made here, once the typing has settled for `COMPOSER_PREVIEW_SETTLE_MS`, and
 * the send takes it only if it is ready (`takeReadyLinkPreview`). While it is
 * ready the composer draws it above the field, so the person sees what the
 * message will carry before they send it, and its × sends the link without one:
 * the dismissal is this draft's (`DraftPreviewDismissal`), kept here
 * while the draft keeps that link, and the send asks `withoutLinkPreview`.
 *
 * While the preview is on its way the composer draws a loading card in the
 * same place (`draftLinkPreviewLoading`), so the person knows one is coming
 * before they send; its × is the same dismissal and stops the fetch. The send
 * still waits for nothing: a link sent before its preview is ready goes
 * without one. A fetch that ends with no preview, or fails, leaves no card.
 *
 * The fetch is the account's and this screen's: asked
 * for under `accountId`, let go when the draft's link changes and when the
 * composer unmounts. A fetch that FAILED is not an answer: the next settled
 * keystroke asks again. With Settings → Link previews off (or not read
 * yet) nothing is asked and no card is drawn.
 *
 * `onDraftTextChange` is stable and sets no state per keystroke: the screen
 * re-renders only when the card to draw changes.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { DraftPreviewDismissal } from "@/features/chats/services/draftPreviewDismissal";
import {
  abandonLinkPreview,
  linkPreviewState,
  readyLinkPreview,
  requestLinkPreview,
  subscribeLinkPreviews,
  type LinkPreview,
} from "@/features/chats/services/linkPreview";
import {
  linkPreviewsAllowed,
  loadLinkPreviewSetting,
  subscribeLinkPreviewSetting,
} from "@/features/chats/services/linkPreviewSetting";
import { extractFirstUrl } from "@/shared/linkPreviewParse";

/** The draft's link is asked for once the text has not changed for this long. */
export const COMPOSER_PREVIEW_SETTLE_MS = 800;

export function useComposerLinkPreview(accountId: string | null | undefined): {
  onDraftTextChange: (text: string) => void;
  draftLinkPreview: LinkPreview | null;
  /** The draft's link whose preview is still on its way: a loading card is drawn. */
  draftLinkPreviewLoading: { url: string } | null;
  /** The card's ×: this draft's link is sent without a preview. */
  dismissDraftLinkPreview: () => void;
  /** Whether the send of `text` is the draft whose card the person removed. */
  withoutLinkPreview: (text: string) => boolean;
} {
  const [url, setUrl] = useState<string | null>(null);
  const [preview, setPreview] = useState<LinkPreview | null>(null);
  /** The asked-for link while its fetch is on its way; a string, so an unchanged one sets nothing. */
  const [loadingUrl, setLoadingUrl] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The link this composer asked for (and holds), for this account. */
  const asked = useRef<{ owner: string; url: string } | null>(null);
  const owner = accountId ?? null;
  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  const dismissal = useRef(new DraftPreviewDismissal()).current;

  /** Let go of what this composer asked for: its fetch aborted. */
  const letGo = useCallback(() => {
    if (asked.current) abandonLinkPreview(asked.current.owner, asked.current.url);
    asked.current = null;
  }, []);

  const onDraftTextChange = useCallback(
    (text: string) => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      // The draft keeps the link whose card the person removed: nothing is
      // asked for it, and no card is drawn.
      if (dismissal.onDraftText(ownerRef.current, text)) return;
      const next = extractFirstUrl(text);
      const current = asked.current;
      // The same link, still held (on its way or answered): nothing to do. One
      // whose fetch failed is not held, and is asked again below.
      if (
        next !== null &&
        current?.url === next &&
        current.owner === ownerRef.current &&
        linkPreviewState(current.owner, next) !== "absent"
      ) {
        return;
      }
      // Another link, or none: the card drawn is not this draft's any more, and
      // the fetch of a link the person has left is stopped.
      if (current && current.url !== next) letGo();
      setUrl(null);
      if (next === null) return;
      timer.current = setTimeout(() => {
        timer.current = null;
        const who = ownerRef.current;
        if (!who || !linkPreviewsAllowed()) return;
        asked.current = { owner: who, url: next };
        requestLinkPreview(who, next);
        setUrl(next);
      }, COMPOSER_PREVIEW_SETTLE_MS);
    },
    [letGo, dismissal],
  );

  useEffect(() => {
    void loadLinkPreviewSetting();
  }, []);

  useEffect(() => {
    const read = () => {
      setPreview(url && owner ? (readyLinkPreview(owner, url) ?? null) : null);
      setLoadingUrl(
        url && owner && linkPreviewsAllowed() && linkPreviewState(owner, url) === "pending"
          ? url
          : null,
      );
    };
    read();
    const offPreviews = subscribeLinkPreviews(read);
    const offSetting = subscribeLinkPreviewSetting(read);
    return () => {
      offPreviews();
      offSetting();
    };
  }, [url, owner]);

  // Another account on this screen: what the last one asked for is let go.
  useEffect(() => letGo, [owner, letGo]);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const dismissDraftLinkPreview = useCallback(() => {
    const current = asked.current;
    if (!current) return;
    dismissal.dismiss(current.owner, current.url);
    // Its fetch (if on its way) is stopped and its answer let go: the card is gone.
    letGo();
    setUrl(null);
  }, [dismissal, letGo]);

  const withoutLinkPreview = useCallback(
    (text: string) => dismissal.covers(ownerRef.current, text),
    [dismissal],
  );

  const draftLinkPreviewLoading = useMemo(
    () => (loadingUrl ? { url: loadingUrl } : null),
    [loadingUrl],
  );

  return {
    onDraftTextChange,
    draftLinkPreview: preview,
    draftLinkPreviewLoading,
    dismissDraftLinkPreview,
    withoutLinkPreview,
  };
}
