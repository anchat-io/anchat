/**
 * The negotiation of a mesh call's pairs runs one step at a time per pair.
 *
 * A peer connection's offer/answer exchange is a state machine: applying a
 * remote offer, making and setting the answer, making and setting an offer,
 * applying an answer each read the signaling state the step before them left.
 * The frames of a pair were opened in order (`MeshSignaling.inTurn`) but each
 * was then handled on its own: two offers of one party (the joiner's first and
 * its renegotiation for the camera) both saw "stable", both set their remote
 * description, the first answer was made against the second offer, and the
 * second `createAnswer` ran in "stable" — "Called in wrong signalingState:
 * stable", and the party that offered never received this phone's media. On the
 * offering side two offers made side by side left the answer to the first one
 * applied to the second ("the order of m-lines in answer doesn't match order in
 * offer").
 *
 * So every step of a pair — a frame from the party (offer, answer, candidate,
 * request), an offer of this phone's own (first offer, renegotiation, ICE
 * restart), a recovery — is queued on that pair's lane and runs after the step
 * before it has finished, in the order it was queued. Lanes of different
 * parties run side by side.
 *
 * A step that fails is the lane's to report: `failed(peerId, step, error)` is
 * called and the lane goes on. Nothing is swallowed: the owner logs it by name
 * and queues the pair's recovery behind it.
 *
 * A step holds the lane, so it is bounded by a fact (the rule: "never
 * wait for ever"): the longest a step can legitimately take is an offer's ICE
 * gathering (`ICE_GATHERING_CAP_MS`) and its frame's send, which the RPC client
 * lets live a queue wait and a round trip, twice (a lost answer is resent once,
 * `CallSignaling.deliverFrame`). Past that the step is failed as
 * `MeshNegotiationStalledError` and the lane moves on; the abandoned native call
 * is not stopped, and the recovery that follows starts the pair's negotiation
 * from a state it reads again.
 */

import { ICE_GATHERING_CAP_MS } from "@/calling/managers/constants";
import { RPC_QUEUE_WAIT_MS, RPC_ROUND_TRIP_MS } from "@/infrastructure/sync/types";

/** The most one negotiation step may hold its pair's lane (see header). */
export const MESH_NEGOTIATION_TURN_BOUND_MS =
  ICE_GATHERING_CAP_MS + 2 * (RPC_QUEUE_WAIT_MS + RPC_ROUND_TRIP_MS);

/** A step held its pair's lane past the bound. */
export class MeshNegotiationStalledError extends Error {
  constructor(
    readonly step: string,
    readonly boundMs: number,
  ) {
    super(`[MeshNegotiation] step ${step} held its pair's lane past ${boundMs} ms`);
    this.name = "MeshNegotiationStalledError";
  }
}

export type NegotiationFailed = (peerId: string, step: string, error: unknown) => void;

export class MeshNegotiation {
  /** The last step queued on each pair's lane: the next one runs after it. */
  private readonly tails = new Map<string, Promise<void>>();

  constructor(
    private readonly failed: NegotiationFailed,
    private readonly boundMs: number = MESH_NEGOTIATION_TURN_BOUND_MS,
  ) {}

  /**
   * Queue `work` on `peerId`'s lane. Settles when it has run (or failed and
   * been reported); never rejects — a failure is `failed`'s.
   */
  run(peerId: string, step: string, work: () => Promise<void>): Promise<void> {
    const before = this.tails.get(peerId) ?? Promise.resolve();
    const turn = before
      .then(() => this.bounded(step, work))
      .catch((error: unknown) => this.failed(peerId, step, error));
    this.tails.set(peerId, turn);
    void turn.then(() => {
      if (this.tails.get(peerId) === turn) this.tails.delete(peerId);
    });
    return turn;
  }

  /**
   * The party is out of the call here: nothing new is queued behind the steps of theirs
   * already running (a later step starts a lane of its own).
   */
  forget(peerId: string): void {
    this.tails.delete(peerId);
  }

  /** The call is over here: nothing is queued after the steps already running. */
  clear(): void {
    this.tails.clear();
  }

  private bounded(step: string, work: () => Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stalled = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new MeshNegotiationStalledError(step, this.boundMs)),
        this.boundMs,
      );
    });
    return Promise.race([work(), stalled]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }
}

/**
 * How many recoveries a pair gets in a row before it is given up (closed and
 * shown reconnecting until the server decides the party's partyhood, as a pair
 * that never connected). A recovery that works resets the count: an answer
 * applied, an offer answered.
 */
export const MESH_NEGOTIATION_MAX_RECOVERIES = 2;
