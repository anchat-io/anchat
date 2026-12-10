/**
 * The wire of a group call on anonymous seats: the seat ops the device sends on a call-cap socket, the cap
 * mint it asks on its own socket, the refusals the server answers with, and
 * the parsing of each at the boundary. ONE place, read against the server
 * (`serverless/oramahost/groupcalls.go`): a name that changes there changes
 * here and nowhere else.
 *
 * THE SERVER'S CALL NAMES NOBODY. It holds seats — a random id, the hash of a
 * secret the adder handed the seat's holder in its sealed ring, the join epoch
 * and a state — and answers every op with the WHOLE call (`GroupCallState`) at
 * its `version`: a device orders by it, and reads who sits where from the roster
 * the parties seal among themselves (`group.roster`), never from the server.
 *
 * Every answer is validated here, once (the engineering rules); what comes out is
 * typed and trusted by the code that reads it. A malformed one is an error
 * naming what was wrong, never a guess.
 */

import { RpcError } from "@/infrastructure/sync/types";

/** The seat ops, all on a call-cap socket (`group-call.<verb>` names `group-call-<verb>`). */
export const GROUP_CALL_OPS = {
  create: "group-call.create",
  add: "group-call.add",
  join: "group-call.join",
  decline: "group-call.decline",
  leave: "group-call.leave",
  heartbeat: "group-call.heartbeat",
  /** The host removes a joined seat (the host seat's cap alone may). */
  remove: "group-call.remove",
} as const;

export type GroupCallOp = (typeof GROUP_CALL_OPS)[keyof typeof GROUP_CALL_OPS];

/**
 * The cap mint, on the device's own (credential) socket: always a batch of eight call caps and,
 * beside them, a batch of four TURN caps while the device's TURN-cap budget allows;
 * else the TURN half says why it was withheld (`turn_caps_withheld`).
 */
export const CALL_CAP_MINT_OP = "call-cap.mint";

/** The one op a TURN cap's socket may send (rpc-router: every other socket refuses it by name). */
export const TURN_CREDENTIALS_OP = "turn.credentials";

/** Refusals with a meaning of their own on the client. */
export const GROUP_CALL_REFUSALS = {
  /**
   * The veto round said no: the adder's own check, a party's veto, or a
   * party that did not answer in time. ONE opaque name, said on the client: never
   * which party, never why (a block, no door to the invitee, an unpaid adder).
   */
  addRefused: "CALL_ADD_REFUSED",
  /** Unknown seat or wrong secret: one name for both. Never carries the state. */
  seatRefused: "SEAT_REFUSED",
  /** The seat is bound to another cap that still beats: answered on another device. */
  seatTaken: "SEAT_TAKEN",
  /** The call would hold more than 4 seats not gone. */
  full: "GROUP_CALL_FULL",
} as const;

/** The reasons a `CONFLICT` / `VALIDATION_FAILED` / `RATE_LIMITED` seat op names. */
export const GROUP_CALL_REASONS = {
  /** The other origin party escalated the same 1:1 call first: its call is named. */
  originEscalated: "origin_call_escalated",
  callNotLive: "call_not_live",
  seatGone: "seat_gone",
  /** A cap serves one call. */
  capUsed: "call_cap_used",
  /** A create or a join on a cap with less than 13 h left. */
  capExpiring: "call_cap_expiring",
  callIdTaken: "call_id_taken",
  seatIdTaken: "seat_id_taken",
  /** The device's two batches a day are spent (`retry_after`). */
  capBudget: "call_cap_budget",
  /** One cap's 600 ops an hour are spent (`retry_after`). */
  capOpsBudget: "call_cap_ops_budget",
  /** A remove from a seat that is not the call's host seat. */
  notHost: "not_host",
  /** A remove of a seat that rings: a ring is not removed. */
  targetNotJoined: "target_not_joined",
} as const;

