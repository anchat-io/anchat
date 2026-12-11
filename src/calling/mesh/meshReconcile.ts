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
 * the roster does not name yet is drawn as a tile with no name (`unnamed`), and states
 * are taken in `version` order (`isNewer`) — a heartbeat does not move the
 * version, so an equal one is taken too.
 *
 * PER PERSON, NEVER PER SEAT. A seat belongs to one person for ever, and a person
 * may have had several (left, added again): the gone ones are history. Which seat
 * a person is on NOW is read from the state alone — the joined seat with the
 * highest join, else a ringing seat, else none — never from the order rosters
 * arrived in. So a gone seat can never take a live one out: there is no such
 * operation. This phone keeps which seat it shows for each person (`showing`);
 * when the seat now is another one, the shown seat is left first (its own answer
 * and reason), then the new one is rung or joined — in that order, so the first
 * stay's sessions and counter window go before the second stay's frames come.
 *
 * A PERSON'S OWN "I LEFT". A party that said it left under join `j` (`saidLeft`,
 * from its joined device) is out here while its seat still shows that join: the
 * leave the server has not heard yet (lost, or slower than the frame) does not keep
 * its tile. A new join of theirs is a new stay. The tile goes on the word; an end
 * waits for a state read after it (`readAfter`), because the held state may be older
 * than what that party did before leaving (an add, and the added person's join). A
 * phone left as the only one joined once such a party is out ends its own part,
 * whoever rings, and its leave tells the server.
 */

import { CallEndReason } from "@/calling/types/CallTypes";
import type { GroupCallState, LeftReason, SeatState } from "./groupCallWire";

/** A party as this phone holds it: rung (no join), or joined under a join (its device known or not). */
export interface HeldParty {
  deviceId: string | null;
  joinSeq: number | null;
}

/** Whose a seat is, as the roster says. */
export interface RosterEntry {
  userId: string;
  deviceId: string | null;
  /** Who named this seat to this phone (a roster's sender, a ring's adder; this account for its own add). */
  namedBy?: string | null;
}

export type MeshAction =
  /**
   * The call is over here: it ended, or this device's seat is out of it — or (`local`)
   * nobody else is in it any more on this phone's word (the last other party said it
   * left), and this phone's own leave tells the server.
   */
  | { kind: "end"; reason: CallEndReason; local?: boolean }
  /** This device's seat went SILENT (its beats did not reach the server): take it again. */
  | { kind: "rebind" }
  /** A party is rung (added, or added again) on `seatId`. */
  | { kind: "rung"; userId: string; seatId: string }
  /** A party joined, or joined again under a new join, on `seatId`; its device names itself. */
  | { kind: "joined"; userId: string; joinSeq: number; seatId: string }
  /** A party is out: `answered` false for one rung who never came; `reason` the server's. */
  | { kind: "left"; userId: string; answered: boolean; reason: LeftReason }
  /**
   * A live seat this phone does not show anyone on: its roster cannot name it, or it
   * refused the person a roster named on it. Drawn as a tile with no name and no
   * picture, never paired: nobody in the call is hidden from this phone.
   */
  | { kind: "unnamed"; seatId: string; phase: "joined" | "ringing" };

/**
 * A party's own "I left" under `joinSeq`. `overdue`: the server still shows its seat joined
 * under that join after the bound (`SAID_LEFT_BEATS` beats) — an honest leave is LEFT, or
 * SILENT, by then. Such a seat is still someone in the call: drawn with no name, never paired.
 */
export interface SaidLeft {
  joinSeq: number;
  /**
   * The call was read after this word was heard: a state asked for after it has been applied.
   * Until then the state may be older than what that party did before leaving.
   */
  readAfter: boolean;
  overdue: boolean;
}

/** The actions, and the seat this phone shows for each person once they are done. */
export interface MeshReconcile {
  actions: MeshAction[];
  showing: Map<string, string>;
}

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
 * The seat a person is on now among `seats` (all theirs): the joined seat with the
 * highest join, else a ringing seat (the last in the state), else none.
 */
export function seatNow(seats: readonly SeatState[]): SeatState | null {
  let joined: SeatState | null = null;
  let ringing: SeatState | null = null;
  for (const s of seats) {
    if (s.state === "joined") {
      if (!joined || s.joinSeq > joined.joinSeq) joined = s;
    } else if (s.state === "ringing") {
      ringing = s;
    }
  }
  return joined ?? ringing;
}

/**
 * The seat this phone shows for a person it holds, when it kept no record of it
 * (a party held before any state was reconciled: the 1:1 peer, the parties a join
 * answered): the seat that fits what it holds — the one joined under its join, or
 * a seat that rang.
 */
function inferShown(seats: readonly SeatState[], held: HeldParty): SeatState | null {
  if (held.joinSeq !== null) return seats.find(s => s.joinSeq === held.joinSeq) ?? null;
  return (
    [...seats].reverse().find(s => s.state === "ringing") ??
    seats.find(s => s.state === "gone" && s.joinSeq === 0) ??
    null
  );
}

/**
 * The actions for `state` against what this phone holds (`held`, by user id, the
 * others only) and the roster (`roster`, by seat id). `selfSeatId` is this
 * device's own seat. `out` are the seats this phone took out of its call (the
 * device on them was removed from its roster, or this phone refused the person a
 * roster named on them): the server still holds them (a removed device keeps its
 * cap and may beat on), and they are nobody's to show or to pair with here,
 * whatever the server says of them. `showing` is the seat this phone shows for
 * each person; the answer says what it shows once the actions are done.
 */
export function reconcileMesh(input: {
  selfSeatId: string;
  roster: ReadonlyMap<string, RosterEntry>;
  held: ReadonlyMap<string, HeldParty>;
  state: GroupCallState;
  out?: ReadonlyMap<string, unknown>;
  showing?: ReadonlyMap<string, string>;
  saidLeft?: ReadonlyMap<string, SaidLeft>;
}): MeshReconcile {
  const { selfSeatId, roster, held, state } = input;
  const out = input.out ?? new Map<string, unknown>();
  const saidLeft = input.saidLeft ?? new Map<string, SaidLeft>();
  /** Seats out of the call on their person's own word. */
  const leftByWord = new Set<string>();
  /** A word the call was not read after: the state may predate what that party did first. */
  let wordUnread = false;
  const showing = new Map(input.showing ?? []);
  const own = state.seats.find(s => s.seatId === selfSeatId);
  // The host removed this phone: said as that, whatever else the state says.
  // MUTATION: read as a plain leave — the removed person reads "Call Ended".
  if (own?.removed) {
    return { actions: [{ kind: "end", reason: CallEndReason.REMOVED_FROM_CALL }], showing };
  }
  if (!own || state.ended) {
    return {
      actions: [{ kind: "end", reason: endReasonOf(own?.leftReason ?? null, state.ended) }],
      showing,
    };
  }
  if (own.state === "gone") {
    // A seat gone SILENT is this device's to take again (its secret proves it);
    // any other departure is the end of its part.
    // MUTATION: a silent seat ended instead — a phone whose network dropped for a
    // minute and a half leaves a call it is still in.
    return {
      actions:
        own.leftReason === "SILENT"
          ? [{ kind: "rebind" }]
          : [{ kind: "end", reason: endReasonOf(own.leftReason, false) }],
      showing,
    };
  }
  // Each person's seats, in the order they first appear in the state.
  const people = new Map<string, SeatState[]>();
  const unnamed: SeatState[] = [];
  for (const seat of state.seats) {
    if (seat.seatId === selfSeatId) continue;
    // A seat this phone refused, or whose device it took out (removed from its roster), is
    // still drawn while the server shows it live, with no name and never paired: someone is
    // in the call on it. Only a seat the host removed on the server is gone for good.
    // MUTATION: shown nothing — the others talk with someone this phone cannot see.
    const why = out.get(seat.seatId);
    if (why === "refused" || why === "device_removed") {
      if (seat.state !== "gone") unnamed.push(seat);
      continue;
    }
    // MUTATION: a seat out reconciled — the removed device's next beat puts its tile back.
    if (out.has(seat.seatId)) continue;
    const entry = roster.get(seat.seatId);
    if (!entry) {
      // A gone seat the roster does not name is nobody's to show.
      if (seat.state !== "gone") unnamed.push(seat);
      continue;
    }
    const seats = people.get(entry.userId) ?? [];
    seats.push(seat);
    people.set(entry.userId, seats);
  }
  const actions: MeshAction[] = [];
  /** People this phone shows on a live seat once the actions are done. */
  let namedLive = 0;
  for (const [userId, seats] of people) {
    // MUTATION: the last seat seen taken for the person — a gone seat later in the state
    // takes a joined one out.
    let now = seatNow(seats);
    // MUTATION: the frame read as a wake only — the tile waits for the server for minutes.
    const said = saidLeft.get(userId);
    if (now?.state === "joined" && said?.joinSeq === now.joinSeq) {
      // Past the bound, still joined: it said "I left" here and stays in the call. It is
      // drawn with no name and never paired again.
      // MUTATION: kept out of sight — a party says "I left" to one phone and listens on.
      if (said.overdue) unnamed.push(now);
      else {
        leftByWord.add(now.seatId);
        if (!said.readAfter) wordUnread = true;
      }
      now = null;
    }
    let mine = held.get(userId);
    const recorded = showing.get(userId);
    const shown =
      (recorded !== undefined ? seats.find(s => s.seatId === recorded) : undefined) ??
      (mine ? inferShown(seats, mine) : null);
    // MUTATION: the shown seat not left first — a person added again keeps the first stay's
    // sessions and counter window, and the new stay's frames are dropped as replays.
    const moved =
      mine !== undefined &&
      (now === null ||
        (shown !== null && shown.seatId !== now.seatId) ||
        // Held joined, and the seat now only rings: a stay this phone never saw end.
        (mine.joinSeq !== null && now.state === "ringing"));
    if (moved && mine) {
      const from = shown ?? seats.find(s => s.state === "gone") ?? null;
      actions.push({
        kind: "left",
        userId,
        answered: from ? from.joinSeq > 0 || leftByWord.has(from.seatId) : mine.joinSeq !== null,
        reason: from?.leftReason ?? (from?.state === "gone" ? "ENDED" : "LEFT"),
      });
      showing.delete(userId);
      mine = undefined;
    }
    if (!now) {
      showing.delete(userId);
      continue;
    }
    namedLive += 1;
    if (now.state === "ringing") {
      if (!mine) actions.push({ kind: "rung", userId, seatId: now.seatId });
    } else if (mine?.joinSeq !== now.joinSeq) {
      actions.push({ kind: "joined", userId, joinSeq: now.joinSeq, seatId: now.seatId });
    }
    showing.set(userId, now.seatId);
  }
  for (const seat of unnamed) {
    actions.push({
      kind: "unnamed",
      seatId: seat.seatId,
      phase: seat.state === "joined" ? "joined" : "ringing",
    });
  }
  // Nobody this phone can show is left — the others said they left, or are drawn with no
  // name (a person refused, a device removed, a seat nobody named): this phone's part ends,
  // and its own leave goes to the server. Nobody ringing for this phone either.
  // MUTATION: kept — a phone sits in a call with only people it cannot see.
  const alone = namedLive === 0 && (leftByWord.size > 0 || unnamed.length > 0);
  // And once the parties that said they left are out, this phone is the only one joined:
  // with only two joined the call behaves as a 1:1 call, so it ends here whoever rings, and
  // this phone's own leave tells the server, which ends it for everyone. Counted on the
  // server's seats, named here or not: a joined seat this phone cannot show is still someone
  // in the call.
  // MUTATION: the second rule dropped — a leave the server never heard leaves this phone
  // waiting for a ring its sender stopped. `wordUnread` ignored — it ends on a state from
  // before an added person joined.
  const joinedBesideTheWord = state.seats.filter(
    s => s.state === "joined" && !leftByWord.has(s.seatId),
  ).length;
  const lastOfTwo = leftByWord.size > 0 && joinedBesideTheWord <= 1;
  if (!wordUnread && (alone || lastOfTwo)) {
    const deviceGone = unnamed.some(s => out.get(s.seatId) === "device_removed");
    actions.push({
      kind: "end",
      reason: deviceGone ? CallEndReason.PEER_DEVICE_REMOVED : CallEndReason.REMOTE_HANGUP,
      local: true,
    });
  }
  return { actions, showing };
}
