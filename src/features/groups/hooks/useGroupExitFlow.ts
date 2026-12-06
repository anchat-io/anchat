/**
 * useGroupExitFlow — the ONE canonical "leave / delete / transfer-then-leave"
 * flow for a group, shared by every entry point (chat-list swipe + group-info).
 *
 * Decision keys on OWNERSHIP (conversations.created_by — the single owner
 * authority, mirrored by the delete-apply gate + leaveOrDeleteGroup):
 *   - owner WITH other admins → open the "choose a new owner" transfer modal
 *     (transfer + leave atomically), or delete instead.
 *   - owner ALONE (no admins)  → delete the group for everyone.
 *   - admin / member           → self-leave (fans out participant.removed).
 *
 * Both screens render the returned `<TransferOwnershipModal {...modalProps} />`
 * so the picker and the decision live in exactly one place — no dual path.
 *
 * A PRIVATE group (the group is its log) adds two things, all here:
 *   - the owner's transfer is a root action under the owner key this device holds (no
 *     recovery words), and the chosen admin must have offered first
 *     (`GROUP_TRANSFER_WITHOUT_OFFER`, said by name with where the admin offers);
 *   - the owner never leaves (`GROUP_OWNER_CANNOT_LEAVE`, said by name).
 * Only the owner deletes a private group, as any other (as on main):
 * `deletePrivateGroup` refuses anyone else.
 */

import { showAlert } from "@/shared/alert";
import { useCallback, useMemo, useState } from "react";
import type { User } from "@/db/types";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import {
  leaveOrDeleteGroup as leaveOrDeleteGroupUseCase,
  transferGroupOwnership as transferGroupOwnershipUseCase,
} from "@/core/use-cases/groups";
import { deleteConversation as deleteConversationUseCase } from "@/core/use-cases/conversations";
import { groupFlowsOf } from "@/core/use-cases/groups/groupFlowsRuntime";
import { isPrivateGroupIn } from "@/core/use-cases/groups/privateGroup";
import { freshReader } from "@/infrastructure/sync/deviceOnlyConversation";
import { logger } from "@/infrastructure/logger";
import { formatUserError, humanizePrivateGroupError } from "@/shared/errorMessages";
import { PRIVATE_GROUP_TRANSFER_NOTE } from "@/shared/privateGroupCopy";

interface UseGroupExitFlowOptions {
  userId: string | null;
  /** Fired after a successful leave / delete / transfer (navigation / refresh). */
  onExit?: () => void;
}

interface PendingTransfer {
  conversationId: string;
  candidates: User[];
  /** A private group's heir must have offered first: the picker says so. */
  privateGroup: boolean;
}

/**
 * Say a failed group action by name. `GROUP_OWNER_CANNOT_LEAVE` and
 * `GROUP_TRANSFER_WITHOUT_OFFER` carry their own words.
 */
function alertGroupActionFailure(err: unknown, code: string, message: string): void {
  logger.warn("groups.exit_action_failed", {
    site: code,
    error: err instanceof Error ? err.message : String(err),
    code: (err as { code?: unknown })?.code ?? null,
  });
  showAlert("Error", formatUserError(humanizePrivateGroupError(err, { message, code })));
}

interface UseGroupExitFlowReturn {
  /** Entry point: decide + prompt for a group conversation (swipe or button). */
  requestGroupExit: (conversationId: string) => Promise<void>;
  /** Spread onto <TransferOwnershipModal /> — the shared owner picker. */
  transferModal: {
    visible: boolean;
    candidates: User[];
    note: string | null;
    onSelect: (newOwnerId: string) => void;
    onDeleteInstead: () => void;
    onClose: () => void;
  };
}

