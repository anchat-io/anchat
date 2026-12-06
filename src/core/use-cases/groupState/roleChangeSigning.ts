/**
 * A promotion, a demotion and an owner's hand-over carry their own link on the
 * group's chain, signed by the OUTBOX as they are sent, and the server writes
 * the two in one transaction — the same machinery as an admission's
 * (`admissionSigning`): the signing request rides in the payload under the same
 * key, a lost position is signed again on the head that won, and a signature
 * that never will be fails the op, visibly.
 *
 * Why carried. A member's role lives in two places: the chain, which every member
 * judges the next act by (only a manager adds or removes, only the owner moves a
 * role), and the server's rows, which the server gates on and the screens draw.
 * A role moved in the rows alone leaves an admin every member refuses, or a
 * demoted admin every member still obeys. One commit for both keeps them equal.
 *
 * Why never unsigned. A leave must not wait on a signature; a role must, because
 * the role the chain does not record is the one that does not count. A transfer
 * unsigned would leave the chain naming an owner who is gone, with nobody able
 * to sign the change that replaces them.
 */

import { ADMISSION_SIGNING_KEY, readAdmissionSigning } from "./admissionSigning";

/** A role move an op carries its link for: a promotion or demotion, or a hand-over. */
export type RoleChange =
  | { kind: "set-role"; userId: string; role: "ADMIN" | "MEMBER" }
  | { kind: "hand-over"; to: string };

/** The ops that carry a signed role change. */
export const SIGNED_ROLE_OPS: ReadonlySet<string> = new Set([
  "participant.promote",
  "participant.demote",
  "conversation.transfer-owner",
]);

/** The request a role change is enqueued with: the admission's own. */
export { admissionSigningRequest as roleChangeSigningRequest } from "./admissionSigning";

/**
 * Whether this row still asks to be signed. A row queued before role changes
 * carried a link holds no request; it is signed all the same, since the server
 * now refuses it without one.
 */
export function roleChangeWantsSigning(payload: Record<string, unknown>): boolean {
  if (!(ADMISSION_SIGNING_KEY in payload)) return payload.group_state_link === undefined;
  return readAdmissionSigning(payload)?.sign === true;
}

/** The role change an op's payload asks for, or null when it names none. */
export function roleChangeOf(op: string, payload: Record<string, unknown>): RoleChange | null {
  if (op === "participant.promote" || op === "participant.demote") {
    const target = payload.target_user_id;
    if (typeof target !== "string" || target === "") return null;
    return {
      kind: "set-role",
      userId: target,
      role: op === "participant.promote" ? "ADMIN" : "MEMBER",
    };
  }
  if (op === "conversation.transfer-owner") {
    const heir = payload.new_owner_user_id;
    return typeof heir === "string" && heir !== "" ? { kind: "hand-over", to: heir } : null;
  }
  return null;
}
