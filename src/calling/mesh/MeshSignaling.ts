/**
 * The signaling of one group call (on doors): who this phone holds a pair with, on which device, under which join, and
 * the sealing of a frame for ONE party.
 *
 * A group call's frames are per pair: an offer, an answer, a candidate is for one
 * party. Each is a call event (`callEvent.ts`, `group.*`, with its counter `n`)
 * sealed to that party's JOINED device alone (one device per person per call)
 * on the call's own sessions, and carried by the transport (`deliver`: through that
 * party's door, `mailbox.relay`) to that device only. The server's call names
 * nobody, so it never routes a frame.
 *
 * WHICH DEVICE. The server says which SEATS joined and under which join; the sealed
 * roster says whose each seat is; the device is the one the party's own frames come
 * from. So:
 *   - a party joined on a known device: frames are sealed to it, and opened only
 *     from it;
 *   - a party joined (its join epoch known) on a device not known yet: the first
 *     frame it sends under that join, or a later one, names the device — and a
 *     frame this phone must send first (it is the later joiner) is sealed to every
 *     device of the party's verified roster: only the joined one is in the call;
 *   - a party this phone holds as RINGING sends a handshake: its join has not
 *     reached this phone. The frame is held (bounded) and the host is asked to
 *     confirm the join with the server (`onUnannounced`); confirmed, the frame is
 *     released on that device. A new join from ANOTHER device of a joined party is
 *     held and confirmed the same way.
 *
 * Every frame is judged by its counter (`CallFrameCounter`): a frame taken already
 * is `CALL_FRAME_REPLAYED`, dropped by name.
 *
 * A COUNTER'S WINDOW LIVES AS LONG AS THE SESSION IT JUDGED. A party that leaves and
 * is added again to the same call comes back with new signaling: its counter starts
 * at 0 again, on new sessions. Its device's window goes with its sessions (`partyLeft`,
 * a ring that replaces the session, another device joining): kept, it judged every
 * frame of the new stay a replay of the first. What the window refused across stays is
 * refused without it: a frame on a session this call forgot does not open, and a
 * handshake this call answered before — a frame of the first stay that opens a
 * session — is refused as replayed (`CallSessionStore.answeredBefore`). A frame is
 * judged only once it is admitted under a join held here, so one that is not taken
 * never spends a number of the sender's window.
 *
 * THE 1:1 SESSIONS ARE KEPT. The call-frame label does not bind the call id, so the
 * session store of the 1:1 call a group call grew from is adopted as it is: the pair
 * of the two original parties needs no new handshake and spends no prekey. An
 * invitee keeps the session its ring opened with the adder's device the same way.
 */

import { CallSessionStore, type CallCrypto } from "@/infrastructure/crypto/CallCrypto";
import type { RatchetTarget } from "@/core/use-cases/messages/encryptDirectMessage";
import { logger } from "@/infrastructure/logger";
import {
  CallEventError,
  CallFrameCounter,
  CallFrameSequence,
  decodeCallEvent,
  encodeCallEvent,
  type CallEvent,
} from "@/data/crypto/v2/callEvent";
import { judgeJoinEpoch } from "./meshTopology";
import { answeredMarksOf, depositAnsweredMarks } from "./answeredMarks";

/** A party this phone may hold a pair with: the device that joined and its join. */
export interface MeshParty {
  userId: string;
  /** Null while the party rings, or while its joined device is not known yet. */
  deviceId: string | null;
  /** Null while the party rings: no join of theirs reached this phone. */
  joinSeq: number | null;
}

/** An opened frame of this call, as the handler reads it. */
export interface MeshInbound {
  from: string;
  data: Record<string, unknown>;
}

/** The transport: a sealed frame (a call frame with one envelope per device) for one party. */
export type MeshDeliver = (
  to: string,
  type: string,
  data: Record<string, unknown>,
  frame: Record<string, unknown>,
) => Promise<void>;

/** A frame as the transport hands it over: its sender's account, and the call frame to open. */
export interface MeshEnvelope {
  userId: string;
  data: unknown;
}

/** A handshake from a party whose join this phone has not seen: the host confirms it. */
export type MeshUnannounced = (userId: string, joinSeq: number) => void;

