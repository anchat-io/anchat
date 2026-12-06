/**
 * Pairwise sessions as a BATCH of opens sees them.
 *
 * A pull opens every envelope in a mailbox and commits them together at the
 * end. Two envelopes from one device both loaded the session as it was before
 * the batch — neither saw the other's step — so the second was opened from a
 * state the first had already moved past, and the save that landed last
 * silently threw a step away. Under versioned saves (migration 0061) the same
 * batch would instead fail on every attempt.
 *
 * So the batch reads its own steps first: an envelope sees the session as the
 * earlier envelopes of the same batch left it, and the batch saves each
 * session ONCE, carrying the expectation of its FIRST load — the row as it was
 * before any of this happened. Nothing here outlives the batch.
 *
 * SESSIONS, NOT DEVICES (migration 0071). A device may hold several
 * sessions with one peer device, and one mailbox may carry envelopes under two
 * of them — the crossing that made sibling devices unreadable to each other.
 * So a step is keyed by the session it moved, and the batch decides at the end
 * which session each device wrote on LAST: that one becomes the device's
 * active session, once, after every state is saved. Activating as it went
 * would demote a session whose own save was still to come, and that save would
 * then fail on the version the demotion moved.
 */

import type { ReadVia, Tx } from "@/infrastructure/db";
import type { AnySessionState } from "./ratchetSessionWire";
import type { SuiteFloorReader } from "@/data/repositories/SuiteFloorRepository";
import {
  sessionConfirmed,
  type AnsweredHandshake,
  type AnsweredHandshakeState,
  type PendingAnchor,
  type RatchetSessionStore,
  type SessionRef,
} from "./ratchetSessionStore";

/** What opening an envelope reads. */
export type SessionReader = Pick<
  RatchetSessionStore,
  | "sessionsForPeer"
  | "loadSession"
  | "holdsSession"
  | "handshakeAnswered"
  | "sessionForHandshake"
  | "answeredHandshake"
  | "senderPurged"
  | "revokedSessionDevice"
>;

/**
 * Where an opened envelope's session is written: the stored session it opened
 * (as read), or a new one its handshake created. Always activated by whoever
 * commits — see `SessionWrite`.
 */
export type ReceiveTarget = { kind: "receive"; version: number } | { kind: "handshake" };

/** A session an open stepped, ready to save. */
export interface OpenedSession {
  peerUserId: string;
  peerDeviceId: string;
  state: AnySessionState;
  target: ReceiveTarget;
  /** Handshakes answered in reaching this state — see `RatchetSessionStore.sealInto`. */
  handshakes?: readonly AnsweredHandshake[];
}

interface Stepped extends OpenedSession {
  /** When the peer last wrote on it, in this batch — the activation decides by it. */
  lastUsed: number;
}

/**
 * A version the batch reports for a session it already stepped. Never saved:
 * `record` keeps the target of the first load, which is the only one that
 * describes the stored row.
 */
const STEPPED_IN_BATCH = -1;

export class SessionBatch implements SessionReader {
  private readonly stepped = new Map<string, Stepped>();
  private uses = 0;

  constructor(
    private readonly store: SessionReader & { floors: Pick<SuiteFloorReader, "floorOf"> },
  ) {}

  /**
   * The pairs' suite floors AS THIS BATCH WILL LEAVE THEM: the
   * store's, raised by every session the batch stepped to a confirmed state — the
   * rule `RatchetSessionStore.sealInto` applies at the commit (`sessionConfirmed`,
   * a receive above the lowest floor). A floor rises at the commit, so the store
   * alone answered the floor as it stood BEFORE the batch: a handshake later in the
   * same pull than the message that confirmed a suite-2 session was judged against
   * suite 1, and answered.
   * MUTATION: the store's floor alone — a suite-1 handshake after a suite-2
   * confirmation in one pull is answered.
   */
  get floors(): Pick<SuiteFloorReader, "floorOf"> {
    return {
      floorOf: async (peer, via) => {
        let floor = await this.store.floors.floorOf(peer, via);
        for (const s of this.stepped.values()) {
          if (
            s.peerUserId === peer.userId &&
            s.peerDeviceId === peer.deviceId &&
            s.state.suite > floor &&
            sessionConfirmed(s.state)
          ) {
            floor = s.state.suite;
          }
        }
        return floor;
      },
    };
  }

  /**
   * The store's sessions with the peer, with the batch's own in front: the
   * sessions this batch opened most recently are the likeliest to open the
   * next envelope, and a session a handshake created in this batch is not
   * stored at all yet.
   */
  async sessionsForPeer(peerUserId: string, via: ReadVia): Promise<SessionRef[]> {
    const own = [...this.stepped.values()]
      .filter(s => s.peerUserId === peerUserId)
      .sort((a, b) => b.lastUsed - a.lastUsed)
      .map(s => ({ deviceId: s.peerDeviceId, sessionId: s.state.sessionId, active: true }));
    const seen = new Set(own.map(r => key(peerUserId, r.deviceId, r.sessionId)));
    const stored = (await this.store.sessionsForPeer(peerUserId, via)).filter(
      r => !seen.has(key(peerUserId, r.deviceId, r.sessionId)),
    );
    return [...own, ...stored];
  }

