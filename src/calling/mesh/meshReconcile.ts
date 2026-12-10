/**
 * What a group call's state, as the server answers it, asks of this phone
 * (anonymous seats). Pure:
 * the server's whole call and the roster this phone holds in, a list of actions
 * out.
 *
 * Every seat op answers the WHOLE call, never a delta, and names no person: the
 * phone reads whose each seat is from the roster sealed among the parties
 * (`group.roster`), compares with the parties it holds and does the difference.
 * So a missed answer is healed by the next one (a heartbeat every 15 s), a seat
 * the roster does not name yet asks for the roster (`roster_unknown`), and states
 * are taken in `version` order (`isNewer`) — a heartbeat does not move the
 * version, so an equal one is taken too.
 */

import { CallEndReason } from "@/calling/types/CallTypes";
import type { GroupCallState, LeftReason } from "./groupCallWire";

/** A party as this phone holds it: rung (no join), or joined under a join (its device known or not). */
export interface HeldParty {
  deviceId: string | null;
  joinSeq: number | null;
}

/** Whose a seat is, as the roster says. */
export interface RosterEntry {
  userId: string;
  deviceId: string | null;
}

export type MeshAction =
  /** The call is over here: it ended, or this device's seat is out of it. */
  | { kind: "end"; reason: CallEndReason }
  /** This device's seat went SILENT (its beats did not reach the server): take it again. */
  | { kind: "rebind" }
  /** A party is rung (added, or added again). */
  | { kind: "rung"; userId: string }
  /** A party joined, or joined again under a new join; its device names itself. */
  | { kind: "joined"; userId: string; joinSeq: number }
  /** A party is out: `answered` false for one rung who never came; `reason` the server's. */
  | { kind: "left"; userId: string; answered: boolean; reason: LeftReason }
  /** A seat in the call that the roster does not name: the parties exchange rosters. */
  | { kind: "roster_unknown" };

/**
 * Only a state at least as new as the one applied counts. Equal is taken: a
 * heartbeat's answer is the call at the version it already was.
 */
export function isNewer(
  applied: number | undefined,
  state: Pick<GroupCallState, "version">,
): boolean {
  return applied === undefined || state.version >= applied;
}

/** Why this phone's part ended, from its own seat and the call. */
export function endReasonOf(own: LeftReason | null, callEnded: boolean): CallEndReason {
  switch (own) {
    case "DECLINED":
      return CallEndReason.DECLINED;
    case "MISSED":
      return CallEndReason.NO_ANSWER;
    case "SILENT":
      return CallEndReason.CONNECTION_FAILED;
    case "LEFT":
      return CallEndReason.LOCAL_HANGUP;
    default:
      return callEnded ? CallEndReason.REMOTE_HANGUP : CallEndReason.ENDED_BY_REMOTE;
  }
}

/**
 * The actions for `state` against what this phone holds (`held`, by user id, the
 * others only) and the roster (`roster`, by seat id). `selfSeatId` is this
 * device's own seat. `out` are the seats this phone took out of its call (the
 * device on them was removed from its roster, or this phone refused the person a
 * roster named on them): the server still holds them (a removed device keeps its
 * cap and may beat on), and they are nobody's to show or to pair with here,
 * whatever the server says of them.
 */
export function reconcileMesh(input: {
  selfSeatId: string;
  roster: ReadonlyMap<string, RosterEntry>;
  held: ReadonlyMap<string, HeldParty>;
  state: GroupCallState;
  out?: ReadonlyMap<string, unknown>;
}): MeshAction[] {
  const { selfSeatId, roster, held, state } = input;
  const out = input.out ?? new Map<string, unknown>();
  const own = state.seats.find(s => s.seatId === selfSeatId);
  if (!own || state.ended) {
    return [{ kind: "end", reason: endReasonOf(own?.leftReason ?? null, state.ended) }];
  }
  if (own.state === "gone") {
    // A seat gone SILENT is this device's to take again (its secret proves it);
    // any other departure is the end of its part.
    // MUTATION: a silent seat ended instead — a phone whose network dropped for a
    // minute and a half leaves a call it is still in.
    return own.leftReason === "SILENT"
      ? [{ kind: "rebind" }]
      : [{ kind: "end", reason: endReasonOf(own.leftReason, false) }];
  }
  const actions: MeshAction[] = [];
  let unknown = false;
  for (const seat of state.seats) {
    if (seat.seatId === selfSeatId) continue;
    // MUTATION: a seat out reconciled — the removed device's next beat puts its tile back.
    if (out.has(seat.seatId)) continue;
    const entry = roster.get(seat.seatId);
    if (!entry) {
      // A gone seat the roster no longer names (a person added again sits on a new
      // seat) is nobody's to show.
      if (seat.state !== "gone") unknown = true;
      continue;
    }
    const mine = held.get(entry.userId);
    if (seat.state === "gone") {
      if (mine) {
        actions.push({
          kind: "left",
          userId: entry.userId,
          answered: seat.joinSeq > 0,
          reason: seat.leftReason ?? "ENDED",
        });
      }
    } else if (seat.state === "ringing") {
      if (!mine || mine.joinSeq !== null) actions.push({ kind: "rung", userId: entry.userId });
    } else if (mine?.joinSeq !== seat.joinSeq) {
      actions.push({ kind: "joined", userId: entry.userId, joinSeq: seat.joinSeq });
    }
  }
  if (unknown) actions.push({ kind: "roster_unknown" });
  return actions;
}
