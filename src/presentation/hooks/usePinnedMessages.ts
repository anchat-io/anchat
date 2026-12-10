/**
 * usePinnedMessages — per-conversation reactive view of pinned messages.
 *
 * Drives the PinnedMessageBanner: the newest pin on top + "1/N". Subscribes to a
 * single `pins_changed:${conversationId}` topic (mutations) plus
 * `messages_changed:${conversationId}` (the pinned message's own text/delete
 * changing). conversationId is the EFFECTIVE conversation, so a room shows its
 * own pins.
 *
 * Each pin is enriched with the pinned message's sender + a short preview (the
 * decrypted first line for text, a media label otherwise). Decrypt is cache-first
 * via the same infra.encryption path the chat list uses; a failed decrypt yields
 * an empty preview rather than throwing.
 */

import {
  decryptedTextGeneration,
  onDecryptedTextDropped,
  pinsWithoutText,
  textDroppedSince,
} from "./decryptedText";
import { useCallback, useEffect, useRef, useState } from "react";
import { keepIfSame } from "@/shared/sameList";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import {
  pinMessage as pinMessageUseCase,
  unpinMessage as unpinMessageUseCase,
} from "@/core/use-cases/messages/pins";
import { decryptedFromCache, rememberDecrypted } from "@/presentation/hooks/useMessages";
import { getPinnedViewCache, setPinnedViewCache } from "@/presentation/hooks/pinnedViewCache";
import { HISTORY_UNLOCKED_TOPIC, isHistoryLocked } from "@/presentation/hooks/historyLocked";
import { logger } from "@/infrastructure/logger";
import { peerDisplayName } from "@/shared/formatters/userDisplay";

/** Everything a pin draws, for `keepIfSame`. */
const pinKey = (p: PinnedMessageView): string =>
  `${p.pinId}|${p.messageId}|${p.pinnedBy}|${p.pinnedAt}|${p.sentAt}|${p.senderName}|${p.preview}`;

export interface PinnedMessageView {
  pinId: string;
  messageId: string;
  pinnedBy: string;
  pinnedAt: string;
  /**
   * When the pinned MESSAGE was sent — not when it was pinned.
   *
   * The banner numbers pins and follows the reader's scroll position, and both
   * of those are about where the message sits in the conversation. A message
   * from last week pinned this morning belongs where it was written, so
   * `pinnedAt` would put it in the wrong place in both the ordering and the
   * lookup.
   */
  sentAt: string;
  senderName: string;
  /** Short one-line preview of the pinned message (text or a media label). */
  preview: string;
}

interface UsePinnedMessagesOptions {
  conversationId: string;
  currentUserId: string;
}

interface UsePinnedMessagesReturn {
  pins: PinnedMessageView[];
  loading: boolean;
  pinMessage: (messageId: string) => Promise<void>;
  unpinMessage: (messageId: string) => Promise<void>;
  refresh: () => Promise<void>;
}

function mediaLabel(contentType: string): string {
  switch (contentType) {
    case "IMAGE":
      return "Photo";
    case "VIDEO":
      return "Video";
    case "AUDIO":
      return "Voice message";
    case "FILE":
      return "File";
    default:
      return "Message";
  }
}

