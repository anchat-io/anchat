/**
 * One braid replacement's handshake per peer device at a time.
 *
 * A replacement fetches the peer's bundle, and the fetch spends one of its one-time
 * prekeys. The cap that bounds replacements to one a day is written by the commit that
 * stores the replacing session — after the seal, and for a seal outside a transaction (a
 * hand-over) in a transaction of its own. Two seals toward the same failed session before
 * that commit both read "allowed", both fetched, and the loser's prekey was spent for a
 * session never stored; a seal whose commit rolled back, or that was never committed,
 * left the next seal to fetch again.
 *
 * THE RESERVE IS THE HANDSHAKE, NOT A LOCK. A slot per peer device, taken synchronously
 * (one JS turn: nothing interleaves between the look and the take):
 *  - empty: the seal takes it (`fetching`) and fetches; a fetch that fails or is refused
 *    empties it again; one that succeeds leaves the handshake in it (`ready`);
 *  - `fetching`: another seal is fetching now — this one replaces nothing (it seals on the
 *    session it holds, which a failed or stalled braid still carries classically);
 *  - `ready`: a handshake fetched and not yet committed — this seal makes its replacement
 *    from THAT handshake, fetching nothing. Nothing is sent before the session it made is
 *    committed, so a handshake no committed session used was never seen by anyone,
 *    and the next seal may use it: a seal whose commit rolled back, or that was dropped
 *    before its commit, costs no second prekey and holds nothing for ever.
 * The commit that stores a replacement empties the slot it came from (`consumed`, by the
 * token it carries), so a later failure of the new session fetches its own.
 *
 * In memory, per account (`RatchetSessionStore.pqReserve`): a restart empties it, and the
 * cap row decides from there.
 */

export type PqReserveTake<H> =
  /** The slot was empty: fetch, then `fill` it (or `release` it on a failed fetch). */
  | { kind: "fetch"; token: number }
  /** A handshake fetched and not committed: make the replacement from it. */
  | { kind: "ready"; token: number; handshake: H }
  /** Another seal is fetching for this peer device now: replace nothing on this seal. */
  | { kind: "busy" };

type Slot<H> =
  | { kind: "fetching"; token: number }
  | { kind: "ready"; token: number; handshake: H; against: string };

export class PqReplacementReserve<H = unknown> {
  private readonly slots = new Map<string, Slot<H>>();
  private serial = 0;

  /**
   * Take the slot of `peer` for a replacement of the session `against`. A ready handshake
   * made to replace ANOTHER session (one replaced since, by any path) is not this
   * replacement's: it is dropped and the seal fetches.
   */
  take(peer: { userId: string; deviceId: string }, against: string): PqReserveTake<H> {
    const key = keyOf(peer);
    const slot = this.slots.get(key);
    // MUTATION: an occupied slot read as empty — two seals fetch two bundles and spend two
    // of the peer's one-time prekeys for one replacement.
    if (slot?.kind === "fetching") return { kind: "busy" };
    if (slot?.kind === "ready" && slot.against === against) {
      return { kind: "ready", token: slot.token, handshake: slot.handshake };
    }
    const token = ++this.serial;
    this.slots.set(key, { kind: "fetching", token });
    return { kind: "fetch", token };
  }

  /** The fetch of `token` succeeded: its handshake is the replacement's until committed. */
  fill(
    peer: { userId: string; deviceId: string },
    token: number,
    against: string,
    handshake: H,
  ): void {
    const key = keyOf(peer);
    const slot = this.slots.get(key);
    if (slot?.kind === "fetching" && slot.token === token) {
      this.slots.set(key, { kind: "ready", token, handshake, against });
    }
  }

  /**
   * Empty the slot `token` holds — its fetch failed, its replacement was not made, or the
   * session made from it was committed. A slot another token holds is left as it is.
   */
  release(peer: { userId: string; deviceId: string }, token: number): void {
    const key = keyOf(peer);
    if (this.slots.get(key)?.token === token) this.slots.delete(key);
  }
}

function keyOf(peer: { userId: string; deviceId: string }): string {
  return `${peer.userId}\u0000${peer.deviceId}`;
}
