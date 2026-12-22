/**
 * A person's act that needs the account's relations (a scan of a friend's code) waits for them
 * only while they are on their way: never for a connection that is not there.
 *
 * "On their way" (`coming`) is the composition root's: the serving run has begun (its first step
 * builds them), or the account is started and its socket is open, or making this start's very
 * first try (`StartSocket`). It is asked when the wait begins and again on every change of the
 * socket's state: a socket that drops while the person waits ends the wait at once.
 */
import type { ConnectionState } from "@/infrastructure/sync/types";

/**
 * Whether the account's socket can bring what a person waits for: open, or on the first try of
 * this start (a cold launch connects in well under the person's deadline). A socket that has
 * failed once this start (`reconnecting`, `disconnected`) or that was closed for good brings
 * nothing: the person is told at once, as before the wait existed. A forced reconnect's
 * `connecting` after the start already saw another state is not a first try either.
 */
export class StartSocket {
  private started = false;
  private firstTry = false;

  /** The account's start ran; `state` is the socket's state at that moment. */
  begin(state: ConnectionState): void {
    this.started = true;
    this.firstTry = state === "disconnected" || state === "connecting";
  }

  /** Every change of the socket's state, in order. */
  seen(state: ConnectionState): void {
    if (state !== "connecting") this.firstTry = false;
  }

  /** The socket can bring it now. */
  comingWith(state: ConnectionState): boolean {
    if (!this.started) return false;
    // MUTATION: any state but `disconnected`/`revoked` counted — offline the client sits in
    //   `connecting`/`reconnecting`, and a scan spins its whole deadline.
    return state === "connected" || (state === "connecting" && this.firstTry);
  }
}
export interface RelationsComingDeps {
  /** The relations are built now. */
  wired(): boolean;
  /** They are on their way (read each time; nothing kept). */
  coming(): boolean;
  /** Called once with whether they were built, when they are (or the stack ends first). */
  onWired(settle: (wired: boolean) => void): () => void;
  /** The socket's state changed. */
  onStateChange(changed: () => void): () => void;
  /** The clock (ms) `untilMs` is on. */
  now(): number;
  after(ms: number, fn: () => void): () => void;
}

/**
 * True once the relations are built; false at once when nothing is bringing them, when the
 * socket drops while waiting, or at `untilMs`.
 * MUTATION: waited for whatever the socket says — a scan with no connection spins 15 s.
 */
export function whenRelationsComing(deps: RelationsComingDeps, untilMs: number): Promise<boolean> {
  if (deps.wired()) return Promise.resolve(true);
  if (!deps.coming()) return Promise.resolve(false);
  return new Promise<boolean>(resolve => {
    let settled = false;
    const offs: Array<() => void> = [];
    const finish = (wired: boolean): void => {
      if (settled) return;
      settled = true;
      for (const off of offs) off();
      resolve(wired);
    };
    offs.push(deps.onWired(finish));
    offs.push(
      deps.onStateChange(() => {
        if (!deps.wired() && !deps.coming()) finish(false);
      }),
    );
    offs.push(deps.after(Math.max(0, untilMs - deps.now()), () => finish(false)));
  });
}
