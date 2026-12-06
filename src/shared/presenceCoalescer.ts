/**
 * One presence update per actual change.
 *
 * Presence is one fact per device — online or not — but several things report
 * it: AppState edges, the heartbeat, a WS reconnect, the Ghost Trail toggle, the
 * effect that owns them re-keying as the account goes live. Each used to send on
 * its own, so one unlock produced about twelve `presence.update` calls in a few
 * seconds. The server needed one.
 *
 * This is the single place a presence update leaves from (`presenceSender.ts`
 * holds the one instance per account). Triggers `request` a status; the
 * coalescer decides what is actually sent:
 *
 *   - LAST VALUE WINS. Requests inside one settle window collapse to the last
 *     status asked for. A burst of N identical requests is one update.
 *   - SINGLE FLIGHT. Deliveries leave one at a time, so a status cannot be
 *     overtaken by one still in the air. A status requested during a flight is
 *     sent once, after it.
 *   - NO REPEAT OF WHAT PEERS ALREADY HOLD — for anything but OFFLINE. A request
 *     for the status last delivered sends nothing unless it is a REASSERT: the
 *     heartbeat (the ephemeral key has a TTL) and a reconnect (the old socket's
 *     state died with it) exist precisely to say it again.
 *   - OFFLINE IS ALWAYS SENT. `delivered` is what this coalescer last saw land,
 *     not a proof of what peers hold (a delivery can land after it was
 *     superseded, a gateway can drop a clear), and a wrong "OFFLINE is already
 *     held" keeps a backgrounded device looking online until the TTL. Sending
 *     OFFLINE twice costs a ping; skipping it once costs the privacy guarantee.
 *   - URGENT skips the settle window. The background edge and the Ghost Trail
 *     toggle use it. An urgent OFFLINE also does not wait behind a delivery
 *     already in the air — that flight can take seconds on a slow gateway and
 *     miss the short window iOS gives before it suspends JS. It leaves at once,
 *     and is sent AGAIN when the earlier flight lands, so the last thing peers
 *     were told is OFFLINE (unless a later request says otherwise).
 *
 * What is NOT here: whether to send at all (ghost trail, device membership,
 * client readiness). Those live in the deliver function, which answers whether
 * the update really went out. A refused or failed delivery leaves `delivered`
 * as it was.
 *
 * Pure of React, the SDK and the DB: timers come in through `timers`, so a spec
 * drives it with fake ones.
 */

import { logStepFailure } from "@/infrastructure/sync/failureLog";

export type PresenceStatus = "ONLINE" | "OFFLINE" | "AWAY" | "BUSY";

export interface PresenceRequestOptions {
  /** Send now instead of after the settle window. For the edges that must beat a suspension. */
  urgent?: boolean;
  /** Send even when this is what peers already hold: heartbeat, new socket. */
  reassert?: boolean;
}

interface PresenceTimers {
  set: (fn: () => void, ms: number) => unknown;
  clear: (handle: unknown) => void;
}

const GLOBAL_TIMERS: PresenceTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

interface Wanted {
  status: PresenceStatus;
  reassert: boolean;
  /** The settle window has passed (or the request was urgent): it may be sent. */
  due: boolean;
}

export class PresenceCoalescer {
  private wanted: Wanted | null = null;
  private delivered: PresenceStatus | null = null;
  /** Bumped by `forget()`; a delivery that began under an older one records nothing. */
  private epoch = 0;
  private draining = false;
  private flight: Promise<void> | null = null;
  /** Urgent OFFLINEs sent past a flight in the air; the drain lets them land first. */
  private readonly ahead = new Set<Promise<void>>();
  private timer: unknown = null;
  private closed = false;

  /**
   * @param deliver sends one update; true when it really went out, false when it
   *   was withheld or failed (the reason is the deliverer's to log).
   * @param settleMs how long a non-urgent request waits for a later one to
   *   replace it.
   */
  constructor(
    private readonly deliver: (status: PresenceStatus) => Promise<boolean>,
    private readonly settleMs: number,
    private readonly timers: PresenceTimers = GLOBAL_TIMERS,
  ) {}

