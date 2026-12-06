/**
 * A new group's FIRST ADMISSION: the `participant.add` that
 * invites the members chosen when the group was created, queued by
 * `createGroup` as the creation's child (`parent_outbox_id`).
 *
 * Told apart from an admin's later admission by that parent, read from the
 * outbox: the same op and the same refusal are two facts — "nobody you chose
 * was added to this group" and "the group you just made has nobody you chose
 * in it" — and the creator is told the second, with the way to add people.
 *
 * THIS IS THE PUBLIC GROUP'S. A private group's first admission is the `invite` link written
 * in its creation's own transaction (`createPrivateGroup`): all or nothing, with no
 * outbox row to refuse and no server to refuse it, so nothing here applies to it.
 */

import type { OutboxRepository } from "@/data/repositories/OutboxRepository";

const CREATE_GROUP_OP = "conversation.create-group";

/**
 * Whether outbox row `outboxId` is a group's first admission. False for any
 * other row, and for one whose parent is no longer in the outbox — then nothing
 * says it was the creation's, and it is told as any admission is.
 */
export async function isGroupFirstAdmission(
  outboxId: string,
  outbox: Pick<OutboxRepository, "findById">,
): Promise<boolean> {
  const row = await outbox.findById(outboxId);
  if (!row || row.op !== "participant.add" || !row.parent_outbox_id) return false;
  const parent = await outbox.findById(row.parent_outbox_id);
  return parent?.op === CREATE_GROUP_OP;
}
