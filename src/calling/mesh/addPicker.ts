/**
 * What the in-call Add shows and says.
 * Pure: the sheet renders these.
 *
 * Whom it offers is this phone's own list (`MeshCalls.addable`): its active
 * contacts that handed it a ring key, not blocked either way, not in the call —
 * no server call. Whether the OTHER parties would take them is the veto round's,
 * and an add the round refuses comes back as one opaque "Can't be added", never
 * which party or why.
 */

import { RpcError, isTransientRpcCode } from "@/infrastructure/sync/types";
import { GROUP_CALL_REFUSALS } from "./groupCallWire";
import { AddNeedsPaidTierError, CallAddRefusedError } from "./addVeto";
import { MESH_MAX_PEER_CONNECTIONS } from "@/calling/media/meshVideoBudget";
import type { MeshTile } from "./meshParticipants";
import { isDepartingTile } from "@/calling/types/CallTypes";

/** A friend the sheet can offer: the id the server named, the name this phone holds. */
export interface PickerFriend {
  userId: string;
  displayName: string;
  avatarUrl?: string;
  avatarEncryptionKey?: string;
  /** The avatar is the friend's own encrypted upload (`resolveUserAvatarInfo`), not an NFT. */
  isUserAvatar: boolean;
}

/**
 * The sheet's empty state, said when this phone offers nobody: no contact of
 * this account it can ring who is not already in the call. It claims nothing
 * about the others in the call: they are asked when Add is tapped (the veto round).
 */
export const NOBODY_ADDABLE = "None of your friends can be added to this call";
/** What an add refused for a block or calls switched off says: never who or why. */
export const CANT_BE_ADDED = "Can't be added";

/**
 * How many more people the call takes: 4 in all, counting this phone and
 * everyone joined or still ringing. On a 1:1 call there are no tiles yet: one other.
 */
export function slotsLeft(tiles: readonly Pick<MeshTile, "status">[], isMesh: boolean): number {
  const others = isMesh ? tiles.filter(t => !isDepartingTile(t.status)).length : 1;
  return Math.max(0, MESH_MAX_PEER_CONNECTIONS - others);
}

/** The rows: the addable ids this phone knows as friends, in the list's order. */
export function pickerRows(
  addable: readonly string[],
  friends: ReadonlyArray<PickerFriend>,
): PickerFriend[] {
  const byId = new Map(friends.map(f => [f.userId, f]));
  return addable.flatMap(id => {
    const friend = byId.get(id);
    return friend ? [friend] : [];
  });
}

/** Tapping a row: on, off, or nothing when the call has no room for one more. */
export function toggleSelection(
  selected: readonly string[],
  userId: string,
  max: number,
): string[] {
  if (selected.includes(userId)) return selected.filter(id => id !== userId);
  return selected.length >= max ? [...selected] : [...selected, userId];
}

/** What an add that went out answers: the call it rang into, and whom it rang. */
export interface AddAnswer {
  callId: string;
  rung: string[];
}

/**
 * What the sheet says after an add went out: who was rung. The add is one
 * decision: every invitee rung, or none (the veto round refused it as a whole,
 * `addFailureOf`).
 */
export function addOutcome(
  answer: AddAnswer,
  nameOf: (userId: string) => string,
): { rung: string[]; notice: string | null } {
  return { rung: answer.rung.map(nameOf), notice: null };
}

/**
 * What a failed add as a whole says. Not reaching the server and the server
 * saying no are two facts: `unreachable` may be tried again, `refused` (any
 * other final code, logged by the caller with it) will not change by retrying.
 */
export type AddFailure = "premium" | "full" | "cant_be_added" | "refused" | "unreachable";

/**
 * This phone's own check refused the add before anything was sent: the call is full, or
 * it is not connected now (ending, reconnecting, not answered yet). Each says its own text.
 */