/** How long an opened handshake waits for its sender's join to be confirmed. */
export const MESH_UNANNOUNCED_HOLD_MS = 20_000;
/** At most this many frames wait per party for the handshake that opens them. */
const MAX_HELD_PER_PARTY = 50;

const removedKey = (userId: string, deviceId: string) => `${userId}\u0000${deviceId}`;

interface Unannounced {
  deviceId: string;
  joinSeq: number;
  store: CallSessionStore;
  events: CallEvent[];
  at: number;
}

/** A frame that is not one of this call's: said with what was wrong. */
export class MeshFrameError extends Error {
  constructor(problem: string) {
    super(`[MeshSignaling] ${problem}`);
    this.name = "MeshFrameError";
  }
}

/**
 * An event of a ring (its end) with no session of that ring held for the device:
 * the call's sessions are gone, and a fresh handshake would be no ring's.
 */
export class MeshNoRingSessionError extends Error {
  constructor(type: string) {
    super(`[MeshSignaling] ${type} has no ring's session to ride`);
    this.name = "MeshNoRingSessionError";
  }
}

/**
 * A handler frame as the call event it travels as. The handler's fields are its
 * own words (`joinSeq`, `offerSeq`, `answersOffer`, a candidate as JSON); the
 * event's are the wire's; a control frame (the veto round, the roster) carries the
 * wire body as it is (`body`). A frame the event cannot carry is refused here,
 * never sent half.
 */
export function toMeshEvent(callId: string, n: number, data: Record<string, unknown>): CallEvent {
  const type = String(data.type);
  const joinSeq = data.joinSeq as number;
  const event = (t: CallEvent["type"], body: unknown): CallEvent =>
    ({ call_id: callId, n, type: t, body }) as CallEvent;
  switch (type) {
    case "call.mesh.offer":
      return event("group.offer", {
        join_seq: joinSeq,
        offer_seq: data.offerSeq,
        sdp: String(data.sdp),
      });
    case "call.mesh.answer":
      return event("group.answer", {
        join_seq: joinSeq,
        answers_offer: data.answersOffer,
        sdp: String(data.sdp),
      });
    case "call.mesh.ice": {
      const c = JSON.parse(String(data.candidate)) as Record<string, unknown>;
      return event("group.ice", {
        join_seq: joinSeq,
        candidates: [
          {
            candidate: typeof c.candidate === "string" ? c.candidate : "",
            sdpMid: typeof c.sdpMid === "string" ? c.sdpMid : null,
            sdpMLineIndex: typeof c.sdpMLineIndex === "number" ? c.sdpMLineIndex : null,
          },
        ],
      });
    }
    case "call.mesh.renegotiate":
      return event("group.renegotiate", {
        join_seq: joinSeq,
        kinds: Array.isArray(data.kinds) ? data.kinds : [],
        recover: data.recover === true,
      });
    case "group.media":
      return event("group.media", { audio: data.audio, video: data.video });
    case "group.leave":
      // The sender's own join: a leave of an earlier join closes nothing of a later one.
      return event("group.leave", { join_seq: joinSeq });
    case "group.changed":
      // A wake: the call's state changed, read it now. It says nothing else.
      return event("group.changed", {});
    case "group.veto-ask":
    case "group.veto-answer":
    case "group.roster":
      // A control frame carries its wire body as it is (`body`).
      return event(type, data.body);
    default:
      throw new MeshFrameError(`${type} is no group call frame`);
  }
}

/** The handler frames an event of `from` is: one per candidate of a `group.ice`, else one. */
export function fromMeshEvent(event: CallEvent, from: string): Record<string, unknown>[] {
  const base = { callId: event.call_id, senderId: from };
  switch (event.type) {
    case "group.offer":
      return [
        {
          ...base,
          type: "call.mesh.offer",
          joinSeq: event.body.join_seq,
          offerSeq: event.body.offer_seq,
          sdp: event.body.sdp,
        },
      ];
    case "group.answer":
      return [
        {
          ...base,
          type: "call.mesh.answer",
          joinSeq: event.body.join_seq,
          answersOffer: event.body.answers_offer,
          sdp: event.body.sdp,
        },
      ];
    case "group.ice":
      return event.body.candidates.map(c => ({
        ...base,
        type: "call.mesh.ice",
        joinSeq: event.body.join_seq,
        candidate: JSON.stringify(c),
      }));
    case "group.renegotiate":
      return [
        {
          ...base,
          type: "call.mesh.renegotiate",
          joinSeq: event.body.join_seq,
          kinds: event.body.kinds,
          recover: event.body.recover,
        },
      ];
    case "group.media":
      return [{ ...base, type: "group.media", audio: event.body.audio, video: event.body.video }];
    case "group.leave":
      return [{ ...base, type: "group.leave", joinSeq: event.body.join_seq }];
    case "group.changed":
      return [{ ...base, type: "group.changed" }];
    case "group.veto-ask":
    case "group.veto-answer":
    case "group.roster":
      return [{ ...base, type: event.type, body: event.body }];
    default:
      throw new MeshFrameError(`${event.type} is no frame of a group call in progress`);
  }
}

