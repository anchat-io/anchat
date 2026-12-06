/**
 * useGroupBans — a group's ban list, read from the local database.
 *
 * The list is the admins': `visible` is false for everyone else, and then
 * `bans` is empty whatever this device holds (a plain member's device holds the
 * rows the group's topic carries and shows them to nobody). Admin means an
 * ACCEPTED OWNER or ADMIN row of the group, the right the server reads
 * (oh.BanAuthority).
 *
 * The list's events ride the group's ADMINS' topic (`group/<id>/admins`), which
 * the server serves to its owner and admins alone (a member's
 * device never holds a ban row). An admin follows it from the moment it learns it is
 * one (the promotion it applies, a snapshot); opening the list registers it for a device
 * that learned earlier and asks the sync engine to catch it up (the sanctioned way to
 * learn what changed). Nothing here talks to the network otherwise.
 */

import { freshReader } from "@/infrastructure/sync/deviceOnlyConversation";
import { isPrivateGroupIn } from "@/core/use-cases/groups/privateGroup";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  groupAdminsTopic,
  startAdminTopic,
  type BannedPerson,
} from "@/data/repositories/GroupBanRepository";
import { unbanFromGroup } from "@/core/use-cases/groups/groupBans";
import { banGroupMember } from "@/features/groups/services/banGroupMember";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import { useInfra } from "./useInfraReactivity";

interface UseGroupBansOptions {
  conversationId: string;
  currentUserId: string;
}

interface UseGroupBansReturn {
  /** The viewer is an owner or admin of the group: the only ones shown the list. */
  visible: boolean;
  bans: BannedPerson[];
  /** Ban a person; `alsoBlock` adds the personal block (a second, separate write). */
  ban: (userId: string, alsoBlock: boolean) => Promise<void>;
  unban: (userId: string) => Promise<void>;
}

export function useGroupBans({
  conversationId,
  currentUserId,
}: UseGroupBansOptions): UseGroupBansReturn {
  const infra = useInfra();
  const [bans, setBans] = useState<BannedPerson[]>([]);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!infra || !conversationId || !currentUserId) return;
    let cancelled = false;
    const load = async () => {
      const role = await infra.participantRepo.getAcceptedRole(conversationId, currentUserId);
      const admin = role === "OWNER" || role === "ADMIN";
      const list = admin ? await infra.groupBanRepo.listPeople(conversationId) : [];
      if (cancelled) return;
      setVisible(admin);
      setBans(list);
    };
    const reload = () =>
      void load().catch(err => logger.error("group_bans.load_failed", err, { conversationId }));
    reload();
    const offBans = infra.emitter.on(`group_bans_changed:${conversationId}`, reload);
    const offPeople = infra.emitter.on(`participants_changed:${conversationId}`, reload);
    const offUsers = infra.emitter.on("users_changed", reload);
    // Catch the group's topic up: a failure is said, and the list stays as it is.
    // A private group has no topic on a server to catch up (its ban list is the admins' own
    // state): only a public group's list is read from the network's feed.
    void isPrivateGroupIn(freshReader(infra.db), conversationId)
      .then(priv =>
        priv ? undefined : infra.syncEngine.prioritizeTopic(`conversation/${conversationId}`),
      )
      .catch(err =>
        logger.warn("group_bans.catch_up_failed", { conversationId, error: String(err) }),
      );
    return () => {
      cancelled = true;
      offBans();
      offPeople();
      offUsers();
    };
  }, [infra, conversationId, currentUserId]);

  const ban = useCallback(
    (userId: string, alsoBlock: boolean): Promise<void> =>
      banGroupMember({
        conversationId,
        adminUserId: currentUserId,
        targetUserId: userId,
        alsoBlock,
      }),
    [conversationId, currentUserId],
  );

  const unban = useCallback(
    async (userId: string): Promise<void> => {
      const i = getLocalFirstInfra();
      await unbanFromGroup(
        { conversationId, adminUserId: currentUserId, targetUserId: userId },
        {
          db: i.db,
          conversationRepo: i.conversationRepo,
          participantRepo: i.participantRepo,
          groupBanRepo: i.groupBanRepo,
          outbox: i.outboxRepo,
        },
      );
    },
    [conversationId, currentUserId],
  );

  return useMemo(() => ({ visible, bans, ban, unban }), [visible, bans, ban, unban]);
}
