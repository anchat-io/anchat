/**
 * usePrivacyExceptions — read and write per-conversation exceptions to Ghost
 * Trail and Voice Mask and Wallet Cloak.
 *
 * The exceptions table is the audit: it holds a row only for conversations
 * where something has actually been given up. That is what makes "where am I
 * exposed?" answerable, and it is why the settings screens read from here
 * rather than from a flag hanging off each conversation.
 *
 * A private group's exception is the account's own record, a deposit to its members and the
 * presence flags of their doors, never the server's op.
 *
 * A write names ONE flag. The use case merges it over the stored row, and the
 * server does the same with what it holds, so no screen can restate — and
 * thereby undo — another feature's exception.
 */

import { useCallback, useEffect, useState } from "react";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useInfra } from "./useInfraReactivity";
import { setConversationPrivacyException } from "@/core/use-cases/conversations";
import { setWalletCloakExempt } from "@/core/use-cases/wallets/contactWallets";
import {
  exceptionIsAccountRecord,
  setGhostTrailExempt,
  setVoiceMaskExempt,
} from "@/core/use-cases/dm/contactSignals";
import { isPrivateGroupIn } from "@/core/use-cases/groups/privateGroup";
import { setPrivateGroupException } from "@/core/use-cases/groups/privateGroupFlows";
import { groupFlowsOf } from "@/core/use-cases/groups/groupFlowsRuntime";
import { walletCloakDeps } from "@/features/walletCloak/walletCloakDeps";
import type {
  ConversationPrivacyExceptionRow,
  PrivacyExceptionFlag,
} from "@/data/repositories/ConversationPrivacyExceptionRepository";
import { logger } from "@/infrastructure/logger";

export function usePrivacyExceptions(userId: string | null | undefined) {
  const [exceptions, setExceptions] = useState<Map<string, ConversationPrivacyExceptionRow>>(
    new Map(),
  );
  const [loading, setLoading] = useState(true);

  /**
   * `fresh` after THIS device's own write, plain otherwise.
   *
   * The read connection is separate from the write one and does not guarantee
   * read-your-own-write, so reloading straight after a commit could
   * return the pre-write rows — the exception looked like it had not saved, and
   * appeared only when an unrelated `conversations_changed` forced another
   * read. Sync applies and the initial mount stay on the normal read: they are
   * not reading back something this process just committed, and routing every
   * render-path read to the write handle would serialise it behind the sync
   * write stream, which is what the split connection exists to avoid.
   */
  const load = useCallback(
    async (fresh = false) => {
      if (!userId) {
        setExceptions(new Map());
        setLoading(false);
        return;
      }
      try {
        const infra = getLocalFirstInfra();
        const rows = await infra.privacyExceptionRepo.listForUser(userId, fresh);
        setExceptions(new Map(rows.map(r => [r.conversation_id, r])));
      } catch (err) {
        logger.warn("privacy_exceptions.load_failed", {
          err: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setLoading(false);
      }
    },
    [userId],
  );

  const liveInfra = useInfra();
  useEffect(() => {
    void load();
    if (!liveInfra) return;
    // The same event the repository emits on write, so a change made on
    // another device lands here too rather than only on the next mount.
    return liveInfra.emitter.on("conversations_changed", () => void load());
  }, [load, liveInfra]);

  const setException = useCallback(
    async (conversationId: string, flag: PrivacyExceptionFlag, value: boolean) => {
      if (!userId) return;
      const infra = getLocalFirstInfra();
      const conversation = await infra.conversationRepo.findById(conversationId);
      if (exceptionIsAccountRecord(flag, conversation?.conversation_type ?? null)) {
        // A DM's exception is the account's record: the
        // server holds no DM to store it on. Wallet Cloak answers the contact's
        // wallets, and Voice Mask stays on this account's devices — the contact is
        // never told of it. No exception moves presence: it follows Ghost Trail alone.
        const deps = walletCloakDeps(infra);
        if (flag === "walletCloakExempt") {
          await setWalletCloakExempt({ conversationId, value }, deps);
        } else if (flag === "ghostTrailExempt") {
          await setGhostTrailExempt({ conversationId, value }, deps);
        } else {
          await setVoiceMaskExempt({ conversationId, value }, deps);
        }
        await load(true);
        return;
      }
      if (await isPrivateGroupIn(infra.db, conversationId)) {
        // A private group's exception is the account's own record (`group-exempt`) and a
        // `group.exempt` deposit to its members: the server holds no such group to store it on and refuses the op.
        await setPrivateGroupException(groupFlowsOf(), {
          conversationId,
          flag,
          value,
        });
        await load(true);
        return;
      }
      await setConversationPrivacyException(
        { conversationId, userId, flag, value },
        {
          db: infra.db,
          privacyExceptionRepo: infra.privacyExceptionRepo,
          outbox: infra.outboxRepo,
        },
      );
      await load(true);
    },
    [userId, load],
  );

  return { exceptions, loading, setException };
}