/** The join epoch a frame of `event` was sent under, or null (a control frame names none). */
function joinSeqOf(event: CallEvent): number | null {
  const body = event.body as { join_seq?: unknown };
  return typeof body.join_seq === "number" ? body.join_seq : null;
}

export class MeshSignaling {
  private readonly parties = new Map<string, MeshParty>();
  /** Handshakes opened from a party whose join this phone has not seen yet. */
  private readonly unannounced = new Map<string, Unannounced>();
  /** Session frames that arrived before the handshake that opens them. */
  private readonly held = new Map<string, MeshEnvelope[]>();
  /** Devices removed from their roster during this call (`deviceRemoved`): never opened again. */
  private readonly removed = new Set<string>();
  /** The counter of the frames this device sends in this call. */
  private readonly seq = new CallFrameSequence();
  /** The frames taken per sending device: a replay is dropped by name. */
  private readonly counter = new CallFrameCounter();
  /**
   * The frame being opened now: the next one waits for it. Opened side by side, a
   * session frame (the offer) read "no session yet" while the handshake ahead of it
   * was still opening, and waited for good.
   */
  private opening: Promise<unknown> = Promise.resolve();

  constructor(
    readonly callId: string,
    private readonly store: CallSessionStore,
    private readonly crypto: () => CallCrypto,
    private readonly deliver: MeshDeliver,
    private readonly onUnannounced: MeshUnannounced = () => undefined,
  ) {
    // What an earlier stay of this phone in the same call answered stays answered.
    // MUTATION: not seeded — a first-stay handshake delivered again opens as new.
    const earlier = answeredMarksOf(callId, Date.now());
    if (earlier) store.rememberAnswered(earlier);
  }

  /**
   * The party as this phone now holds it (the roster and the server's seats): rung
   * (no join), joined under `joinSeq` on a device known or not. Returns the frames
   * that waited for it.
   */
  async partyJoined(party: MeshParty): Promise<MeshInbound[]> {
    const known = this.parties.get(party.userId);
    // The same join, its device not named by the caller: the device this phone
    // learned from the party's own frames stays.
    const sameJoin = known !== undefined && known.joinSeq === party.joinSeq;
    const deviceId = party.deviceId ?? (sameJoin ? (known?.deviceId ?? null) : null);
    if (known?.deviceId && deviceId !== null && known.deviceId !== deviceId) {
      // Another device joined: the old one's sessions are that join's and go with it.
      // A new join on a device not named yet keeps them: it may be the same device
      // again (a re-bind), and its first frame of the new join names it.
      this.forgetDevice(party.userId, known.deviceId);
    }
    this.parties.set(party.userId, { ...party, deviceId });
    return this.inTurn(() => this.releaseUnannounced(party.userId));
  }

  /**
   * `deviceId` of `userId` is no longer on their verified roster: nothing
   * of that device is opened in this call again — not under the join it held, not under a new one
   * it may take with its seat's secret, not as a stranger's handshake — and nothing is sealed to
   * it. Its sessions go now. The caller drops the party's pair (`MeshCalls.partyDeviceRemoved`).
   * MUTATION: the set left out of `admit` — the removed phone re-binds its seat and its offer is
   * answered.
   */
  deviceRemoved(userId: string, deviceId: string): void {
    this.removed.add(removedKey(userId, deviceId));
    this.forgetDevice(userId, deviceId);
    const waiting = this.unannounced.get(userId);
    if (waiting?.deviceId === deviceId) {
      waiting.store.clear();
      this.unannounced.delete(userId);
    }
    logger.warn("call.mesh.device_removed", {});
  }

