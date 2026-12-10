/**
 * A call's events over doors.
 *
 * Every frame of a call, the ring included, is the inner payload of a call-domain envelope (the
 * existing `CallCrypto` sessions), deposited or relayed through a door: the server stores the ring and
 * relays the rest, and reads none of it. The payload is JSON
 *
 *   { "call_id": <id>, "n": <u32>, "type": <type>, "body": { … } }
 *
 * `n` counts the frames ONE device sends in one call, from 0. A receiver keeps a 64-wide anti-replay
 * window per (call, sending device) and drops a frame it already took, or one more than 63 below the
 * highest it took, as `CALL_FRAME_REPLAYED` (logged, no state change): the ring, its end and the answer
 * travel stored AND relayed, so a frame may come twice and out of order, and the counter inside the seal
 * is what makes it count once (`CallFrameCounter`).
 *
 * Types (1:1): `call.ring {media, started_at_ms, sdp_offer, r_hash}` (`r_hash`: hex SHA-256 of the `r`
 * sent to THIS device, how a ring reported before the first unlock is found again), `call.answer {sdp}`,
 * `call.reject {reason}`, `call.cancel {}`, `call.taken {by_device}`, `call.end {}`, `call.ice
 * {candidates}`, `call.renegotiate {sdp}`, `call.media {audio, video}`, `call.reaction {emoji}`,
 * `call.offer-request {kinds}` (the callee asks the caller to offer).
 *
 * Types (group calls): a group call's frames ride the same envelopes, per pair of
 * parties. Control: `group.veto-ask {ask_id, origin_call_id, invitees, adder_tier_cert}` and
 * `group.veto-answer {ask_id, ok}` (the veto round, before anyone is rung), `group.roster {version,
 * seats}` (who sits on which seat, sealed among the parties: the server's seats name nobody), and
 * `group.seat {call_id, seat_id, seat_secret, media, started_at_ms, origin_call_id, r_hash, roster,
 * adder_tier_cert}` — a seat handed to its holder: the handshake of an invitee's ring (`r_hash` the
 * ring seal's, `origin_call_id` null), or, on the 1:1 call it grows from, the origin peer's seat
 * (`origin_call_id` that call, `r_hash` null). A group ring carries no offer: the joiner offers.
 * Per pair: `group.offer {join_seq, offer_seq, sdp}`, `group.answer {join_seq, answers_offer, sdp}`,
 * `group.ice {join_seq, candidates}`, `group.renegotiate {join_seq, kinds, recover}` (the pair's
 * negotiation lane, `meshNegotiation.ts`; `join_seq` the sender's join epoch) and `group.media
 * {audio, video}`. `ask_id` (32 hex) ties an answer to the ask it answers: a late answer of an
 * earlier ask never counts for a later one. `group.leave {join_seq}`: the sender hung up — to each
 * joined party, sent beside its seat's leave; the receiver takes the sender out while its seat shows
 * that join, and reads the call now (`MeshCalls.onPartyLeaving`). `group.changed {}`: the call's
 * state changed (the host removed someone) — to each joined party, a wake to read the call now,
 * never a change on its own word (`MeshCalls.onCallChanged`). `group.joined {call_id}`: on the 1:1
 * call a group call grows from, the origin peer joined its seat in `call_id` — a wake for the adder
 * to read the call now, never a join on its own word (`MeshCalls.onPeerJoinedHint`).
 *
 * Parsing is strict: an unknown type, a missing or extra body key, a key of the wrong type is refused
 * by name (`CallEventError`), never read as an empty frame.
 */

import { isP2pCallId } from "./ringSeal";

export const CALL_EVENT_MAX_N = 0xffffffff;

