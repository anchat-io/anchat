import { useEffect, useState } from "react";

import { isPrivateGroupIn } from "@/core/use-cases/groups/privateGroup";
import { logger } from "@/infrastructure/logger";
import { freshReader } from "@/infrastructure/sync/deviceOnlyConversation";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { chatProtectionKindOf, type ChatProtectionKind } from "@/shared/chatProtectionCopy";

/**
 * Which kind of chat the encryption notice's sheet speaks for.
 *
 * A DM is known from its type. A group's kind is its `crypto_model`, fixed at
 * creation and inherited by its rooms, asked through `isPrivateGroupIn` — the one
 * place the user actions ask it — on the write connection, so the answer is the
 * committed row's. It is asked only once the screen holds the conversation's type,
 * which it read from that same local row, so the row it asks about exists.
 *
 * Null until it is known: the sheet waits rather than name the wrong kind. A failed
 * read is logged by name and leaves it unknown; it is never guessed.
 */
export function useChatProtectionKind(
  conversationId: string | undefined,
  conversationType: string | null | undefined,
): ChatProtectionKind | null {
  const infra = useInfra();
  const isGroup = conversationType === "GROUP" || conversationType === "CHANNEL";
  const [privateGroup, setPrivateGroup] = useState<{ id: string; value: boolean } | null>(null);

  useEffect(() => {
    if (!isGroup || !conversationId || !infra) return;
    let live = true;
    isPrivateGroupIn(freshReader(infra.db), conversationId).then(
      value => {
        if (live) setPrivateGroup({ id: conversationId, value });
      },
      error => {
        logger.error("chat.protection_kind_read_failed", {
          conversationId,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    );
    return () => {
      live = false;
    };
  }, [isGroup, conversationId, infra]);

  return chatProtectionKindOf({
    conversationType,
    // An answer read for another conversation is not this one's.
    privateGroup: privateGroup && privateGroup.id === conversationId ? privateGroup.value : null,
  });
}