  /** Whether `deviceId` of `userId` was removed from their roster during this call. */
  isRemoved(userId: string, deviceId: string): boolean {
    return this.removed.has(removedKey(userId, deviceId));
  }

  /**
   * The party left (or was never in): nothing of theirs is kept or opened. Its
   * devices' sessions go, and their counters' windows with them: added again, the
   * party counts from 0 on new sessions. MUTATION: the windows kept — "a member who
   * left and is added again connects" fails.
   *
   * In the opening turn: a frame of theirs being opened finishes first, and one opened
   * after finds no party (`admit` drops it by name). MUTATION: outside the turn — an open
   * that awaited the crypto reads a party that left meanwhile and throws.
   */
  partyLeft(userId: string): Promise<void> {
    return this.inTurn(async () => {
      const known = this.parties.get(userId);
      const devices = new Set(this.store.devicesOf(userId));
      if (known?.deviceId) devices.add(known.deviceId);
      for (const deviceId of devices) this.forgetDevice(userId, deviceId);
      this.parties.delete(userId);
      this.unannounced.delete(userId);
      this.held.delete(userId);
    });
  }

  party(userId: string): MeshParty | undefined {
    return this.parties.get(userId);
  }

  partyIds(): string[] {
    return [...this.parties.keys()];
  }

  /**
   * Seal `data` (a handler frame) for `to`'s joined device and send it. A party
   * joined on a device not named yet is sealed to every device of its verified
   * roster: only the one in the call acts on it, and its answer names it.
   */
  async send(to: string, data: Record<string, unknown>): Promise<void> {
    await (
      await this.seal(to, data)
    )();
  }

  /**
   * `send`'s first half: `data` sealed for `to` now, on the sessions held now; the delivery is
   * handed back to run when the caller chooses (a frame sealed before this phone lets go of
   * the party, delivered after). A party that left meanwhile is sealed nothing: the delivery
   * then does nothing.
   */
  async seal(to: string, data: Record<string, unknown>): Promise<() => Promise<void>> {
    const party = this.parties.get(to);
    if (!party || party.joinSeq === null) {
      throw new Error(`[MeshSignaling] ${to} has not joined this call (type=${String(data.type)})`);
    }
    const crypto = this.crypto();
    const roster = await crypto.targetsFor(to);
    // Read again after the wait: a party that left meanwhile is sealed nothing (a fresh
    // handshake would spend one of its prekeys for a call it is out of).
    if (this.parties.get(to) !== party) {
      logger.info("call.mesh.send_dropped", { why: "party not held", type: String(data.type) });
      return async () => undefined;
    }
    const all = roster.filter(t => !this.isRemoved(to, t.deviceId));
    const targets = party.deviceId ? all.filter(t => t.deviceId === party.deviceId) : all;
    if (targets.length === 0) {
      throw new Error(`[MeshSignaling] ${to}'s joined device is not on their roster any more`);
    }
    const event = toMeshEvent(this.callId, this.seq.take(), data);
    // Checked as the receiver will read it: a frame the receiver refuses is never sent.
    encodeCallEvent(event);
    const { frame } = await crypto.seal(
      this.store,
      event as unknown as Record<string, unknown>,
      targets,
    );
    return () => this.deliver(to, String(data.type), data, frame);
  }

  /**
   * One event of this call sealed for `targets`, with this device's next counter:
   * an invitee's ring (`group.seat`), its end (`call.cancel`). The transport is the
   * caller's: what it carries is a ring, not a frame to a party in the call.
   *
   * A RING IS ALWAYS A HANDSHAKE (`CALL_HANDSHAKE` carries the ring).
   * A group call keeps its id across re-invitations, and a person
   * declined or missed and added again is rung onto a new seat: the session the
   * earlier ring opened with that device is the earlier ring's, so it goes and the
   * new ring opens its own. Sealed on the old one, the ring went as a ratchet
   * frame, which the invitee never reads as a ring (the answer
   * waited for a seat that never opened, twice). MUTATION: the held session kept —
   * "a person added again is rung with a handshake of its own" fails.
   *
   * ANY OTHER EVENT RIDES THE RING'S SESSION. With none held for a device (its
   * sessions went with the call), it would open a fresh handshake that is no ring,
   * which the invitee drops ("a handshake that is no ring") and pays a prekey for:
   * refused here by name instead. MUTATION: sealed anyway — "a ring's end with no
   * ring's session is refused, never sent as a handshake" fails.
   */
  /** The next frame counter value of this call, taken now (`sealEvent` under it later). */
  takeFrameNumber(): number {
    return this.seq.take();
  }