/** The server's ring window (`GroupCallRingSeconds`): a seat rung longer is MISSED. */
export const GROUP_CALL_RING_MS = 30_000;
/** A joined seat whose last beat is older may be bound again by its secret (`GroupCallRebindSeconds`). */
export const GROUP_CALL_REBIND_MS = 20_000;
/** A seat holds 4 at most, this device's own included (`GroupCallMaxSeats`). */
export const GROUP_CALL_MAX_SEATS = 4;

/** Why a seat is no longer in the call. */
export type LeftReason = "LEFT" | "DECLINED" | "MISSED" | "SILENT" | "ENDED";

const LEFT_REASONS: ReadonlySet<string> = new Set([
  "LEFT",
  "DECLINED",
  "MISSED",
  "SILENT",
  "ENDED",
]);

/** Where a seat stands. */
export type SeatPhase = "ringing" | "joined" | "gone";

const PHASES: ReadonlySet<string> = new Set(["ringing", "joined", "gone"]);

/** One seat, as every answer names it: no person, no device. */
export interface SeatState {
  seatId: string;
  state: SeatPhase;
  leftReason: LeftReason | null;
  /** The join epoch: 0 while it never joined, the call's max + 1 at every (re)join. */
  joinSeq: number;
  /** The host removed this seat (gone, LEFT): it can never be joined again. */
  removed: boolean;
}

export type EndReason = "EMPTY" | "UNANSWERED" | "SWEPT";

/** The whole call, as every seat op answers it. */
export interface GroupCallState {
  callId: string;
  version: number;
  ended: boolean;
  endReason: EndReason | null;
  /** The seat that may remove someone (the person who placed the 1:1 call); null for none. */
  hostSeatId: string | null;
  seats: SeatState[];
}

/** One call cap as the mint hands it out. */
export interface MintedCallCap {
  capId: string;
  resource: string;
  token: string;
  /** Unix seconds. */
  expiresAt: number;
}

/** One TURN cap as the mint hands it out (`t1.pool.<random>`, 24 h: one budget window). */
export interface MintedTurnCap {
  capId: string;
  token: string;
  /** Unix seconds. */
  expiresAt: number;
}

/** An answer of the server that is not the contract's shape. */
export class GroupCallWireError extends Error {
  constructor(what: string, problem: string) {
    super(`[group call wire] ${what}: ${problem}`);
    this.name = "GroupCallWireError";
  }
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new GroupCallWireError(what, "not an object");
  }
  return value as Record<string, unknown>;
}

const HEX32 = /^[0-9a-f]{32}$/;

function hex32(data: Record<string, unknown>, field: string, what: string): string {
  const value = data[field];
  if (typeof value !== "string" || !HEX32.test(value)) {
    throw new GroupCallWireError(what, `${field} is not 32 lowercase hex`);
  }
  return value;
}

function count(value: unknown, field: string, what: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new GroupCallWireError(what, `${field} is not a whole number`);
  }
  return value as number;
}

function parseSeat(value: unknown, what: string): SeatState {
  const data = record(value, what);
  const state = data.state;
  if (typeof state !== "string" || !PHASES.has(state)) {
    throw new GroupCallWireError(what, `state ${String(state)} is not one of the contract's`);
  }
  // The server omits nothing: an empty reason is a seat not gone.
  const reason = data.left_reason;
  if (
    reason !== undefined &&
    reason !== null &&
    reason !== "" &&
    !LEFT_REASONS.has(String(reason))
  ) {
    throw new GroupCallWireError(
      what,
      `left_reason ${String(reason)} is not one of the contract's`,
    );
  }
  const leftReason = reason === undefined || reason === null || reason === "" ? null : reason;
  if ((state === "gone") !== (leftReason !== null)) {
    throw new GroupCallWireError(what, "a seat gone names its reason, and only a seat gone");
  }
  // Absent from a server before it: no seat was ever removed there.
  if (data.removed !== undefined && typeof data.removed !== "boolean") {
    throw new GroupCallWireError(what, "removed is not a boolean");
  }
  const removed = data.removed === true;
  if (removed && (state !== "gone" || leftReason !== "LEFT")) {
    throw new GroupCallWireError(what, "a seat removed is gone, LEFT");
  }
  return {
    seatId: hex32(data, "seat_id", what),
    state: state as SeatPhase,
    leftReason: leftReason as LeftReason | null,
    joinSeq: count(data.join_seq, "join_seq", what),
    removed,
  };
}