export type CallEventType =
  | "call.ring"
  | "call.answer"
  | "call.reject"
  | "call.cancel"
  | "call.taken"
  | "call.end"
  | "call.ice"
  | "call.renegotiate"
  | "call.media"
  | "call.reaction"
  | "call.offer-request"
  | "group.veto-ask"
  | "group.veto-answer"
  | "group.roster"
  | "group.seat"
  | "group.offer"
  | "group.answer"
  | "group.ice"
  | "group.renegotiate"
  | "group.media"
  | "group.leave"
  | "group.changed"
  | "group.joined";

/** One seat of a group call as its parties know it: whose it is, and the device that joined it. */
export interface GroupRosterSeat {
  seat_id: string;
  user_id: string;
  /** Null while the seat rings (no device of its holder joined it yet). */
  device_id: string | null;
}

export interface CallRingBody {
  media: "AUDIO" | "VIDEO";
  started_at_ms: number;
  sdp_offer: string;
  r_hash: string;
}
export interface CallIceCandidate {
  candidate: string;
  sdpMid: string | null;
  sdpMLineIndex: number | null;
}

export interface CallEventBodies {
  "call.ring": CallRingBody;
  "call.answer": { sdp: string };
  "call.reject": { reason: "declined" | "busy" };
  "call.cancel": Record<string, never>;
  "call.taken": { by_device: string };
  "call.end": Record<string, never>;
  "call.ice": { candidates: CallIceCandidate[] };
  "call.renegotiate": { sdp: string };
  "call.media": { audio: boolean; video: boolean };
  "call.reaction": { emoji: string };
  /**
   * The callee asks the caller for an offer (a 1:1 renegotiation: it now sends `kinds`). Once a
   * 1:1 call is set up only the caller offers, so nothing collides and nothing is rolled back
   * (`P2PCallHandler.requestOffer`). The relay's `call.renegotiate` frame of
   * the old path carried the same request.
   */
  "call.offer-request": { kinds: ("audio" | "video")[] };
  "group.veto-ask": {
    ask_id: string;
    origin_call_id: string;
    invitees: string[];
    adder_tier_cert: string;
  };
  "group.veto-answer": { ask_id: string; ok: boolean };
  "group.roster": { version: number; seats: GroupRosterSeat[] };
  "group.seat": {
    call_id: string;
    seat_id: string;
    seat_secret: string;
    media: "AUDIO" | "VIDEO";
    started_at_ms: number;
    origin_call_id: string | null;
    r_hash: string | null;
    roster: GroupRosterSeat[];
    adder_tier_cert: string;
  };
  "group.offer": { join_seq: number; offer_seq: number; sdp: string };
  "group.answer": { join_seq: number; answers_offer: number; sdp: string };
  "group.ice": { join_seq: number; candidates: CallIceCandidate[] };
  "group.renegotiate": { join_seq: number; kinds: ("audio" | "video")[]; recover: boolean };
  "group.media": { audio: boolean; video: boolean };
  "group.leave": { join_seq: number };
  "group.changed": Record<string, never>;
  "group.joined": { call_id: string };
}

export type CallEvent = {
  [T in CallEventType]: { call_id: string; n: number; type: T; body: CallEventBodies[T] };
}[CallEventType];

export type CallEventFailure =
  | "call-event-not-json"
  | "call-event-malformed"
  | "call-event-unknown-type"
  | "call-event-body-malformed"
  | "call-event-call-id-not-uuid";

export class CallEventError extends Error {
  constructor(
    public readonly reason: CallEventFailure,
    detail: string,
  ) {
    super(`${reason}: ${detail}`);
    this.name = "CallEventError";
  }
}

const isStr = (v: unknown): v is string => typeof v === "string";
const isNonEmpty = (v: unknown): v is string => typeof v === "string" && v !== "";
const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function isCandidate(v: unknown): v is CallIceCandidate {
  if (!isObj(v) || !exactKeys(v, ["candidate", "sdpMid", "sdpMLineIndex"])) return false;
  return (
    isStr(v.candidate) &&
    (v.sdpMid === null || isStr(v.sdpMid)) &&
    (v.sdpMLineIndex === null ||
      (Number.isInteger(v.sdpMLineIndex) && (v.sdpMLineIndex as number) >= 0))
  );
}

