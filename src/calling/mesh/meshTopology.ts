/**
 * Who offers to whom in a mesh call, which side of a pair restarts, how a
 * frame's join epoch is judged, and what the screen shows for the whole call
 * (design 1.3). Pure: no React, no I/O.
 *
 * WHO OFFERS. The server serialises joins: the join commit reads the parties
 * already joined, inside its own transaction, and returns them. For any pair,
 * exactly one side joined second, and only that side has the other in its join
 * answer. So THE JOINER OFFERS to everyone its answer names, and nobody else
 * offers: no lexical tie-break, no two first offers crossing. The two parties
 * of the 1:1 call a mesh grew from keep the roles they had: the caller offered.
 *
 * WHO IS POLITE. Perfect negotiation needs one polite side per pair; it is the
 * answerer (the earlier joiner), as the 1:1 callee is.
 *
 * WHO RESTARTS. The 1:1 rule per pair (P2PCallHandler.attemptIceRestart): two
 * restart offers collide and the polite side rolls its own back, which on iOS
 * left a phone sending no audio. So one side restarts: the answerer while the
 * pair is being set up (it learns first that nothing arrived), the offerer once
 * the pair has connected.
 */

/** The side of a pair this phone is: it offered, or it answers. */
export type PairRole = "offerer" | "answerer";

/** The answerer is polite: it rolls back on a collision, as the 1:1 callee. */
export function isPolite(role: PairRole): boolean {
  return role === "answerer";
}

/**
 * The parties a joiner offers to: everyone its join answer names but itself.
 * The answer is the server's, read in the join's own commit.
 */
export function offerTargets(
  joined: ReadonlyArray<{ userId: string }>,
  selfUserId: string,
): string[] {
  return joined.map(p => p.userId).filter(u => u !== selfUserId);
}

/** Whether this side of a pair is the one that restarts ICE now (see header). */
export function restartsIce(role: PairRole, pairConnectedOnce: boolean): boolean {
  return role === "offerer" ? pairConnectedOnce : !pairConnectedOnce;
}

/**
 * A frame from a peer, judged by the join it was sent under against the join
 * this phone holds for that peer:
 * - `stale`: sent under an older join of theirs — dropped by name
 *   (`call.mesh.stale_join_frame`);
 * - `current`: the join this pair runs on;
 * - `newer`: they joined again (an app restart, a new socket). Only an offer
 *   may open a newer join: it replaces the pair's connection.
 * `known` null: no join of theirs is held yet (their join event is on its way).
 */
export type JoinEpoch = "stale" | "current" | "newer";

export function judgeJoinEpoch(known: number | null, frameJoinSeq: number): JoinEpoch {
  if (known === null || frameJoinSeq > known) return "newer";
  return frameJoinSeq === known ? "current" : "stale";
}

/** A pair's connection as the screen reads it. */
export type PairState = "connecting" | "connected" | "reconnecting";

/**
 * The call's state from its pairs': CONNECTED while any pair is, RECONNECTING
 * only while every pair that ever connected is down, CONNECTING before any has.
 * One pair failing never takes the call with it (design 1.2 item 1).
 *
 * No pair at all says nothing (null): the call keeps the state its last pair
 * left it in. Every other party left (or said it is leaving) and this phone
 * waits for the server's end rule, or it is a joiner whose first offers are not
 * out yet. Read as "connecting", the last party's leave turned a live call to
 * CONNECTED -> CONNECTING on the Pixel until the end rule ended it: "no pair" and "a pair that has not connected yet" are two facts.
 */
export function aggregateState(pairs: ReadonlyArray<PairState>): PairState | null {
  if (pairs.length === 0) return null;
  if (pairs.some(p => p === "connected")) return "connected";
  if (pairs.some(p => p === "reconnecting")) return "reconnecting";
  return "connecting";
}