  /** Ask for `status`. Returns at once; the update, if one is due, leaves later. */
  request(status: PresenceStatus, options: PresenceRequestOptions = {}): void {
    // The account said goodbye (`close`): whatever still asks for it — the lock
    // standing flipping on the account change — speaks for an account that is gone.
    if (this.closed) return;
    const sameAsWanted = this.wanted?.status === status;
    this.wanted = {
      status,
      reassert: Boolean(options.reassert) || (sameAsWanted && Boolean(this.wanted?.reassert)),
      due: Boolean(options.urgent),
    };
    this.clearTimer();
    if (options.urgent) {
      // The request stays queued either way: behind a flight it is the re-send
      // that makes OFFLINE the last word once that flight lands.
      if (status === "OFFLINE" && this.draining) this.sendAhead(status);
      this.flush();
      return;
    }
    this.timer = this.timers.set(() => {
      this.timer = null;
      if (this.wanted) this.wanted.due = true;
      this.flush();
    }, this.settleMs);
  }

  /**
   * Drop a request still waiting out its settle window (the owner re-keyed).
   * A request that is already DUE — an urgent one queued behind a flight — is
   * kept: it is not the owner's churn, it is something that has to be said.
   */
  cancelPending(): void {
    if (this.wanted && !this.wanted.due) {
      this.clearTimer();
      this.wanted = null;
    }
  }

  /**
   * Forget everything, due or not: the account stopped acting for itself, so
   * nothing it said before stands and nothing it was about to say may go out.
   */
  forget(): void {
    this.clearTimer();
    this.wanted = null;
    this.delivered = null;
    // A delivery already in the air was started for the account as it was
    // before this; when it lands it must not write that into `delivered`.
    this.epoch += 1;
  }

  /**
   * The account is gone for good: it has said its last word. Every request from
   * here on is a no-op that logs nothing. `forget()` is not enough for that — a
   * request after it makes `wanted` again, and the late OFFLINE of an account
   * change then reaches a socket that is already stopped.
   */
  close(): void {
    this.forget();
    this.closed = true;
  }

  /**
   * The goodbye was said but the account did not leave (a teardown that failed
   * after it): the account acts for itself again. A closed coalescer for an
   * account that is still signed in is a state that must not outlive its cause.
   */
  reopen(): void {
    this.closed = false;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Resolves once nothing is in the air. For specs and for awaiting a flush. */
  async idle(): Promise<void> {
    while (this.draining || this.ahead.size > 0) {
      await Promise.all([this.flight, ...this.ahead]);
    }
  }

  private clearTimer(): void {
    if (this.timer === null) return;
    this.timers.clear(this.timer);
    this.timer = null;
  }

  private sendAhead(status: PresenceStatus): void {
    const epoch = this.epoch;
    const sent: Promise<void> = this.deliver(status)
      .then(ok => {
        if (ok && this.epoch === epoch) this.delivered = status;
      })
      .catch(err => {
        logStepFailure("presence.coalescer_failed", err);
      })
      .finally(() => {
        this.ahead.delete(sent);
      });
    this.ahead.add(sent);
  }

  private flush(): void {
    if (this.draining) return; // the running drain re-reads `wanted` when its delivery lands
    this.draining = true;
    this.flight = this.drain().catch(err => {
      logStepFailure("presence.coalescer_failed", err);
    });
  }

  /**
   * `draining` is cleared in the same synchronous step as the loop's last check
   * (the `finally`), never a promise turn later: a request landing in between
   * would see a flight that is already over and leave its status unsent.
   */
  private async drain(): Promise<void> {
    try {
      while (this.wanted?.due) {
        const { status, reassert } = this.wanted;
        this.wanted = null;
        if (status !== "OFFLINE" && status === this.delivered && !reassert) continue;
        // Anything sent past the last flight lands first: this delivery is the
        // later word and must be the last one peers hear.
        if (this.ahead.size > 0) await Promise.all([...this.ahead]);
        const epoch = this.epoch;
        let ok = false;
        try {
          ok = await this.deliver(status);
        } catch (err) {
          // A delivery that threw is a delivery that did not happen. It must
          // not end the loop: a request queued behind it (an OFFLINE) is still
          // due and still has to go out.
          logStepFailure("presence.coalescer_failed", err);
        }
        if (ok && this.epoch === epoch) this.delivered = status;
      }
    } finally {
      this.draining = false;
    }
  }
}