const isHex = (v: unknown, n: number): v is string =>
  typeof v === "string" && v.length === n && /^[0-9a-f]+$/.test(v);
const isCount = (v: unknown, min: number): v is number =>
  Number.isSafeInteger(v) && (v as number) >= min;

/** A group call holds four seats at most (`GroupCallMaxSeats`). */
const MAX_ROSTER_SEATS = 4;

function isRosterSeat(v: unknown): v is GroupRosterSeat {
  return (
    isObj(v) &&
    exactKeys(v, ["seat_id", "user_id", "device_id"]) &&
    isHex(v.seat_id, 32) &&
    isNonEmpty(v.user_id) &&
    (v.device_id === null || isNonEmpty(v.device_id))
  );
}

function isRoster(v: unknown): v is GroupRosterSeat[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > MAX_ROSTER_SEATS) return false;
  if (!v.every(isRosterSeat)) return false;
  const seats = new Set(v.map(s => s.seat_id));
  const users = new Set(v.map(s => s.user_id));
  return seats.size === v.length && users.size === v.length;
}

function isKinds(v: unknown): boolean {
  return (
    Array.isArray(v) &&
    v.length <= 2 &&
    v.every(k => k === "audio" || k === "video") &&
    new Set(v).size === v.length
  );
}

function exactKeys(o: Record<string, unknown>, keys: readonly string[]): boolean {
  const have = Object.keys(o).sort();
  const want = [...keys].sort();
  return have.length === want.length && have.every((k, i) => k === want[i]);
}