export class CallCannotTakeError extends Error {
  readonly code = "GROUP_CALL_CANNOT_TAKE";
  constructor(readonly cause: "full" | "not_in_call") {
    super(`GROUP_CALL_CANNOT_TAKE: this call cannot take more people (${cause})`);
    this.name = "CallCannotTakeError";
  }
}

/**
 * The call the add was for ended while the add ran (its own end, or the other side's): the add
 * is over with it. Not a failure of the add's: nothing is said for it.
 */
export class AddCallEndedError extends Error {
  readonly code = "GROUP_CALL_ADD_CALL_ENDED";
  constructor() {
    super("GROUP_CALL_ADD_CALL_ENDED: the call ended while the add ran");
    this.name = "AddCallEndedError";
  }
}

export function addFailureOf(err: unknown): AddFailure {
  // MUTATION: one error for both causes — a full call and one not connected both say
  // "Check your connection".
  if (err instanceof CallCannotTakeError) return err.cause === "full" ? "full" : "refused";
  // The veto round said no (this phone's own check, a party's veto, a party that
  // did not answer): one opaque "Can't be added" — never a connection problem,
  // never which party or why. An unpaid adder is refused by the same round.
  if (err instanceof CallAddRefusedError) return "cant_be_added";
  if (err instanceof AddNeedsPaidTierError) return "premium";
  if (err instanceof EscalationLapsedError) return "unreachable";
  if (!(err instanceof RpcError)) return "unreachable";
  const code = err.code as string;
  if (code === GROUP_CALL_REFUSALS.full) return "full";
  return isTransientRpcCode(code) ? "unreachable" : "refused";
}

/**
 * The sheet's Add: the sheet closes at once and the add runs behind it — the veto round, the
 * server's seats and the rings take seconds, and the sheet held the screen dark meanwhile, the
 * others out of sight. The added people's tiles say "Ringing…" as the server's answer lands; a
 * refusal or a notice is said when the add is over.
 * MUTATION: closed after the add — the screen stays covered until every ring went out.
 */
export async function addInBackground(input: {
  invitees: readonly string[];
  add: (invitees: readonly string[]) => Promise<AddAnswer>;
  nameOf: (userId: string) => string;
  close: () => void;
  notify: (title: string, body?: string) => void;
  failed: (failure: AddFailure, err: unknown) => void;
}): Promise<void> {
  const invitees = [...input.invitees];
  input.close();
  try {
    const outcome = addOutcome(await input.add(invitees), input.nameOf);
    if (outcome.notice) input.notify("Not everyone was added", outcome.notice);
  } catch (err) {
    // The call itself ended meanwhile: the end says it; no add alert over it.
    // MUTATION: alerted — "Couldn't add" pops up after the call is over.
    if (err instanceof AddCallEndedError) return;
    const failure = addFailureOf(err);
    input.failed(failure, err);
    input.notify(ADD_FAILURE_TEXT[failure].title, ADD_FAILURE_TEXT[failure].body);
  }
}

/**
 * The 1:1 call's other party did not take its seat in time: the
 * group call was left, nobody was rung, and the 1:1 call goes on.
 */
export class EscalationLapsedError extends Error {
  readonly code = "GROUP_CALL_ESCALATION_LAPSED";
  constructor() {
    super("GROUP_CALL_ESCALATION_LAPSED: the other party did not join the group call in time");
    this.name = "EscalationLapsedError";
  }
}

export const ADD_FAILURE_TEXT: Record<AddFailure, { title: string; body: string }> = {
  premium: {
    title: "Premium feature",
    body: "Adding people to a call requires a Premium or VIP subscription.",
  },
  full: { title: "Call is full", body: "A call holds up to 4 people." },
  cant_be_added: { title: CANT_BE_ADDED, body: "They can't be added to this call." },
  refused: { title: "Couldn't add", body: "This call can't take them now." },
  unreachable: { title: "Couldn't add", body: "Check your connection and try again." },
};