/** The whole call, from an answer (or a refusal's `details.state`). */
export function parseGroupCallState(value: unknown, what: string): GroupCallState {
  const data = record(value, what);
  if (typeof data.ended !== "boolean") throw new GroupCallWireError(what, "ended is not a boolean");
  const reason = data.end_reason;
  const endReason = reason === undefined || reason === null || reason === "" ? null : reason;
  if (
    endReason !== null &&
    endReason !== "EMPTY" &&
    endReason !== "UNANSWERED" &&
    endReason !== "SWEPT"
  ) {
    throw new GroupCallWireError(what, `end_reason ${String(endReason)}`);
  }
  if ((endReason !== null) !== data.ended) {
    throw new GroupCallWireError(what, "an ended call names its reason, and only an ended one");
  }
  if (!Array.isArray(data.seats)) throw new GroupCallWireError(what, "seats is not a list");
  const seats = data.seats.map(s => parseSeat(s, what));
  if (new Set(seats.map(s => s.seatId)).size !== seats.length) {
    throw new GroupCallWireError(what, "a seat is named twice");
  }
  // Absent (a call created with none, or a server before it): nobody may remove.
  const hostSeatId =
    data.host_seat_id === undefined || data.host_seat_id === null || data.host_seat_id === ""
      ? null
      : hex32(data, "host_seat_id", what);
  return {
    callId: hex32(data, "call_id", what),
    version: count(data.version, "version", what),
    ended: data.ended,
    endReason: endReason as EndReason | null,
    hostSeatId,
    seats,
  };
}

/** The mint's answer: a batch of caps. */
export function parseMintedCaps(value: unknown): MintedCallCap[] {
  const what = `${CALL_CAP_MINT_OP} answer`;
  const caps = record(value, what).caps;
  if (!Array.isArray(caps) || caps.length === 0) {
    throw new GroupCallWireError(what, "caps is not a non-empty list");
  }
  return caps.map(c => {
    const cap = record(c, what);
    const resource = cap.resource;
    if (typeof resource !== "string" || !/^c1\.pool\.[0-9a-f]{32}$/.test(resource)) {
      throw new GroupCallWireError(what, "resource is not a call cap's");
    }
    if (typeof cap.cap_id !== "string" || cap.cap_id === "") {
      throw new GroupCallWireError(what, "cap_id is not a non-empty string");
    }
    if (typeof cap.token !== "string" || cap.token === "") {
      throw new GroupCallWireError(what, "token is not a non-empty string");
    }
    return {
      capId: cap.cap_id,
      resource,
      token: cap.token,
      expiresAt: count(cap.expires_at, "expires_at", what),
    };
  });
}

/**
 * The TURN half of a mint's answer, a fact apart from its call caps (review fix 1, b46): either
 * the batch of TURN caps, or the reason the server withheld it — the device's TURN-cap budget
 * spent (`turn_cap_mint_budget`, with `retry_after`), or a budget or a mint that failed
 * (`turn_cap_budget_unread`, `turn_cap_mint_refused`: retryable). A withheld half never makes the
 * call caps of the same answer unreadable: they are delivered and kept either way.
 */
export type MintedTurnHalf =
  | { kind: "caps"; caps: MintedTurnCap[] }
  | {
      kind: "withheld";
      reason: string;
      /** Seconds the server asks to wait before the next batch can carry TURN caps; null: none named. */
      retryAfterS: number | null;
    };

/**
 * The mint's TURN half (`turn_caps`, beside `caps`): a non-empty list of TURN caps, or an empty
 * list with `turn_caps_withheld` naming why. An empty list with no reason, a list beside a reason,
 * or a missing list is not the contract's: there is one way to TURN, a cap socket, and no answer is
 * read as "no TURN this time" without the server saying so.
 */
