/**
 * What the screens say of a private group's owner actions, apart from
 * the refusals (`errorMessages.ts`). A private group never asks for the recovery words:
 * the owner key lives on the owner's devices.
 */

/**
 * What the owner's picker says of a private group's heirs. The admin's phone makes its
 * offer by itself once it has seen the promotion (nobody taps for it), so the note
 * asks nothing of anyone.
 */
export const PRIVATE_GROUP_TRANSFER_NOTE =
  "A new admin can take the group once their phone has been online since they were made admin.";

/**
 * A private group on its way out: from the tap until the entry's receipt the
 * group is read-only, and its composer says why.
 */
export const PRIVATE_GROUP_LEAVING_COPY = {
  leave: "Leaving this group…",
  decline: "Declining this invitation…",
} as const;