  async loadSession(
    peerUserId: string,
    peerDeviceId: string,
    sessionId: string,
    via: ReadVia,
  ): Promise<{ state: AnySessionState; version: number } | null> {
    const s = this.stepped.get(key(peerUserId, peerDeviceId, sessionId));
    if (s) return { state: s.state, version: STEPPED_IN_BATCH };
    return this.store.loadSession(peerUserId, peerDeviceId, sessionId, via);
  }

  senderPurged(userId: string, via: ReadVia): Promise<boolean> {
    return this.store.senderPurged(userId, via);
  }

  /**
   * The store's marks of dropped sessions: a batch steps live sessions only and
   * never drops one, so it holds no mark of its own.
   */
  revokedSessionDevice(
    peerUserId: string,
    message: { header: Uint8Array; body: Uint8Array },
    nowMs: number,
    via: ReadVia,
  ): Promise<{ deviceId: string; sessionId: string } | null> {
    return this.store.revokedSessionDevice(peerUserId, message, nowMs, via);
  }

  async holdsSession(
    peerUserId: string,
    peerDeviceId: string,
    sessionId: string,
    via: ReadVia,
  ): Promise<boolean> {
    if (this.stepped.has(key(peerUserId, peerDeviceId, sessionId))) return true;
    return this.store.holdsSession(peerUserId, peerDeviceId, sessionId, via);
  }

  /** An envelope opened: later envelopes see this state, and the save carries the first load's target. */
  record(session: OpenedSession): void {
    const k = key(session.peerUserId, session.peerDeviceId, session.state.sessionId);
    const first = this.stepped.get(k);
    this.uses += 1;
    this.stepped.set(
      k,
      first
        ? {
            ...session,
            target: first.target,
            // EVERY handshake answered along the way, not only the first: each
            // is recorded at commit, and one left out stays replayable.
            handshakes: [...(first.handshakes ?? []), ...(session.handshakes ?? [])],
            lastUsed: this.uses,
          }
        : { ...session, lastUsed: this.uses },
    );
  }

  /**
   * A handshake answered earlier in THIS batch counts as answered: a gateway
   * serving the same recorded first message twice in one pull would otherwise
   * reset the session the first copy created, before either is committed.
   */
  async handshakeAnswered(spkId: string, sessionId: string, via: ReadVia): Promise<boolean> {
    for (const s of this.stepped.values()) {
      if (s.handshakes?.some(h => h.spkId === spkId && h.sessionId === sessionId)) return true;
    }
    return this.store.handshakeAnswered(spkId, sessionId, via);
  }

  /**
   * The session a handshake produced — one this batch created first (the messages of one handshake are routed in order, and the session the
   * first of them created is not stored yet), then the store's.
   */
  async sessionForHandshake(
    peerUserId: string,
    peerDeviceId: string,
    handshakeId: string,
    via: ReadVia,
  ): Promise<string | null> {
    for (const s of this.stepped.values()) {
      if (
        s.peerUserId === peerUserId &&
        s.peerDeviceId === peerDeviceId &&
        s.state.handshakeId === handshakeId
      ) {
        return s.state.sessionId;
      }
    }
    return this.store.sessionForHandshake(peerUserId, peerDeviceId, handshakeId, via);
  }

  /** A handshake answered in this batch is answered, and its session is held. */
  async answeredHandshake(
    handshakeId: string,
    via: ReadVia,
  ): Promise<AnsweredHandshakeState | null> {
    for (const s of this.stepped.values()) {
      if (s.handshakes?.some(h => h.handshakeId === handshakeId)) return { evicted: false };
    }
    return this.store.answeredHandshake(handshakeId, via);
  }

  /** Did any open step a session? */
  isEmpty(): boolean {
    return this.stepped.size === 0;
  }

  /**
   * Save every session once, in the order first stepped; then make the session
   * each device wrote on last its active one. Inside the caller's transaction;
   * the returned raise runs after it commits.
   */
  async commit(
    tx: Tx,
    store: Pick<RatchetSessionStore, "sealInto" | "activate">,
    nowIso: string,
  ): Promise<() => Promise<void>> {
    const pending: PendingAnchor[] = [];
    const lastByDevice = new Map<string, Stepped>();
    for (const s of this.stepped.values()) {
      pending.push(
        await store.sealInto(tx, {
          peerUserId: s.peerUserId,
          peerDeviceId: s.peerDeviceId,
          state: s.state,
          nowIso,
          write:
            s.target.kind === "handshake"
              ? { kind: "handshake", activate: false }
              : {
                  kind: "receive",
                  sessionId: s.state.sessionId,
                  version: s.target.version,
                  activate: false,
                },
          handshakes: s.handshakes,
        }),
      );
      const device = `${s.peerUserId}\u0000${s.peerDeviceId}`;
      const last = lastByDevice.get(device);
      if (!last || s.lastUsed > last.lastUsed) lastByDevice.set(device, s);
    }
    for (const s of lastByDevice.values()) {
      await store.activate(s.peerUserId, s.peerDeviceId, s.state.sessionId, tx);
    }
    return async () => {
      for (const p of pending) await p.raise();
    };
  }
}

function key(peerUserId: string, peerDeviceId: string, sessionId: string): string {
  return `${peerUserId}\u0000${peerDeviceId}\u0000${sessionId}`;
}
