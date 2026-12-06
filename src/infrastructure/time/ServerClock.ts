/**
 * Server time, as this device can know it.
 *
 * WHY NOT `Date.now()`
 *
 * Two different questions lean on the time, and neither can be answered by the
 * phone's own clock:
 *
 *   - building a roster link: its `issued_at` is signed, the server refuses one
 *     more than five minutes after its database clock, and every authority
 *     question about the link is answered at that instant. A phone whose clock
 *     runs ten minutes fast could never renew its credential, and would lapse.
 *   - judging whether a device has lapsed: nothing is sealed to a lapsed
 *     device, and a phone a day out would seal to one, or refuse a live one.
 *
 * So the device measures its OFFSET to the server's database clock — every
 * `roster.chain` answer carries `server_now_ms` — and adds it to its own.
 *
 * TWO ANSWERS, TWO NAMES
 *
 *   - `nowMs()` — for JUDGING. The device clock corrected by the measured
 *     offset. Before anything was measured this launch, the device clock
 *     itself — deliberately, and said here rather than hidden in a `?? 0`: it
 *     is the clock the phone's owner keeps and no server can move, judging is
 *     a matter of days, and the first own-roster read of the launch measures
 *     the offset. A MEASURED offset beyond `MAX_SERVER_OFFSET_MS` throws, as
 *     for signing: a server answering "it is years ago" would otherwise make
 *     every lapsed device live again to this phone, and one answering "years
 *     ahead" would make every live device look lapsed.
 *   - `issuedAtIso()` — for SIGNING. Refuses when nothing was measured, and
 *     when the offset is larger than `MAX_SERVER_OFFSET_MS`: a clock that far
 *     out is a broken clock (or a server answering wrongly), and a link signed
 *     on it would lie about when it was made. Never a silent fallback to the
 *     device clock — that is precisely the link the server would refuse.
 */

import { MAX_SERVER_OFFSET_MS } from "@/data/crypto/v2/rosterPolicy";
import { formatStrictTime, parseStrictTime } from "@/data/crypto/v2/strictTime";

/** What a use case reads the time through. */
export interface ServerTime {
  /** Server time in ms, for judging (lapse, expiry). */
  nowMs(): number;
  /**
   * Server time for SIGNING, rounded down to `quantumMs` (the policy's
   * `signedTimeQuantumMs`). Throws when unknown or implausible.
   */
  issuedAtIso(quantumMs: number): string;
  /** The same, for a link extending a head signed at `previousIso`: never before it. */
  issuedAtNotBefore(previousIso: string, quantumMs: number): string;
}

/** Nothing has told this device what time the server thinks it is. */
export class ServerTimeUnknownError extends Error {
  constructor() {
    super("server time is unknown: no roster.chain answer has been measured yet");
    this.name = "ServerTimeUnknownError";
  }
}

/** The device clock and the server's disagree by more than anything honest explains. */
export class ClockSkewError extends Error {
  constructor(readonly offsetMs: number) {
    super(`the device clock is ${Math.round(offsetMs / 60000)} min away from the server's`);
    this.name = "ClockSkewError";
  }
}

export class ServerClock implements ServerTime {
  private offsetMs: number | null = null;
  /** The device's own clock at the last measurement; null until one. */
  private observedAtDeviceMs: number | null = null;

  constructor(private readonly deviceNow: () => number = () => Date.now()) {}

  /**
   * Record one measurement: the server said `serverNowMs` somewhere between
   * `sentAtMs` and `receivedAtMs` on this device's clock. The midpoint is the
   * best estimate of when it said it (the usual NTP-style assumption that the
   * two legs take as long as each other).
   */
  observe(serverNowMs: number, sentAtMs: number, receivedAtMs: number): void {
    if (!Number.isFinite(serverNowMs) || !(receivedAtMs >= sentAtMs)) {
      throw new Error(
        `ServerClock: not a measurement (${serverNowMs}, ${sentAtMs}..${receivedAtMs})`,
      );
    }
    // Whole milliseconds, like every time it is added to: the midpoint of an
    // odd round trip is half a millisecond, and a fractional `nowMs()` was
    // stored as such in a session's state, which then refused to load (an
    // integer is required there) — the session was lost after its first
    // message.
    this.offsetMs = Math.round(serverNowMs - (sentAtMs + receivedAtMs) / 2);
    this.observedAtDeviceMs = receivedAtMs;
  }

  /**
   * Was the server's time measured within `maxAgeMs`, on this device's clock?
   *
   * For an irreversible step that waits for "a fresh server time" (the purge of
   * a retired signed prekey): `nowMs()` before any measurement is the
   * device clock, which is right for judging a lapse and wrong for deleting a
   * key. False before the first measurement — not "fresh enough by default".
   */
  measuredWithin(maxAgeMs: number): boolean {
    if (this.observedAtDeviceMs === null) return false;
    const age = this.deviceNow() - this.observedAtDeviceMs;
    return age >= 0 && age <= maxAgeMs;
  }

  /**
   * This device's own clock, as the clock reads it — what a caller timing a
   * request for `observe` must read, so the measurement and the answers are
   * on one clock.
   */
  deviceNowMs(): number {
    return this.deviceNow();
  }

  /** The measured offset, or null when there is none. For logs and tests. */
  offset(): number | null {
    return this.offsetMs;
  }

  /** Has a server answer been measured this launch? */
  measured(): boolean {
    return this.offsetMs !== null;
  }

  nowMs(): number {
    if (this.offsetMs === null) return this.deviceNow();
    if (Math.abs(this.offsetMs) > MAX_SERVER_OFFSET_MS) throw new ClockSkewError(this.offsetMs);
    return this.deviceNow() + this.offsetMs;
  }

  /**
   * The `issued_at` of a link built on a head signed at `previousIso`: server
   * time, and never before the head. Two devices' offsets each carry
   * half a round trip of error, and a link dated before the one it extends is
   * refused for good — so a rebuild a moment after another device's link takes
   * the head's own time instead. The head is verified, so this says nothing
   * untrue about when the link was made: it was made after the head.
   */
  issuedAtNotBefore(previousIso: string, quantumMs: number): string {
    const now = this.issuedAtIso(quantumMs);
    return parseStrictTime(now) < parseStrictTime(previousIso) ? previousIso : now;
  }

  /**
   * Rounded DOWN, never up: a signed time ahead of the server is refused
   * (`issued_in_future`), one behind it is how every link already arrives.
   */
  issuedAtIso(quantumMs: number): string {
    if (this.offsetMs === null) throw new ServerTimeUnknownError();
    if (Math.abs(this.offsetMs) > MAX_SERVER_OFFSET_MS) throw new ClockSkewError(this.offsetMs);
    if (!Number.isInteger(quantumMs) || quantumMs < 1) {
      throw new Error(`ServerClock: ${quantumMs} is not a signing step`);
    }
    const now = Math.round(this.deviceNow() + this.offsetMs);
    return formatStrictTime(now - (now % quantumMs));
  }
}