export function parseMintedTurnHalf(value: unknown): MintedTurnHalf {
  const what = `${CALL_CAP_MINT_OP} answer`;
  const answer = record(value, what);
  const caps = answer.turn_caps;
  if (!Array.isArray(caps)) {
    throw new GroupCallWireError(what, "turn_caps is not a list");
  }
  const withheld = answer.turn_caps_withheld;
  if (caps.length === 0) {
    if (withheld === undefined) {
      throw new GroupCallWireError(what, "turn_caps is empty and names no reason");
    }
    const why = record(withheld, `${what} turn_caps_withheld`);
    if (typeof why.reason !== "string" || why.reason === "") {
      throw new GroupCallWireError(what, "turn_caps_withheld names no reason");
    }
    const retryAfter = why.retry_after;
    if (retryAfter !== undefined && !(Number.isFinite(retryAfter) && (retryAfter as number) >= 0)) {
      throw new GroupCallWireError(
        what,
        "turn_caps_withheld retry_after is not a number of seconds",
      );
    }
    return {
      kind: "withheld",
      reason: why.reason,
      retryAfterS: retryAfter === undefined ? null : (retryAfter as number),
    };
  }
  if (withheld !== undefined) {
    throw new GroupCallWireError(what, "turn_caps are listed beside a reason they were withheld");
  }
  return {
    kind: "caps",
    caps: caps.map(c => {
      const cap = record(c, what);
      const resource = cap.resource;
      if (typeof resource !== "string" || !/^t1\.pool\.[0-9a-f]{32}$/.test(resource)) {
        throw new GroupCallWireError(what, "resource is not a TURN cap's");
      }
      if (typeof cap.cap_id !== "string" || cap.cap_id === "") {
        throw new GroupCallWireError(what, "a TURN cap's cap_id is not a non-empty string");
      }
      if (typeof cap.token !== "string" || cap.token === "") {
        throw new GroupCallWireError(what, "a TURN cap's token is not a non-empty string");
      }
      return {
        capId: cap.cap_id,
        token: cap.token,
        expiresAt: count(cap.expires_at, "expires_at", what),
      };
    }),
  };
}

/** The `reason` a refusal names, or null. */
export function refusalReason(err: unknown): string | null {
  if (!(err instanceof RpcError)) return null;
  const reason = err.details?.reason;
  return typeof reason === "string" ? reason : null;
}

/** Whether `err` is the server's refusal `code` (with `reason`, when given). */
export function isRefusal(err: unknown, code: string, reason?: string): boolean {
  if (!(err instanceof RpcError) || err.code !== code) return false;
  return reason === undefined || refusalReason(err) === reason;
}

/** The call a lost escalation race names: the other party escalated first. Null otherwise. */
export function escalatedTo(err: unknown): string | null {
  if (!isRefusal(err, "CONFLICT", GROUP_CALL_REASONS.originEscalated)) return null;
  const winner = (err as RpcError).details?.call_id;
  return typeof winner === "string" && HEX32.test(winner) ? winner : null;
}

/**
 * The call's state a refusal carries (`SEAT_TAKEN`, `GROUP_CALL_FULL`, `CONFLICT
 * call_not_live` / `seat_gone`), or null — `SEAT_REFUSED` never carries one.
 */
export function stateOfRefusal(err: unknown): GroupCallState | null {
  if (!(err instanceof RpcError)) return null;
  const state = err.details?.state;
  return state === undefined || state === null
    ? null
    : parseGroupCallState(state, `${err.code} state`);
}

/** How long a `RATE_LIMITED` refusal asks to wait, in ms, or null when it names none. */
export function retryAfterMs(err: unknown): number | null {
  if (!(err instanceof RpcError) || err.code !== "RATE_LIMITED") return null;
  const seconds = err.details?.retry_after;
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0
    ? Math.ceil(seconds * 1000)
    : null;
}

/** The seat of `seatId` in `state`, or null. */
export function seatOf(state: GroupCallState, seatId: string): SeatState | null {
  return state.seats.find(s => s.seatId === seatId) ?? null;
}
