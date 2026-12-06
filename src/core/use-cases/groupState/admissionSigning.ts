/**
 * An admission to a group — an admin's invitation, or an approved join request —
 * carries its own link on the group's chain, signed by the
 * OUTBOX as it is sent, and the server writes the two in one transaction.
 *
 * Why carried. The link used to be signed once, when the admin tapped, and
 * queued as its own publish. When that one attempt could not sign — offline, a
 * keychain not readable yet, a position lost three times — nothing tried again:
 * the server listed the member and the chain did not, so no member handed them a
 * key and they never read the group. Only the admin who admitted someone may
 * sign them in, so nobody else could close the gap either.
 *
 * Why at send time, as a departure is (`departureSigning`):
 *   - The admission is local-first: it writes and returns at once. Signing needs
 *     a read of the head from the server.
 *   - The link must be built on the head the server holds when the op lands. If
 *     another member's link took the position, the server applies nothing and
 *     names it (`CHAIN_POSITION_TAKEN`); the row is still in the outbox — through
 *     an app kill — and is signed again on the new head.
 *
 * Unlike a departure, an admission never goes UNSIGNED into a group that has a
 * chain. A leave must not be held hostage by a signature; an admission without
 * one is exactly the member the chain exists to refuse. So a signature that is
 * not possible yet is retried, and one that never will be fails the admission,
 * visibly — never a member admitted and not attested.
 */

/** The ops that carry a signed admission. */
export const SIGNED_ADMISSION_OPS: ReadonlySet<string> = new Set([
  "participant.add",
  "join-request.approve",
]);

/**
 * The payload key for the signing request. Local to this device: the flusher
 * removes it before the op is sent.
 */
export const ADMISSION_SIGNING_KEY = "_admission_signing";

/**
 * The reason the server names when a carried link lost its position
 * (oramahost.LinkPositionTaken). An approval answers CONFLICT for "nothing to
 * approve" too; only this one is signed again.
 */
export const CHAIN_POSITION_TAKEN = "chain_position_taken";

/**
 * The reason the server names when a carried link adds someone the admission's
 * commit does not admit: a current, accepted member, whose row it leaves as it
 * is (oramahost.LinkAddsCurrentMember). Nothing was applied. Signed
 * again: the signing reads the membership on the head's own fetch and leaves
 * current members out (`addOnlyAdmitted`). The head need not have moved.
 */
export const LINK_ADDS_CURRENT_MEMBER = "link_adds_current_member";

/** The refusals of an admission's link that send it back to be signed again. */
export const ADMISSION_RESIGN_REASONS: ReadonlySet<string> = new Set([
  CHAIN_POSITION_TAKEN,
  LINK_ADDS_CURRENT_MEMBER,
]);

interface AdmissionSigning {
  /** Sign before the next send. False once signed. */
  sign: boolean;
  /** How many times a lost position has sent it back to be signed again. */
  resigns: number;
  /** The position the server refused last; a new link must be past it. */
  refusedSeq: number | null;
}

/**
 * How many times an admission is signed again after losing its position. Each
 * loss means another member's link landed, so this ends on its own; the limit
 * keeps a member who keeps taking the position from making this device sign
 * without end. Past it the admission fails, visibly.
 */
export const MAX_ADMISSION_RESIGNS = 5;

/** The request an admission is enqueued with. */
export function admissionSigningRequest(): { [ADMISSION_SIGNING_KEY]: AdmissionSigning } {
  return { [ADMISSION_SIGNING_KEY]: { sign: true, resigns: 0, refusedSeq: null } };
}

/** The request a payload carries, or null. */
export function readAdmissionSigning(payload: Record<string, unknown>): AdmissionSigning | null {
  const raw = payload[ADMISSION_SIGNING_KEY];
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Partial<AdmissionSigning>;
  if (typeof r.sign !== "boolean" || typeof r.resigns !== "number") return null;
  return { sign: r.sign, resigns: r.resigns, refusedSeq: r.refusedSeq ?? null };
}

/** Who an admission op admits, read off its payload. */
export function admittedUserIds(op: string, payload: Record<string, unknown>): string[] {
  if (op === "participant.add") {
    const ids = payload.user_ids;
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
  }
  if (op === "join-request.approve") {
    return typeof payload.requester_user_id === "string" ? [payload.requester_user_id] : [];
  }
  return [];
}

/**
 * The payload to store after the server refused this admission's link
 * (`ADMISSION_RESIGN_REASONS`): without the refused link, asking to be signed
 * again. A position taken must be signed past the refused position (the head
 * moved); a link that added a current member is signed again on the
 * head as it stands, which may be the same position — the membership read with
 * it leaves that member out. Null past `MAX_ADMISSION_RESIGNS`, or when the
 * payload carried no link — the refusal then stands as it is.
 */
export function afterAdmissionLinkRefused(
  payload: Record<string, unknown>,
  reason: string = CHAIN_POSITION_TAKEN,
): Record<string, unknown> | null {
  const link = payload.group_state_link as { seq?: unknown } | undefined;
  if (!link || typeof link.seq !== "number") return null;
  const prior = readAdmissionSigning(payload) ?? { sign: false, resigns: 0, refusedSeq: null };
  const resigns = prior.resigns + 1;
  if (resigns > MAX_ADMISSION_RESIGNS) return null;
  const { group_state_link: _lost, ...rest } = payload;
  return {
    ...rest,
    [ADMISSION_SIGNING_KEY]: {
      sign: true,
      resigns,
      refusedSeq: reason === CHAIN_POSITION_TAKEN ? link.seq : prior.refusedSeq,
    } satisfies AdmissionSigning,
  };
}