/** Each type's body: its exact keys, and a check of their values. */
const BODIES: {
  [T in CallEventType]: { keys: readonly string[]; ok: (b: Record<string, unknown>) => boolean };
} = {
  "call.ring": {
    keys: ["media", "started_at_ms", "sdp_offer", "r_hash"],
    ok: b =>
      (b.media === "AUDIO" || b.media === "VIDEO") &&
      Number.isSafeInteger(b.started_at_ms) &&
      (b.started_at_ms as number) >= 0 &&
      isNonEmpty(b.sdp_offer) &&
      isStr(b.r_hash) &&
      /^[0-9a-f]{64}$/.test(b.r_hash),
  },
  "call.answer": { keys: ["sdp"], ok: b => isNonEmpty(b.sdp) },
  "call.reject": { keys: ["reason"], ok: b => b.reason === "declined" || b.reason === "busy" },
  "call.cancel": { keys: [], ok: () => true },
  "call.taken": { keys: ["by_device"], ok: b => isNonEmpty(b.by_device) },
  "call.end": { keys: [], ok: () => true },
  "call.ice": {
    keys: ["candidates"],
    ok: b =>
      Array.isArray(b.candidates) && b.candidates.length > 0 && b.candidates.every(isCandidate),
  },
  "call.renegotiate": { keys: ["sdp"], ok: b => isNonEmpty(b.sdp) },
  "call.media": { keys: ["audio", "video"], ok: b => isBool(b.audio) && isBool(b.video) },
  "call.reaction": { keys: ["emoji"], ok: b => isNonEmpty(b.emoji) },
  "call.offer-request": { keys: ["kinds"], ok: b => isKinds(b.kinds) },
  "group.veto-ask": {
    keys: ["ask_id", "origin_call_id", "invitees", "adder_tier_cert"],
    ok: b =>
      isHex(b.ask_id, 32) &&
      isNonEmpty(b.origin_call_id) &&
      Array.isArray(b.invitees) &&
      b.invitees.length >= 1 &&
      b.invitees.length <= MAX_ROSTER_SEATS - 1 &&
      b.invitees.every(isNonEmpty) &&
      new Set(b.invitees).size === b.invitees.length &&
      isNonEmpty(b.adder_tier_cert),
  },
  "group.veto-answer": { keys: ["ask_id", "ok"], ok: b => isHex(b.ask_id, 32) && isBool(b.ok) },
  "group.roster": {
    keys: ["version", "seats"],
    ok: b => isCount(b.version, 1) && isRoster(b.seats),
  },
  "group.seat": {
    keys: [
      "call_id",
      "seat_id",
      "seat_secret",
      "media",
      "started_at_ms",
      "origin_call_id",
      "r_hash",
      "roster",
      "adder_tier_cert",
    ],
    ok: b =>
      isHex(b.call_id, 32) &&
      isHex(b.seat_id, 32) &&
      isHex(b.seat_secret, 64) &&
      (b.media === "AUDIO" || b.media === "VIDEO") &&
      isCount(b.started_at_ms, 0) &&
      (b.origin_call_id === null || isNonEmpty(b.origin_call_id)) &&
      (b.r_hash === null || isHex(b.r_hash, 64)) &&
      // A seat is handed either as a ring (its seal's hash) or to the origin peer (its 1:1 call).
      (b.r_hash === null) !== (b.origin_call_id === null) &&
      isRoster(b.roster) &&
      (b.roster as GroupRosterSeat[]).some(s => s.seat_id === b.seat_id) &&
      isNonEmpty(b.adder_tier_cert),
  },
  "group.offer": {
    keys: ["join_seq", "offer_seq", "sdp"],
    ok: b => isCount(b.join_seq, 1) && isCount(b.offer_seq, 1) && isNonEmpty(b.sdp),
  },
  "group.answer": {
    keys: ["join_seq", "answers_offer", "sdp"],
    ok: b => isCount(b.join_seq, 1) && isCount(b.answers_offer, 1) && isNonEmpty(b.sdp),
  },
  "group.ice": {
    keys: ["join_seq", "candidates"],
    ok: b =>
      isCount(b.join_seq, 1) &&
      Array.isArray(b.candidates) &&
      b.candidates.length > 0 &&
      b.candidates.every(isCandidate),
  },
  "group.renegotiate": {
    keys: ["join_seq", "kinds", "recover"],
    ok: b => isCount(b.join_seq, 1) && isKinds(b.kinds) && isBool(b.recover),
  },
  "group.media": { keys: ["audio", "video"], ok: b => isBool(b.audio) && isBool(b.video) },
  "group.leave": { keys: ["join_seq"], ok: b => isCount(b.join_seq, 1) },
  "group.changed": { keys: [], ok: () => true },
  "group.joined": { keys: ["call_id"], ok: b => isHex(b.call_id, 32) },
};

export const CALL_EVENT_TYPES = Object.keys(BODIES) as CallEventType[];

function checkEnvelope(v: unknown): asserts v is CallEvent {
  if (!isObj(v) || !exactKeys(v, ["call_id", "n", "type", "body"])) {
    throw new CallEventError("call-event-malformed", "not {call_id, n, type, body}");
  }
  if (!isNonEmpty(v.call_id)) throw new CallEventError("call-event-malformed", "call_id");
  if (!Number.isInteger(v.n) || (v.n as number) < 0 || (v.n as number) > CALL_EVENT_MAX_N) {
    throw new CallEventError("call-event-malformed", "n is not a u32");
  }
  if (!isStr(v.type) || !(v.type in BODIES)) {
    throw new CallEventError("call-event-unknown-type", String(v.type));
  }
  const spec = BODIES[v.type as CallEventType];
  if (!isObj(v.body) || !exactKeys(v.body, spec.keys) || !spec.ok(v.body)) {
    throw new CallEventError("call-event-body-malformed", v.type);
  }
  // A 1:1 ring's call id becomes the CallKit call's UUID (`callKitUuidOf`), the same as the
  // ring seal's: a canonical lower-case UUID, never the nil UUID.
  // MUTATION: drop this — a stored ring with any id reaches CallKit.
  if (v.type === "call.ring" && !isP2pCallId(v.call_id)) {
    throw new CallEventError("call-event-call-id-not-uuid", v.type);
  }
}

