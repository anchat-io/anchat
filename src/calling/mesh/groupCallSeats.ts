/**
 * A group call's seat ops on call-cap sockets.
 *
 * Every op of a call goes on the ONE cap the pool bound to that call
 * (`CallCapPool.take`), on a socket opened with that cap (`CallCapSocket`), never
 * on the account's own socket: the server answers a seat op there
 * `SEAT_OP_NEEDS_CAP_SOCKET`, and would learn whose call it is. Nothing here
 * names a person or a device: a seat is a random id, proven by its secret (a
 * join, a decline) or by the cap bound to it (an add, a leave, a heartbeat).
 *
 * Every answer is the call's state (`GroupCallState`); a refusal is the server's
 * `RpcError`, read with `groupCallWire`'s helpers. One refusal is handled here
 * because it is the pool's to fix and nobody else's: `call_cap_expiring` on a
 * create or a join retires that cap and sends the op once more on a fresh one.
 *
 * Logs carry the op and the outcome, never a call, a seat, a cap or a secret.
 */

import { randomBytes, sha256 } from "@/data/crypto/core";
import { toHex } from "@/data/crypto/utils/encoding";
import { canonicalBytes } from "@/data/crypto/v2/canonical";
import { logger } from "@/infrastructure/logger";
import {
  NoCallCapError,
  type CallCap,
  type CallCapPool,
  type CapPurpose,
} from "@/calling/delivery/CallCapPool";
import {
  GROUP_CALL_OPS,
  GROUP_CALL_REASONS,
  isRefusal,
  parseGroupCallState,
  type GroupCallOp,
  type GroupCallState,
} from "./groupCallWire";

/** The label of a 1:1 call's origin tag: both its parties compute the same one. */
export const ORIGIN_TAG_LABEL = "anchat-gcall-origin-v1";

/** The anonymous socket a call cap opens (a `DoorSocketPool` keyed by the cap's token). */
export interface CallCapSocket {
  callWithToken(token: string, op: GroupCallOp, payload: Record<string, unknown>): Promise<unknown>;
}

/** A seat this device holds: its id, and the secret that proves it. */
export interface HeldSeat {
  seatId: string;
  /** 64 hex (32 bytes). */
  secret: string;
}

/** A seat drawn for someone else: its id, its secret (handed in their sealed ring), its hash (to the server). */
export interface DrawnSeat extends HeldSeat {
  secretHash: string;
}

const hex = (n: number): string => toHex(randomBytes(n));

/** A fresh call id: 32 hex, random, drawn by the adder. */
export function newGroupCallId(): string {
  return hex(16);
}

/** A seat for anyone: a random id and secret, and the secret's hash for the server. */
export function drawSeat(): DrawnSeat {
  const raw = randomBytes(32);
  return { seatId: hex(16), secret: toHex(raw), secretHash: toHex(sha256(raw)) };
}

/** The hex SHA-256 of a seat's 32-byte secret, as the server keeps it. */
export function seatSecretHash(secret: string): string {
  if (!/^[0-9a-f]{64}$/.test(secret)) throw new Error("a seat secret is 64 lowercase hex");
  const raw = new Uint8Array(32);
  for (let i = 0; i < 32; i++) raw[i] = parseInt(secret.slice(i * 2, i * 2 + 2), 16);
  return toHex(sha256(raw));
}

/**
 * The origin tag of the 1:1 call `originCallId`: what makes a
 * 1:1 call escalate once. Both its parties compute the same tag, so the second
 * to create is told the first's call.
 */
export function originTagOf(originCallId: string): string {
  return toHex(sha256(canonicalBytes([ORIGIN_TAG_LABEL, originCallId])));
}

export interface GroupCallSeatsDeps {
  pool: Pick<CallCapPool, "take" | "retire" | "reservedFor" | "promoteReserved">;
  socket: CallCapSocket;
}

export class GroupCallSeats {
  constructor(private readonly deps: GroupCallSeatsDeps) {}

  /**
   * The escalation of a live 1:1 call (`originCallId`): the call, this device's
   * seat joined on this call's cap, the others ringing — the origin peer's among
   * them. Refusals as the server names them (`origin_call_escalated` with the
   * winner, `GROUP_CALL_FULL`, …).
   */
  create(input: {
    callId: string;
    originCallId: string;
    media: "AUDIO" | "VIDEO";
    mine: HeldSeat;
    seats: readonly DrawnSeat[];
    /** The seat of the person who placed the 1:1 call: the one that may remove someone. */
    hostSeatId: string;
  }): Promise<GroupCallState> {
    return this.send(input.callId, "create", GROUP_CALL_OPS.create, {
      call_id: input.callId,
      origin_tag: originTagOf(input.originCallId),
      media: input.media,
      mine: { seat_id: input.mine.seatId, secret: input.mine.secret },
      seats: input.seats.map(s => ({ seat_id: s.seatId, secret_hash: s.secretHash })),
      host_seat_id: input.hostSeatId,
    });
  }

