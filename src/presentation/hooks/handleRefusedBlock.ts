/**
 * A block or unblock the server refused for good (tickets 3173, 3179):
 * what it names no longer exists, or — the case that matters — it was decided
 * without knowing another device's later change to the pair (`stale_write`).
 * Its intent goes (a block's; an unblock has none left), and the pair is brought
 * to what the server holds by the blocks reconcile: a late block of a pair
 * another device unblocked stays unblocked here, a late unblock of a pair
 * blocked again stays blocked. A group block also left the group here first, and
 * the server's membership is the truth now. Called by useOutboxFailureHandler
 * for the block ops, a stale one included.
 */

import { showAlert } from "@/shared/alert";

import { dropRefusedBlock, GROUP_BLOCK_KEPT_MEMBERSHIP, isBlockOp } from "@/core/use-cases/blocks";
import { OWNER_MUST_TRANSFER_OR_DELETE } from "@/core/use-cases/groupState/departureSigning";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import { reconcileBlocks } from "@/infrastructure/sync/reconcileBlocks";
import { reconcileConversationParticipants } from "@/infrastructure/sync/reconcileConversations";
import { formatUserError } from "@/shared/errorMessages";

interface RefusedBlockOp {
  op: string;
  reason?: string | null;
  conversationId: string | null;
  outboxId: string;
}

/** The account whose op it was: the owner its payload names. */
async function ownerOf(outboxId: string): Promise<string> {
  const row = await getLocalFirstInfra().outboxRepo.findById(outboxId);
  if (!row) throw new Error(`refused block op: outbox row ${outboxId} is gone`);
  const payload = JSON.parse(row.payload) as { blocker_user_id?: unknown; user_id?: unknown };
  const owner = payload.blocker_user_id ?? payload.user_id;
  if (typeof owner !== "string") throw new Error(`refused block op ${outboxId} names no owner`);
  return owner;
}

export async function handleRefusedBlock(payload: RefusedBlockOp): Promise<void> {
  if (!isBlockOp(payload.op)) return;
  const infra = getLocalFirstInfra();
  try {
    const outcome = await dropRefusedBlock(payload.op, payload.outboxId, {
      db: infra.db,
      blockRepo: infra.blockRepo,
      outbox: infra.outboxRepo,
    });
    // Out of attempts, not refused: the next boot sends it again, and the
    // intent stays until then.
    if (outcome === "parked") {
      logger.info("outbox_failure.block_parked_until_boot", { op: payload.op });
      return;
    }
    if (payload.op === "block.group" && payload.conversationId) {
      await settleRefusedGroupBlock(payload.reason, payload.conversationId);
    }
    // The pair is what the server holds, whoever decided it last.
    await reconcileBlocks(infra, await ownerOf(payload.outboxId));
  } catch (err) {
    logger.error("outbox_failure.block_refusal_error", err, {
      op: payload.op,
      outboxId: payload.outboxId,
    });
  }
}

/** A group block refused: the leave it rode did not happen either, and the
 *  server's membership is the truth now. */
async function settleRefusedGroupBlock(
  reason: string | null | undefined,
  conversationId: string,
): Promise<void> {
  if (reason === OWNER_MUST_TRANSFER_OR_DELETE) {
    showAlert(
      "Couldn't block the group",
      formatUserError({
        message: "You're the group's owner. Hand it over to an admin, or delete the group.",
        code: "GRP-013",
      }),
    );
  }
  await reconcileConversationParticipants(getLocalFirstInfra(), conversationId);
}

/**
 * A group was blocked but its leave was stale — the member's row had moved
 * since this device saw it (a re-invitation, a role change) — so they are
 * still in it. The device left locally when it blocked; it takes the group's
 * membership from the server and says so.
 */
async function handleGroupBlockKeptMembership(conversationId: string): Promise<void> {
  const infra = getLocalFirstInfra();
  try {
    await reconcileConversationParticipants(infra, conversationId);
  } catch (err) {
    logger.error("outbox_failure.group_block_membership_reconcile_error", err, { conversationId });
  }
  showAlert(
    "Group blocked — you're still in it",
    formatUserError({
      message:
        "The group changed while you were blocking it, so you weren't removed. Leave it again if you want to.",
      code: "GRP-015",
    }),
  );
}

/** Listen for a group blocked while its member stayed in it. Returns the off. */
export function onGroupBlockKeptMembership(emitter: {
  on: (topic: string, fn: (payload: unknown) => void) => () => void;
}): () => void {
  return emitter.on(GROUP_BLOCK_KEPT_MEMBERSHIP, payload => {
    const conversationId = (payload as { conversationId?: unknown } | undefined)?.conversationId;
    if (typeof conversationId === "string") void handleGroupBlockKeptMembership(conversationId);
  });
}