/** The bytes a call event is sealed as (UTF-8 JSON, keys in the documented order). */
export function encodeCallEvent(event: CallEvent): Uint8Array {
  checkEnvelope(event);
  return new TextEncoder().encode(
    JSON.stringify({ call_id: event.call_id, n: event.n, type: event.type, body: event.body }),
  );
}

/** Reads an opened call payload; anything else is refused by name. */
export function decodeCallEvent(bytes: Uint8Array): CallEvent {
  let v: unknown;
  try {
    v = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new CallEventError("call-event-not-json", "the payload is not UTF-8 JSON");
  }
  checkEnvelope(v);
  return v;
}

/** What the replay guard says of a frame. */
export type CallFrameVerdict = "fresh" | "CALL_FRAME_REPLAYED";

/** How many frames below the highest taken are still judged one by one. */
export const CALL_FRAME_WINDOW = 64;

/** One (call, sending device): the highest `n` taken and which of the 64 below it were. */
interface ReplayWindow {
  highest: number;
  /** Bit `i` set: frame `highest - i` was taken (bit 0 is `highest` itself). */
  seen: bigint;
}

const WINDOW_MASK = (1n << BigInt(CALL_FRAME_WINDOW)) - 1n;

/**
 * The receiver's guard per (call, sending device), a 64-wide anti-replay window (RFC 4303 §3.4.3): a frame is taken once, whatever the order it comes in. The ring,
 * its end and the answer are stored AND relayed, so the same frame can come twice on two roads and a later
 * frame can overtake an earlier one; "highest n" would drop the earlier one as a replay. A frame more than
 * 63 below the highest taken is too old to judge and is dropped as replayed. In memory: a call lives
 * minutes, and `forget` drops a call that ended.
 */
export class CallFrameCounter {
  private readonly windows = new Map<string, ReplayWindow>();

  /** Takes `n` from `deviceId` in `callId`, or names it replayed (seen, or below the window). */
  take(callId: string, deviceId: string, n: number): CallFrameVerdict {
    const k = `${callId}\u0000${deviceId}`;
    const w = this.windows.get(k);
    if (w === undefined) {
      this.windows.set(k, { highest: n, seen: 1n });
      return "fresh";
    }
    if (n > w.highest) {
      const shift = n - w.highest;
      w.seen = shift >= CALL_FRAME_WINDOW ? 1n : ((w.seen << BigInt(shift)) | 1n) & WINDOW_MASK;
      w.highest = n;
      return "fresh";
    }
    const back = w.highest - n;
    if (back >= CALL_FRAME_WINDOW) return "CALL_FRAME_REPLAYED";
    const bit = 1n << BigInt(back);
    if ((w.seen & bit) !== 0n) return "CALL_FRAME_REPLAYED";
    w.seen |= bit;
    return "fresh";
  }

  /**
   * Drops the window of `deviceId` in `callId`: the session its frames were judged on
   * is gone, so is the sender whose counter it followed. A sender that comes back
   * counts from 0 again, on a new session; nothing of the old one opens any more.
   */
  forgetDevice(callId: string, deviceId: string): void {
    this.windows.delete(`${callId}\u0000${deviceId}`);
  }

  /** Drops every window of `callId` (the call ended). */
  forget(callId: string): void {
    const prefix = `${callId}\u0000`;
    for (const k of [...this.windows.keys()]) if (k.startsWith(prefix)) this.windows.delete(k);
  }
}

/** The sender's counter for one call: 0 for the first frame, one more for each after. */
export class CallFrameSequence {
  private next = 0;
  take(): number {
    if (this.next > CALL_EVENT_MAX_N)
      throw new CallEventError("call-event-malformed", "n overflow");
    return this.next++;
  }
}