export function useGroupExitFlow({
  userId,
  onExit,
}: UseGroupExitFlowOptions): UseGroupExitFlowReturn {
  const [pending, setPending] = useState<PendingTransfer | null>(null);

  const runDelete = useCallback(
    async (conversationId: string) => {
      if (!userId) return;
      const infra = getLocalFirstInfra();
      try {
        // Best-effort attachment cleanup (parity with the group-info delete).
        const mod = await import("@/core/use-cases/attachments/forgetAttachments");
        await mod.forgetAttachmentsForConversation(conversationId);
      } catch {
        // non-fatal
      }
      await deleteConversationUseCase(
        { conversationId, userId },
        {
          db: infra.db,
          conversationRepo: infra.conversationRepo,
          participantRepo: infra.participantRepo,
          outbox: infra.outboxRepo,
          closeDm: infra.closeDm,
        },
      );
      onExit?.();
    },
    [userId, onExit],
  );

  const runLeave = useCallback(
    async (conversationId: string) => {
      if (!userId) return;
      const infra = getLocalFirstInfra();
      await leaveOrDeleteGroupUseCase(
        { conversationId, userId },
        {
          db: infra.db,
          conversationRepo: infra.conversationRepo,
          participantRepo: infra.participantRepo,
          outbox: infra.outboxRepo,
        },
      );
      onExit?.();
    },
    [userId, onExit],
  );

  const runTransfer = useCallback(
    async (conversationId: string, newOwnerId: string) => {
      if (!userId) return;
      const infra = getLocalFirstInfra();
      await transferGroupOwnershipUseCase(
        { conversationId, ownerUserId: userId, newOwnerUserId: newOwnerId },
        {
          db: infra.db,
          conversationRepo: infra.conversationRepo,
          participantRepo: infra.participantRepo,
          roomRepo: infra.roomRepo,
          outbox: infra.outboxRepo,
        },
      );
      onExit?.();
    },
    [userId, onExit],
  );

  const requestGroupExit = useCallback(
    async (conversationId: string) => {
      if (!userId) return;
      const infra = getLocalFirstInfra();
      const conv = await infra.conversationRepo.findById(conversationId);
      if (!conv) return;

      const isOwner = conv.created_by === userId;

      // Members / admins just leave — the group continues for everyone else.
      if (!isOwner) {
        showAlert("Leave Group", "Are you sure you want to leave this group?", [
          { text: "Cancel", style: "cancel" },
          {
            text: "Leave",
            style: "destructive",
            onPress: () => {
              // A private group's owner is refused by name (GROUP_OWNER_CANNOT_LEAVE).
              runLeave(conversationId).catch(err =>
                alertGroupActionFailure(err, "GRP-009", "Couldn't leave the group. Try again."),
              );
            },
          },
        ]);
        return;
      }

      // Owner: offer to hand ownership to an ADMIN before leaving; if there is
      // no other admin, leaving deletes the group for everyone.
      const rows = await infra.participantRepo.listActive(conversationId);
      const adminIds = rows
        .filter(r => r.user_id !== userId && r.role === "ADMIN")
        .map(r => r.user_id);
      // userRepo.findById returns the full UserRow (a superset of the User shape
      // the picker's MemberItem reads); drop missing rows and widen to User[].
      const loaded = await Promise.all(adminIds.map(id => infra.userRepo.findById(id)));
      const candidates = loaded.filter(u => u != null) as unknown as User[];

      if (candidates.length > 0) {
        const privateGroup = await isPrivateGroupIn(freshReader(infra.db), conversationId);
        setPending({ conversationId, candidates, privateGroup });
        return;
      }

      showAlert(
        "Delete Group",
        "You're the only admin, so this will delete the group for everyone. This cannot be undone.",
        [
          { text: "Cancel", style: "cancel" },
          {
            text: "Delete",
            style: "destructive",
            onPress: () => {
              runDelete(conversationId).catch(err =>
                alertGroupActionFailure(err, "GRP-008", "Couldn't delete the group. Try again."),
              );
            },
          },
        ],
      );
    },
    [userId, runLeave, runDelete],
  );

  const transferModal = useMemo(
    () => ({
      visible: pending !== null,
      candidates: pending?.candidates ?? [],
      note: pending?.privateGroup ? PRIVATE_GROUP_TRANSFER_NOTE : null,
      onSelect: (newOwnerId: string) => {
        const conversationId = pending?.conversationId;
        setPending(null);
        if (!conversationId) return;
        // GROUP_TRANSFER_WITHOUT_OFFER says where the admin offers.
        runTransfer(conversationId, newOwnerId).catch(err =>
          alertGroupActionFailure(err, "GRP-007", "Couldn't transfer ownership. Try again."),
        );
      },
      onDeleteInstead: () => {
        const conversationId = pending?.conversationId;
        setPending(null);
        if (!conversationId) return;
        runDelete(conversationId).catch(err =>
          alertGroupActionFailure(err, "GRP-008", "Couldn't delete the group. Try again."),
        );
      },
      onClose: () => setPending(null),
    }),
    [pending, runTransfer, runDelete],
  );

  return {
    requestGroupExit,
    transferModal,
  };
}