  async sealEvent<T extends CallEvent["type"]>(
    targets: readonly RatchetTarget[],
    type: T,
    body: Extract<CallEvent, { type: T }>["body"],
    taken?: number,
  ): Promise<Record<string, unknown>> {
    for (const target of targets) {
      const held = this.store.devicesOf(target.userId).includes(target.deviceId);
      if (type === "group.seat") {
        if (held) this.forgetDevice(target.userId, target.deviceId);
      } else if (!held) {
        throw new MeshNoRingSessionError(type);
      }
    }
    const event = { call_id: this.callId, n: taken ?? this.seq.take(), type, body } as CallEvent;
    encodeCallEvent(event);
    const { frame } = await this.crypto().seal(
      this.store,
      event as unknown as Record<string, unknown>,
      targets,
    );
    return frame;
  }

  /**
   * An event of `sender`'s already opened on the 1:1 call this group call grew
   * from (it came before the hand-over, `CallSignaling.handOverToMesh`): judged
   * and handed on as if it had come now.
   */
  receiveOpened(
    sender: string,
    deviceId: string,
    data: Record<string, unknown>,
  ): Promise<MeshInbound[]> {
    return this.inTurn(async () => {
      if (!this.parties.has(sender)) return [];
      const event = this.readEvent(data);
      return event ? this.admit(sender, deviceId, event, null) : [];
    });
  }

  /**
   * A handshake of this call from someone this phone does not hold as a party yet
   * (`sender`, opened by the caller into `fresh`): a person added by another party,
   * whose seat this phone's roster does not name yet. Held as a party rung, and its
   * join confirmed with the server (`onUnannounced`) before anything of it is taken.
   */
  receiveStranger(
    sender: string,
    deviceId: string,
    data: Record<string, unknown>,
    fresh: CallSessionStore,
  ): Promise<MeshInbound[]> {
    return this.inTurn(async () => {
      if (!this.parties.has(sender)) {
        this.parties.set(sender, { userId: sender, deviceId: null, joinSeq: null });
      }
      const event = this.readEvent(data);
      if (!event) {
        fresh.clear();
        return [];
      }
      return this.admit(sender, deviceId, event, fresh);
    });
  }

  /** `data` to every joined party, sealed for each: a media state, a roster. */
  async broadcast(data: Record<string, unknown>): Promise<void> {
    const joined = [...this.parties.values()].filter(p => p.joinSeq !== null);
    await Promise.all(joined.map(p => this.send(p.userId, data)));
  }

  /**
   * Open a frame of this call. More than one frame can come out: a handshake
   * releases the frames that waited for it, and one `group.ice` carries several
   * candidates.
   */
  receive(env: MeshEnvelope): Promise<MeshInbound[]> {
    return this.inTurn(() => this.open(env));
  }

