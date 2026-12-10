/**
 * Where the time to a ring goes: the waits of one ring, filled as it is placed, logged by the
 * call's setup (`call.setup_timing`, `call.mesh.add_timing`). Counts and milliseconds only: no
 * id of a person, a device, a door or a call ever goes in. Stamps are `Date.now()`, never an
 * await.
 */

import { logger } from "@/infrastructure/logger";

/** One device's ring: the ring seal `r`, the call handshake (its key claim), the deposit. */
export interface DeviceRingTiming {
  seal_ms: number | null;
  claim_ms: number | null;
  deposit_ms: number | null;
}

/** One person's ring: the door read, then each device rung. */
export interface RingTiming {
  link_ms: number | null;
  devices: number;
  per_device: DeviceRingTiming[];
}

export function newRingTiming(): RingTiming {
  return { link_ms: null, devices: 0, per_device: [] };
}

export function newDeviceRingTiming(): DeviceRingTiming {
  return { seal_ms: null, claim_ms: null, deposit_ms: null };
}

/** A stopwatch: `lap()` answers the milliseconds since the last lap (or the start). */
export function stopwatch(now: () => number = Date.now): { lap(): number; total(): number } {
  const start = now();
  let last = start;
  return {
    lap() {
      const t = now();
      const ms = t - last;
      last = t;
      return ms;
    },
    total() {
      return now() - start;
    },
  };
}

/**
 * One add to a call (`call.mesh.add_timing`): the escalation's steps (a 1:1 call growing into a
 * group call), then the add and each invitee's ring. A step the add never reached stays null.
 */
export interface AddTiming {
  veto_ms: number | null;
  create_ms: number | null;
  seat_sent_ms: number | null;
  peer_joined_ms: number | null;
  /** The server reads while waiting for the peer's join. */
  polls: number;
  /** From the peer's join to the add: its seats admitted, the connection adopted, the state applied. */
  adopt_ms: number | null;
  /** The call's history writes done while the add ran: queued, off its path (any state applied). */
  record_ms: number;
  add_ms: number | null;
  invitees: RingTiming[];
}

export function newAddTiming(): AddTiming {
  return {
    veto_ms: null,
    create_ms: null,
    seat_sent_ms: null,
    peer_joined_ms: null,
    polls: 0,
    adopt_ms: null,
    record_ms: 0,
    add_ms: null,
    invitees: [],
  };
}

/** How a ring reached this phone's JS: its push, a relayed frame on the socket, or a pulled deposit. */
export type RingVia = "push" | "socket" | "pull";

/** The inbox's word for how a frame came, as a ring's `via`. */
export function ringViaOf(frameVia: "stored" | "relayed"): RingVia {
  return frameVia === "relayed" ? "socket" : "pull";
}

/**
 * A ring seated in JS for the first time (`call.ring_seen`): how it came and how old it was.
 * No id of the call or of anyone in it.
 */
export function logRingSeen(
  via: RingVia,
  startedAtMs: number | null,
  kind: "p2p" | "mesh",
  now: number = Date.now(),
): void {
  logger.info("call.ring_seen", {
    via,
    age_ms: startedAtMs === null || !Number.isFinite(startedAtMs) ? null : now - startedAtMs,
    kind,
  });
}
