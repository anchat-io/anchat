/**
 * A departure from a group asks to be signed onto the group's chain —
 * and is signed by the OUTBOX, as it is sent, not by the leave action.
 *
 * The signature is what rotates the group's keys: every key is bound to a chain
 * head, so the next send by anyone mints under the head without this member, and
 * the member who left cannot read what follows. Unsigned, the group kept sending
 * under keys the leaver holds, and a later re-join found the state "unchanged",
 * so nobody sent the returning member a key.
 *
 * Why at send time:
 *   - The leave is local-first: it writes and returns at once. Signing needs a
 *     read of the head from the server, and a leave tapped offline would wait
 *     for it.
 *   - The link must be built on the head the server holds when the op lands. If
 *     another member's link took the position first, the server applies nothing
 *     and answers CONFLICT; the outbox row is still there — through an app kill —
 *     and is signed again on the new head (OutboxFlusher).
 *   - The link travels INSIDE the departure op, never as its own publish: the
 *     server writes the two in one transaction. On separate outbox lanes the
 *     departure could land first, and a publish from someone no longer in the
 *     group is refused for good.
 *
 * Failing to sign is not failing to leave: the departure goes unsigned, and a
 * later re-add of this member still rotates the keys (extendGroupState).
 */

/**
 * The reason the server refuses a group owner's self-leave with:
 * an owner leaves by handing the group over or deleting it, never as a member.
 */
export const OWNER_MUST_TRANSFER_OR_DELETE = "owner_must_transfer_or_delete";

/**
 * The ops that carry a signed departure. An owner's transfer is not one: it
 * drops the owner AND crowns the heir, and is never sent unsigned
 * (roleChangeSigning).
 */
export const SIGNED_DEPARTURE_OPS: ReadonlySet<string> = new Set(["participant.remove"]);

/**
 * The payload key for the signing request. Local to this device: the flusher
 * removes it before the op is sent.
 */
export const DEPARTURE_SIGNING_KEY = "_departure_signing";

interface DepartureSigning {
  /** Sign before the next send. False once signed, or once signing is given up. */
  sign: boolean;
  /** How many times a CONFLICT has sent it back to be signed again. */
  resigns: number;
  /** The position the server refused last; a new link must be past it. */
  refusedSeq: number | null;
}

/** How many times a departure is signed again after losing its position. */
export const MAX_DEPARTURE_RESIGNS = 2;

/** The request a departure is enqueued with. */
export function departureSigningRequest(): { [DEPARTURE_SIGNING_KEY]: DepartureSigning } {
  return { [DEPARTURE_SIGNING_KEY]: { sign: true, resigns: 0, refusedSeq: null } };
}

/** The request a payload carries, or null. */
export function readDepartureSigning(payload: Record<string, unknown>): DepartureSigning | null {
  const raw = payload[DEPARTURE_SIGNING_KEY];
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Partial<DepartureSigning>;
  if (typeof r.sign !== "boolean" || typeof r.resigns !== "number") return null;
  return { sign: r.sign, resigns: r.resigns, refusedSeq: r.refusedSeq ?? null };
}

/**
 * The payload to store after the server refused this departure's link with
 * CONFLICT: without the lost link, asking to be signed again on the new head —
 * or, past the limit, to go unsigned. A member who keeps taking the position
 * cannot hold a leave off: after `MAX_DEPARTURE_RESIGNS` it lands unsigned, and
 * the re-add backstop covers what that leaves.
 */
export function afterLinkRefused(payload: Record<string, unknown>): Record<string, unknown> | null {
  const link = payload.group_state_link as { seq?: unknown } | undefined;
  if (!link || typeof link.seq !== "number") return null;
  const prior = readDepartureSigning(payload) ?? { sign: false, resigns: 0, refusedSeq: null };
  const { group_state_link: _lost, ...rest } = payload;
  const resigns = prior.resigns + 1;
  return {
    ...rest,
    [DEPARTURE_SIGNING_KEY]: {
      sign: resigns <= MAX_DEPARTURE_RESIGNS,
      resigns,
      refusedSeq: link.seq,
    } satisfies DepartureSigning,
  };
}

/**
 * The payload to store after the gateway refused this departure's link as one
 * no member would accept (`CHAIN_LINK_REFUSED`): sent again
 * WITHOUT the link, and not signed again — this device on this chain would
 * build the same link. Leaving never waits on the chain: the remaining members
 * owe the departure link (drainGroupDepartures), and a later re-add of this
 * member still rotates the keys. Null when the payload carried no link, which
 * the gateway cannot have refused for one.
 */
export function afterLinkUnacceptable(
  payload: Record<string, unknown>,
): Record<string, unknown> | null {
  if (!payload.group_state_link) return null;
  const prior = readDepartureSigning(payload) ?? { sign: false, resigns: 0, refusedSeq: null };
  const { group_state_link: _refused, ...rest } = payload;
  return {
    ...rest,
    [DEPARTURE_SIGNING_KEY]: { ...prior, sign: false } satisfies DepartureSigning,
  };
}