  /** `work` after every open (and release) started before it; a failure does not stop the chain. */
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.opening.then(work);
    this.opening = turn.then(
      () => undefined,
      () => undefined,
    );
    return turn;
  }

  private async open(env: MeshEnvelope): Promise<MeshInbound[]> {
    const sender = env.userId;
    const party = this.parties.get(sender);
    if (!party) {
      logger.warn("call.mesh.frame_dropped", { reason: "sender is not a party" });
      return [];
    }
    const sessions = this.store.devicesOf(sender);
    if (sessions.length > 0) {
      const opened = await this.crypto().open(this.store, env.data, sender, "session");
      if (opened.ok) {
        const event = this.readEvent(opened.data);
        return event ? this.admit(sender, opened.senderDeviceId, event, null) : [];
      }
      if (opened.reason !== "unexpected-envelope") {
        this.logUnopened(opened.reason);
        return [];
      }
    }
    return this.receiveHandshake(env, sender);
  }

  private async receiveHandshake(env: MeshEnvelope, sender: string): Promise<MeshInbound[]> {
    const fresh = new CallSessionStore();
    const opened = await this.crypto().open(fresh, env.data, sender, "handshake");
    if (!opened.ok) {
      if (opened.reason === "unexpected-envelope") return this.hold(sender, env);
      this.logUnopened(opened.reason);
      return [];
    }
    const event = this.readEvent(opened.data);
    if (!event) {
      fresh.clear();
      return [];
    }
    return this.admit(sender, opened.senderDeviceId, event, fresh);
  }

  /**
   * An opened event of `sender`'s from `device` (with the session store its
   * handshake made, `fresh`, or null when it came on a session held already),
   * judged against the party this phone holds:
   *   - from the device the party joined on: taken;
   *   - under the party's join, its device not named yet: the device is named, taken;
   *   - under a join this phone has not seen (the party rings here, or a newer
   *     join from another device): held, and the host asks the server to confirm;
   *   - anything else: dropped by name.
   * A handshake this call answered before is a replay, whoever holds the party now:
   * refused first. A frame taken is judged by its counter there and then; a frame
   * held is judged when it is released.
   */
  private async admit(
    sender: string,
    device: string,
    event: CallEvent,
    fresh: CallSessionStore | null,
  ): Promise<MeshInbound[]> {
    if (this.isRemoved(sender, device)) {
      logger.warn("call.mesh.frame_dropped", { reason: "a device removed from its roster" });
      fresh?.clear();
      return [];
    }
    if (fresh && this.store.answeredBefore(fresh)) {
      // A handshake of a stay this call already had (the party's first, before it
      // left), delivered again. Its session was forgotten with the party, and so was
      // the window that judged its counter: this is what refuses it.
      // MUTATION: not refused — "a frame of the first stay is still refused" fails.
      logger.info("call.frame_replayed", {
        type: event.type,
        code: "CALL_FRAME_REPLAYED",
        reason: "a handshake this call answered before",
      });
      fresh.clear();
      return [];
    }
    const party = this.parties.get(sender);
    if (!party) {
      // The party left while this frame was being opened.
      logger.info("call.mesh.frame_dropped", { reason: "sender left" });
      fresh?.clear();
      return [];
    }
    const seq = joinSeqOf(event);
    const named = party.deviceId === device;
    const naming =
      party.deviceId === null && party.joinSeq !== null && (seq === null || seq === party.joinSeq);
    if (named || naming) {
      if (!this.taken(device, event)) {
        fresh?.clear();
        return [];
      }
      if (fresh) this.store.adopt(fresh);
      if (naming) {
        this.parties.set(sender, { ...party, deviceId: device });
        this.forgetOtherDevices(sender, device);
      }
      const out = this.accept(sender, device, event);
      return fresh ? [...out, ...(await this.replayHeld(sender))] : out;
    }
    if (seq === null || judgeJoinEpoch(party.joinSeq, seq) !== "newer") {
      logger.info("call.mesh.frame_dropped", { reason: "a frame of no join held here" });
      fresh?.clear();
      return [];
    }
    // A join this phone has not seen: held, and the host asks the server.
    const waiting = this.unannounced.get(sender);
    if (waiting && waiting.deviceId === device && waiting.joinSeq === seq) {
      if (waiting.events.length >= MAX_HELD_PER_PARTY) {
        logger.warn("call.mesh.frame_dropped", { reason: "too many held" });
        return [];
      }
      waiting.events.push(event);
      if (fresh) waiting.store.adopt(fresh);
      return [];
    }
    this.unannounced.set(sender, {
      deviceId: device,
      joinSeq: seq,
      store: fresh ?? new CallSessionStore(),
      events: [event],
      at: Date.now(),
    });
    this.onUnannounced(sender, seq);
    return [];
  }

  /** The waiting frames of a party whose join is now held at their epoch. */
  private async releaseUnannounced(userId: string): Promise<MeshInbound[]> {
    const waiting = this.unannounced.get(userId);
    const party = this.parties.get(userId);
    if (!waiting || !party || party.joinSeq === null) return [];
    if (party.joinSeq !== waiting.joinSeq) {
      if (party.joinSeq > waiting.joinSeq) this.unannounced.delete(userId);
      return [];
    }
    this.unannounced.delete(userId);
    if (Date.now() - waiting.at > MESH_UNANNOUNCED_HOLD_MS) {
      logger.warn("call.mesh.handshake_expired", {});
      return [];
    }
    if (party.deviceId !== null && party.deviceId !== waiting.deviceId) {
      logger.warn("call.mesh.frame_dropped", {
        reason: "a frame from another device than the one that joined",
      });
      return [];
    }
    if (this.isRemoved(userId, waiting.deviceId)) {
      logger.warn("call.mesh.frame_dropped", { reason: "a device removed from its roster" });
      return [];
    }
    this.parties.set(userId, { ...party, deviceId: waiting.deviceId });
    this.store.adopt(waiting.store);
    this.forgetOtherDevices(userId, waiting.deviceId);
    const out = waiting.events
      .filter(e => this.taken(waiting.deviceId, e))
      .flatMap(e => this.accept(userId, waiting.deviceId, e));
    return [...out, ...(await this.replayHeld(userId))];
  }

  /** Frames that waited for this party's handshake, opened now in arrival order. */
  private async replayHeld(sender: string): Promise<MeshInbound[]> {
    const frames = this.held.get(sender) ?? [];
    this.held.delete(sender);
    const out: MeshInbound[] = [];
    // Already in the opening turn of the handshake that released them.
    for (const env of frames) out.push(...(await this.open(env)));
    return out;
  }

  private hold(sender: string, env: MeshEnvelope): MeshInbound[] {
    const frames = this.held.get(sender) ?? [];
    if (frames.length >= MAX_HELD_PER_PARTY) {
      logger.warn("call.mesh.frame_dropped", { reason: "too many held" });
      return [];
    }
    frames.push(env);
    this.held.set(sender, frames);
    return [];
  }

  /** The call event an opened payload is, of this call; null (said) otherwise. */
  private readEvent(data: Record<string, unknown>): CallEvent | null {
    let event: CallEvent;
    try {
      event = decodeCallEvent(new TextEncoder().encode(JSON.stringify(data)));
    } catch (err) {
      logger.warn("call.mesh.frame_dropped", {
        reason: err instanceof CallEventError ? err.reason : "not a call event",
      });
      return null;
    }
    if (event.call_id !== this.callId) {
      logger.warn("call.mesh.frame_dropped", { reason: "another call" });
      return null;
    }
    return event;
  }

  /** Whether `event` from `deviceId` is new to its counter's window; a replay is said by name. */
  private taken(deviceId: string, event: CallEvent): boolean {
    if (this.counter.take(this.callId, deviceId, event.n) === "fresh") return true;
    logger.info("call.frame_replayed", { type: event.type, code: "CALL_FRAME_REPLAYED" });
    return false;
  }

  /** A device's session goes, and the window its frames were judged in with it. */
  private forgetDevice(userId: string, deviceId: string): void {
    this.store.forget(userId, deviceId);
    this.counter.forgetDevice(this.callId, deviceId);
  }

  /** The sessions with the party's devices that are not in the call go. */
  private forgetOtherDevices(userId: string, deviceId: string): void {
    for (const d of this.store.devicesOf(userId)) if (d !== deviceId) this.forgetDevice(userId, d);
  }

  /** The handler frames of an event from the party's joined device. */
  private accept(sender: string, deviceId: string, event: CallEvent): MeshInbound[] {
    const party = this.parties.get(sender);
    if (party?.deviceId !== deviceId) {
      logger.info("call.mesh.frame_from_unjoined_device", {});
      return [];
    }
    try {
      return fromMeshEvent(event, sender).map(data => ({ from: sender, data }));
    } catch (err) {
      logger.warn("call.mesh.frame_dropped", {
        reason: err instanceof MeshFrameError ? err.message : "unreadable",
      });
      return [];
    }
  }

  private logUnopened(reason: string): void {
    if (reason === "not-for-this-device") return;
    logger.warn("call.mesh.frame_not_opened", { reason });
  }

  /** The call is over here: its sessions go with it; what it answered is kept for a next stay. */
  clear(): void {
    depositAnsweredMarks(this.callId, this.store.answeredMarks(), Date.now());
    this.store.clear();
    this.parties.clear();
    this.unannounced.clear();
    this.held.clear();
    this.counter.forget(this.callId);
  }
}
