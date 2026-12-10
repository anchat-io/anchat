/**
 * useQuotedMessages — the quotes of the replies on screen whose original is not
 * in the rendered window (the reader and its rules are
 * `quotedMessages.ts`).
 *
 * Reads the local database only: one row by id, decrypted cache-first through
 * the same cache the chat window fills (`decryptedFromCache`), read again when
 * `messages_changed:<conversation>` names that message (or names none). A message
 * this device does not hold is a stub that still jumps — never a missing quote.
 */

import { decryptedTextGeneration, onDecryptedTextDropped } from "./decryptedText";
import { useEffect, useMemo, useReducer } from "react";

import type { Message } from "@/db/types";
import { logger } from "@/infrastructure/logger";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { decryptedFromCache, rememberDecrypted } from "@/presentation/hooks/useMessages";
import { QuotedMessageReader, type QuotedState } from "./quotedMessages";
import { HISTORY_UNLOCKED_TOPIC, isHistoryLocked } from "./historyLocked";

export function useQuotedMessages(input: {
  conversationId: string | null | undefined;
  viewerUserId: string | null | undefined;
  /** The quoted ids the window does not hold. */
  missingIds: readonly string[];
}): (messageId: string) => QuotedState | undefined {
  const { conversationId, viewerUserId, missingIds } = input;
  const infra = useInfra();
  const [version, bump] = useReducer((n: number) => n + 1, 0);

  // One reader per conversation (and infra): what it read is the conversation's.
  const reader = useMemo(() => {
    if (!infra || !conversationId || !viewerUserId) return null;
    // The conversation's type, read once: the decrypt's context, as the chat's own.
    let typeRead: Promise<"DIRECT" | "GROUP" | "CHANNEL"> | null = null;
    const conversationType = () =>
      (typeRead ??= infra.conversationRepo.findById(conversationId).then(c => {
        if (!c) throw new Error("the quoted message's conversation is not held");
        return c.conversation_type as "DIRECT" | "GROUP" | "CHANNEL";
      }));
    return new QuotedMessageReader(
      {
        read: async id => (await infra.messageRepo.findById(id)) as unknown as Message | null,
        open: async (messageId, row) => {
          const cached = decryptedFromCache(messageId, row.version_id);
          if (cached !== undefined) return cached;
          const began = decryptedTextGeneration();
          const text = await infra.encryption.decryptMessage(row.encrypted_content, {
            conversationId,
            conversationType: await conversationType(),
            senderUserId: row.sender_id,
            viewerUserId,
          });
          rememberDecrypted(messageId, row.version_id, text, began);
          return text;
        },
        isLocked: isHistoryLocked,
        onFailed: (messageId, stage, err) =>
          logger.warn("quote.read_failed", {
            messageId,
            stage,
            error: err instanceof Error ? err.message : String(err),
          }),
      },
      bump,
    );
  }, [infra, conversationId, viewerUserId]);

  const wanted = missingIds.join("\n");
  useEffect(() => {
    if (reader && wanted) reader.want(wanted.split("\n"));
  }, [reader, wanted]);

  useEffect(() => {
    if (!reader || !infra || !conversationId) return;
    const offChanged = infra.emitter.on(
      `messages_changed:${conversationId}`,
      (p?: { messageId?: string }) => reader.changed(p?.messageId),
    );
    // The history vault opened: every quote is read again, the locked ones open.
    const offUnlocked = infra.emitter.on(HISTORY_UNLOCKED_TOPIC, () => reader.changed());
    // The history vault closed and the decrypted text goes (`decryptedText.ts`).
    const offDropped = onDecryptedTextDropped(() => reader.dropText());
    return () => {
      offChanged();
      offUnlocked();
      offDropped();
    };
  }, [reader, infra, conversationId]);

  // A new function per answer, so the list's memoised rows see a change.
  return useMemo(
    () => (messageId: string) => reader?.get(messageId),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [reader, version],
  );
}