  /** The host removes `targetSeatId`, from this device's joined host seat. */
  remove(callId: string, mine: HeldSeat, targetSeatId: string): Promise<GroupCallState> {
    return this.send(callId, "bound", GROUP_CALL_OPS.remove, {
      call_id: callId,
      seat_id: mine.seatId,
      target_seat_id: targetSeatId,
    });
  }

  /** Ring new seats into the call, from this device's joined seat. */
  add(callId: string, mine: HeldSeat, seats: readonly DrawnSeat[]): Promise<GroupCallState> {
    return this.send(callId, "bound", GROUP_CALL_OPS.add, {
      call_id: callId,
      seat_id: mine.seatId,
      new: seats.map(s => ({ seat_id: s.seatId, secret_hash: s.secretHash })),
    });
  }

  /** Take `seat` on this device: a ring answered, a seat gone SILENT, a re-bind. */
  join(callId: string, seat: HeldSeat): Promise<GroupCallState> {
    return this.send(callId, "join", GROUP_CALL_OPS.join, {
      call_id: callId,
      seat_id: seat.seatId,
      secret: seat.secret,
    });
  }

  /**
   * Take `seat` again on a FRESH cap: the gateway no longer opens a socket
   * for the bound one, or the server no longer takes it. The fresh cap is reserved
   * for the call; once the server answered the join on it, it is the seat's and the
   * bound one is given up for good. A seat quiet past the re-bind window (20 s) is
   * bound to the new cap.
   */
  async joinOnFreshCap(callId: string, seat: HeldSeat): Promise<GroupCallState> {
    const bound = await this.deps.pool.take(callId, "bound").catch((err: unknown) => {
      if (err instanceof NoCallCapError) return null;
      throw err;
    });
    // Nothing is retired before the server answered: a join that never
    // reached it (an outage) keeps the bound cap and the reserved one, and the next beat
    // tries the SAME reserved cap. MUTATION: retire first — every offline beat burns a cap,
    // and a 2-4 minute outage empties the pool.
    const fresh = await this.deps.pool.reservedFor(callId);
    const state = await this.sendOn(fresh, GROUP_CALL_OPS.join, {
      call_id: callId,
      seat_id: seat.seatId,
      secret: seat.secret,
    });
    await this.deps.pool.promoteReserved(fresh.capId, bound?.capId ?? null);
    return state;
  }

  /** Decline a ringing seat: on any cap. */
  decline(callId: string, seat: HeldSeat): Promise<GroupCallState> {
    return this.send(callId, "decline", GROUP_CALL_OPS.decline, {
      call_id: callId,
      seat_id: seat.seatId,
      secret: seat.secret,
    });
  }

  /** This device's seat leaves the call. */
  leave(callId: string, seatId: string): Promise<GroupCallState> {
    return this.send(callId, "bound", GROUP_CALL_OPS.leave, { call_id: callId, seat_id: seatId });
  }

  /** This device's seat is still in the call; the answer is the call's state. */
  heartbeat(callId: string, seatId: string): Promise<GroupCallState> {
    return this.send(callId, "bound", GROUP_CALL_OPS.heartbeat, {
      call_id: callId,
      seat_id: seatId,
    });
  }

  private async send(
    callId: string,
    purpose: CapPurpose,
    op: GroupCallOp,
    payload: Record<string, unknown>,
  ): Promise<GroupCallState> {
    const startedAt = Date.now();
    const cap = await this.deps.pool.take(callId, purpose);
    const tookAt = Date.now();
    try {
      const state = await this.sendOn(cap, op, payload);
      // The two halves apart: the cap taken here, then the server's answer.
      logger.debug("call.mesh.seat_op_timing", {
        op,
        cap_ms: tookAt - startedAt,
        net_ms: Date.now() - tookAt,
      });
      return state;
    } catch (err) {
      // MUTATION: an expiring cap sent again as it is — the server refuses it again, and the
      // join (or the create) never lands while a fresh cap sits in the pool.
      if (
        purpose === "bound" ||
        !isRefusal(err, "VALIDATION_FAILED", GROUP_CALL_REASONS.capExpiring)
      ) {
        throw err;
      }
      logger.warn("call.mesh.cap_expiring_retired", { op });
      await this.deps.pool.retire(cap.capId);
      return this.sendOn(await this.deps.pool.take(callId, purpose), op, payload);
    }
  }

  private async sendOn(
    cap: CallCap,
    op: GroupCallOp,
    payload: Record<string, unknown>,
  ): Promise<GroupCallState> {
    const answer = await this.deps.socket.callWithToken(cap.token, op, payload);
    return parseGroupCallState(answer, `${op} answer`);
  }
}