export function usePinnedMessages({
  conversationId,
  currentUserId,
}: UsePinnedMessagesOptions): UsePinnedMessagesReturn {
  // Seed from the warm cache so re-opening a chat shows the last-known pins on the
  // first frame; the effect below re-fetches and reconciles against the local DB.
  const [pins, setPins] = useState<PinnedMessageView[]>(() =>
    conversationId ? (getPinnedViewCache(conversationId) ?? []) : [],
  );
  const [loading, setLoading] = useState(false);
  const [refetchSeq, setRefetchSeq] = useState(0);
  const triggerRefetch = useCallback(() => setRefetchSeq(s => s + 1), []);
  const loadedOnce = useRef(false);

  // When the conversation changes without a remount (e.g. switching rooms inside
  // a group), immediately swap to that conversation's cached pins so the banner
  // never briefly shows the previous room's pins while the recompute runs. The
  // lazy useState above already covers the first mount; this covers later swaps.
  useEffect(() => {
    setPins(conversationId ? (getPinnedViewCache(conversationId) ?? []) : []);
  }, [conversationId]);

  // Reactive: pin mutations AND the pinned message's own text/delete changing.
  useEffect(() => {
    if (!conversationId) return;
    let infra: ReturnType<typeof getLocalFirstInfra>;
    try {
      infra = getLocalFirstInfra();
    } catch {
      return;
    }
    const offPins = infra.emitter.on(`pins_changed:${conversationId}`, () => triggerRefetch());
    const offMsgs = infra.emitter.on(`messages_changed:${conversationId}`, () => triggerRefetch());
    // The banner names the pinned message's sender: a profile that lands later
    // says `users_changed` (ProfileSync), and without it the banner kept the
    // placeholder until the next pin.
    const offUsers = infra.emitter.on("users_changed", () => triggerRefetch());
    // A preview drawn while the history was locked opens when the vault does.
    const offUnlocked = infra.emitter.on(HISTORY_UNLOCKED_TOPIC, () => triggerRefetch());
    // The history vault closed and the decrypted text goes (`decryptedText.ts`): the banner's
    // previews now; the vault's opening fetches them again (above).
    const offDropped = onDecryptedTextDropped(() => setPins(prev => pinsWithoutText(prev)));
    return () => {
      offPins();
      offMsgs();
      offUsers();
      offUnlocked();
      offDropped();
    };
  }, [conversationId, triggerRefetch]);

  useEffect(() => {
    if (!conversationId) {
      setPins([]);
      return;
    }
    let cancelled = false;
    let infra: ReturnType<typeof getLocalFirstInfra>;
    try {
      infra = getLocalFirstInfra();
    } catch {
      return;
    }

    const fetch = async (): Promise<void> => {
      // A drop of the decrypted text during this fetch keeps none of what it opened.
      const began = decryptedTextGeneration();
      try {
        // Only the first read is "loading" (the toggle was two chat renders per event).
        if (!loadedOnce.current) setLoading(true);
        const conv = await infra.conversationRepo.findById(conversationId);
        const convType = (conv?.conversation_type ?? "DIRECT") as "DIRECT" | "GROUP" | "CHANNEL";
        const rows = await infra.messagePinRepo.listByConversation(conversationId);
        const views = await Promise.all(
          rows.map(async (pin): Promise<PinnedMessageView | null> => {
            const msg = await infra.messageRepo.findByIdEnriched(pin.message_id);
            if (!msg || msg.deleted_at) return null; // deleted → drop (belt; cascade also removes)
            const senderName = peerDisplayName(msg.sender);
            let preview = "";
            if (msg.content_type === "TEXT") {
              // Cache-first: reuse the shared decrypt cache (same one useMessages
              // fills), so a pinned message already decrypted in the chat window is
              // a cache-hit here instead of a fresh decrypt on every refetch.
              const cached = decryptedFromCache(msg.message_id, msg.version_id);
              if (cached !== undefined) {
                preview = cached;
              } else {
                try {
                  preview = await infra.encryption.decryptMessage(msg.encrypted_content, {
                    conversationId,
                    conversationType: convType,
                    senderUserId: msg.sender_id,
                    viewerUserId: currentUserId,
                  });
                  rememberDecrypted(msg.message_id, msg.version_id, preview, began);
                } catch (err) {
                  // Locked: no text until the unlock, which fetches again.
                  if (isHistoryLocked(err)) {
                    logger.debug("pins.preview_locked", { messageId: msg.message_id });
                  }
                  preview = "";
                }
              }
            } else {
              preview = mediaLabel(msg.content_type);
            }
            return {
              pinId: pin.pin_id,
              messageId: pin.message_id,
              pinnedBy: pin.pinned_by,
              pinnedAt: pin.pinned_at,
              sentAt: msg.sent_at,
              senderName,
              preview: preview.replace(/\s+/g, " ").trim(),
            };
          }),
        );
        if (cancelled) return;
        // OLDEST FIRST, by the message's own position in the conversation.
        //
        // The repository returns pins newest-pinned-first, which is the wrong
        // order for a banner that tracks scrolling: the numbers would not move
        // monotonically as the reader scrolls, and pin #1 would change meaning
        // every time someone pinned something. Ordered this way, #1 is the
        // earliest pinned message in the chat and stays #1 forever.
        //
        // message_id breaks ties so two messages sharing a timestamp cannot
        // swap places between refetches and renumber themselves.
        const ordered = views
          .filter((v): v is PinnedMessageView => v !== null)
          .sort((a, b) =>
            a.sentAt === b.sentAt
              ? a.messageId.localeCompare(b.messageId)
              : a.sentAt < b.sentAt
                ? -1
                : 1,
          );
        const next = textDroppedSince(began) ? pinsWithoutText(ordered) : ordered;
        setPinnedViewCache(conversationId, next);
        setPins(prev => keepIfSame(prev, next, pinKey));
        loadedOnce.current = true;
      } catch {
        if (!cancelled) setPins([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void fetch();
    return () => {
      cancelled = true;
    };
  }, [conversationId, currentUserId, refetchSeq]);

  const pinMessage = useCallback(
    async (messageId: string): Promise<void> => {
      const infra = getLocalFirstInfra();
      await pinMessageUseCase(
        { conversationId, messageId, userId: currentUserId },
        { db: infra.db, pinRepo: infra.messagePinRepo, outbox: infra.outboxRepo },
      );
    },
    [conversationId, currentUserId],
  );

  const unpinMessage = useCallback(
    async (messageId: string): Promise<void> => {
      const infra = getLocalFirstInfra();
      await unpinMessageUseCase(
        { conversationId, messageId, userId: currentUserId },
        { db: infra.db, pinRepo: infra.messagePinRepo, outbox: infra.outboxRepo },
      );
    },
    [conversationId, currentUserId],
  );

  const refresh = useCallback(async (): Promise<void> => {
    triggerRefetch();
  }, [triggerRefetch]);

  return { pins, loading, pinMessage, unpinMessage, refresh };
}
