/**
 * The sessions of ONE call, and the two things done with them: seal a frame for
 * a set of devices, open a frame's envelope from one.
 *
 * THE SAME PIPELINE AS A DIRECT MESSAGE, IN THE CALL DOMAIN
 *
 * Nothing here is new cryptography. A frame is sealed by `encryptDirectMessage`
 * and opened by `openDirectEnvelope` — the PQXDH handshake, the key
 * confirmation, the PQ triple ratchet, the post-auth commit — with the
 * `call` domain: the root is derived under the call label and the handshake
 * draws a one-time prekey from the call pool. A call therefore inherits
 * exactly what a message has, from the one audited core, rather than from a
 * parallel scheme; that parallel scheme (`CallEncryption`, a static-key wrap
 * with no forward secrecy) is what this replaces.
 *
 * IN MEMORY, AND GONE WITH THE CALL — JUDGED BY THE PAIR'S FLOOR
 *
 * Every call has fresh keys, and nothing is reused across calls. So the
 * sessions live in this object and nowhere else: a call's first frame to a
 * device is always a fresh handshake, and when the call ends the object is
 * dropped. No table, no migration, and nothing a message session can be
 * confused with. The one durable write a call makes is deleting the one-time
 * prekey a handshake consumed, which is the forward-secrecy boundary and
 * has to outlive a crash. What a call READS of the durable state is the pair's
 * suite floor (`SuiteFloorRepository`): a call handshake is selected and
 * answered at or above the floor the pair's message sessions reached, refused
 * `suite-below-floor` by name otherwise, and a call never raises it.
 *
 * ONE STEP AT A TIME
 *
 * A seal and an open both step a session, and signaling fires in bursts — a
 * dozen ICE candidates in the time it takes to encrypt one. Two seals that
 * loaded the same state would encrypt under the same message key. Every seal
 * and open of a call therefore runs in turn (`exclusive`).
 */

import { LABEL_CALL_FRAME, openLabelledText, sealLabelled } from "@/data/crypto/v2/boundPlaintext";
import { requireSameSuite, SuiteMismatchError } from "@/data/crypto/v2/cipherSuite";
import type { CallFrameEnvelope } from "@/data/crypto/v2/callFrame";
import type { ReadVia } from "@/infrastructure/db";
import type { AnySessionState } from "@/data/crypto/v2/ratchetSessionWire";
import type { AnsweredHandshake, SessionRef } from "@/data/crypto/v2/ratchetSessionStore";
import type { SessionReader } from "@/data/crypto/v2/sessionBatch";
import {
  encryptDirectMessage,
  type EncryptDirectMessageDeps,
  type RatchetTarget,
  type RefusedDevice,
} from "@/core/use-cases/messages/encryptDirectMessage";
import {
  openDirectEnvelope,
  type DecryptDirectFailure,
  type DecryptDirectMessageDeps,
} from "@/core/use-cases/messages/decryptDirectMessage";

interface Held {
  state: AnySessionState;
  version: number;
}

/** The handshakes a call answered: `spkId|sessionId` and the handshake ids. */
export interface AnsweredMarks {
  answered: string[];
  ids: string[];
}

/**
 * The sessions one call holds, one per peer device. Implements exactly the
 * reads the DM pipeline makes, so the pipeline runs over it unchanged.
 */
export class CallSessionStore implements SessionReader {
  /** userId → deviceId → the session this call holds with that device. */
  private readonly held = new Map<string, Map<string, Held>>();
  /** `spkId|sessionId` of every handshake this call answered. */
  private readonly answered = new Set<string>();
  /** The ids of the same handshakes. */
  private readonly answeredIds = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();

  /** Run `work` after every seal and open already queued on this call. */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    // The queue must survive a failure, or one throw would wedge the call.
    this.queue = run.catch(() => undefined);
    return run;
  }

  async loadVersioned(
    peerUserId: string,
    peerDeviceId: string,
    _via: ReadVia,
  ): Promise<{ state: AnySessionState; version: number } | null> {
    return this.held.get(peerUserId)?.get(peerDeviceId) ?? null;
  }

  async sessionsForPeer(peerUserId: string, _via: ReadVia): Promise<SessionRef[]> {
    const devices = this.held.get(peerUserId);
    if (!devices) return [];
    return [...devices].map(([deviceId, h]) => ({
      deviceId,
      sessionId: h.state.sessionId,
      active: true,
    }));
  }

  async loadSession(
    peerUserId: string,
    peerDeviceId: string,
    sessionId: string,
    _via: ReadVia,
  ): Promise<{ state: AnySessionState; version: number } | null> {
    const h = this.held.get(peerUserId)?.get(peerDeviceId);
    return h && h.state.sessionId === sessionId ? h : null;
  }

  async holdsSession(
    peerUserId: string,
    peerDeviceId: string,
    sessionId: string,
    via: ReadVia,
  ): Promise<boolean> {
    return (await this.loadSession(peerUserId, peerDeviceId, sessionId, via)) !== null;
  }

  /**
   * A call's sessions live in memory and know nothing of the tombstone
   * (`purged_users`): the refusal of a vanished caller is made by
   * `CallCryptoAdapter.open`, which holds the database, before a frame reaches
   * this store. So this is never the place that answers it.
   */
  async senderPurged(_userId: string, _via: ReadVia): Promise<boolean> {
    return false;
  }

  /**
   * A call's sessions are never dropped into marks: they live in memory for one
   * call, and a party whose device is removed is dropped from the call itself, not by a roster's drop of stored sessions. No mark is held here.
   */
  async revokedSessionDevice(
    _peerUserId: string,
    _message: { header: Uint8Array; body: Uint8Array },
    _nowMs: number,
    _via: ReadVia,
  ): Promise<{ deviceId: string; sessionId: string } | null> {
    return null;
  }

  async handshakeAnswered(spkId: string, sessionId: string, _via: ReadVia): Promise<boolean> {
    return this.answered.has(`${spkId}|${sessionId}`);
  }

  async sessionForHandshake(
    peerUserId: string,
    peerDeviceId: string,
    handshakeId: string,
    _via: ReadVia,
  ): Promise<string | null> {
    const h = this.held.get(peerUserId)?.get(peerDeviceId);
    return h && h.state.handshakeId === handshakeId ? h.state.sessionId : null;
  }

  /** A call keeps nothing it dropped, so an answered handshake is held or forgotten with the call. */
  async answeredHandshake(
    handshakeId: string,
    _via: ReadVia,
  ): Promise<{ evicted: boolean } | null> {
    return this.answeredIds.has(handshakeId) ? { evicted: false } : null;
  }

  /** The devices of `userId` this call holds a session with. */
  devicesOf(userId: string): string[] {
    return [...(this.held.get(userId)?.keys() ?? [])];
  }

  save(
    peerUserId: string,
    peerDeviceId: string,
    state: AnySessionState,
    handshakes: readonly AnsweredHandshake[] = [],
  ): void {
    let devices = this.held.get(peerUserId);
    if (!devices) {
      devices = new Map();
      this.held.set(peerUserId, devices);
    }
    const version = (devices.get(peerDeviceId)?.version ?? 0) + 1;
    devices.set(peerDeviceId, { state, version });
    for (const h of handshakes) {
      this.answered.add(`${h.spkId}|${h.sessionId}`);
      if (h.handshakeId) this.answeredIds.add(h.handshakeId);
    }
  }

  /**
   * Take in what another store of the same call holds. An invite is opened into
   * a store of its own, because which call it belongs to is inside it.
   */
  adopt(other: CallSessionStore): void {
    for (const [userId, devices] of other.held) {
      for (const [deviceId, h] of devices) {
        // Never over a session this call already runs on: the incoming one is
        // at its first step, and replacing a stepped session with it would make
        // every frame since openable again.
        if (this.held.get(userId)?.has(deviceId)) continue;
        this.save(userId, deviceId, h.state);
      }
    }
    for (const a of other.answered) this.answered.add(a);
    for (const a of other.answeredIds) this.answeredIds.add(a);
  }

  /**
   * Whether a handshake `other` answered (a store a handshake was just opened into)
   * was answered in this call already: the same handshake again, a replay. A
   * session this call forgot leaves its handshakes recorded here until the call is
   * cleared, so a party's earlier handshake is known after the party left.
   */
  answeredBefore(other: CallSessionStore): boolean {
    for (const a of other.answered) if (this.answered.has(a)) return true;
    for (const a of other.answeredIds) if (this.answeredIds.has(a)) return true;
    return false;
  }

  /** The handshakes this call answered, to be kept past this store (`answeredMarks.ts`). */
  answeredMarks(): AnsweredMarks {
    return { answered: [...this.answered], ids: [...this.answeredIds] };
  }

  /** Handshakes an earlier stay in this call answered: refused here as answered before. */
  rememberAnswered(marks: AnsweredMarks): void {
    for (const a of marks.answered) this.answered.add(a);
    for (const a of marks.ids) this.answeredIds.add(a);
  }

  /** Drop one device's session — the defined answer to a failed confirmation. */
  forget(peerUserId: string, peerDeviceId: string): void {
    this.held.get(peerUserId)?.delete(peerDeviceId);
  }

  /** The call is over: nothing of it is kept. */
  clear(): void {
    this.held.clear();
    this.answered.clear();
    this.answeredIds.clear();
  }
}

/**
 * Everything sealing needs except where sessions live and which domain — and the
 * pair's floors, read-only: a call's handshake selects at or above the floor
 * the pair's message sessions reached, and a call never raises it.
 */
export type SealCallDeps = Omit<
  Extract<EncryptDirectMessageDeps, { domain: "call" }>,
  "sessions" | "sessionsVia" | "domain" | "servedSignedPrekeyId"
>;

interface SealCallFrameResult {
  /** Roster device id → envelope and its session's suite, for `encodeCallFrame`. */
  envelopes: Map<string, CallFrameEnvelope>;
  /** Devices that could not be reached, with why — never silent. */
  refused: RefusedDevice[];
  oneTimePrekeyExhausted: string[];
}

/**
 * Seal one frame for each target device, on this call's sessions: a fresh
 * call-domain handshake for a device the call has not spoken to yet, the
 * ratchet for one it has. The stepped sessions are kept in the store.
 */
export function sealCallFrame(
  store: CallSessionStore,
  input: { plaintext: string; targets: readonly RatchetTarget[]; nowIso: string; nowMs: number },
  deps: SealCallDeps,
): Promise<SealCallFrameResult> {
  return store.exclusive(async () => {
    // Labelled: a call session's plaintext is a call frame and nothing else, naming
    // the suite of the session it is sealed on.
    const labelled = {
      ...input,
      plaintext: (suite: number) => sealLabelled(LABEL_CALL_FRAME, input.plaintext, suite),
    };
    const result = await encryptDirectMessage(labelled, {
      ...deps,
      sessions: store,
      // The call's own sessions, in memory: no connection to read through.
      sessionsVia: "fresh",
      domain: "call",
      // Never asked: a call session does not carry its handshake past the
      // invite, so it is never replaced for being unanswered.
      servedSignedPrekeyId: () => {
        throw new Error("a call session is never replaced for being unanswered");
      },
    });
    for (const s of result.sessions) store.save(s.peerUserId, s.peerDeviceId, s.state);
    return {
      envelopes: withSessionSuites(result.envelopes, result.sessions),
      refused: result.refused,
      oneTimePrekeyExhausted: result.oneTimePrekeyExhausted,
    };
  });
}

/**
 * Each envelope with the suite of the session it was sealed on (call frame v2):
 * the session a seal stepped is in `sessions`, one per envelope. An envelope with
 * no session is a seal that did not happen as described, and is not sent.
 */
export function withSessionSuites(
  envelopes: ReadonlyMap<string, Uint8Array>,
  sessions: readonly { peerDeviceId: string; state: { suite: number } }[],
): Map<string, CallFrameEnvelope> {
  const out = new Map<string, CallFrameEnvelope>();
  for (const [deviceId, envelope] of envelopes) {
    const session = sessions.find(s => s.peerDeviceId === deviceId);
    if (!session) throw new Error(`call frame: the envelope to ${deviceId} stepped no session`);
    out.set(deviceId, { suite: session.state.suite, envelope });
  }
  return out;
}

export type OpenCallDeps = Omit<
  Extract<DecryptDirectMessageDeps, { domain: "call" }>,
  "sessions" | "domain"
> & {
  /**
   * Delete a consumed one-time prekey's private half, durably, before the
   * session it opened is used. Rejects if it did not happen.
   */
  consumeOneTimePrekey: (keyId: string) => Promise<void>;
};

type OpenCallFrameResult =
  | { ok: true; plaintext: string; senderDeviceId: string }
  | { ok: false; reason: DecryptDirectFailure; detail?: string };

/**
 * Open the envelope a frame carries for this device.
 *
 * Nothing is kept unless it authenticated: a failure leaves the store
 * as it was. A confirmation that fails drops that device's session, which is
 * the defined answer — the call cannot continue on it.
 */
export function openCallFrame(
  store: CallSessionStore,
  input: {
    envelope: Uint8Array;
    senderUserId: string;
    nowMs: number;
    /**
     * The suite the frame DECLARED for this envelope (`parseCallFrame`, v2), or
     * null for one that travelled alone through a door and declares nothing. The
     * session that opens it and the sealed plaintext each carry theirs; all are
     * compared before anything is kept, so an edit to the unauthenticated one is
     * a named mismatch.
     */
    declaredSuite: number | null;
  },
  deps: OpenCallDeps,
): Promise<OpenCallFrameResult> {
  return store.exclusive(async () => {
    const { consumeOneTimePrekey, ...readerDeps } = deps;
    const opened = await openDirectEnvelope(
      input.envelope,
      { senderUserId: input.senderUserId, nowMs: input.nowMs, via: "fresh" },
      { ...readerDeps, sessions: store, domain: "call" },
    );
    if (!opened.ok) {
      if (opened.forgetSession) store.forget(input.senderUserId, opened.forgetSession.deviceId);
      return { ok: false, reason: opened.reason, detail: opened.detail };
    }
    // Read before anything is kept: an envelope that opened but is not a call
    // frame steps no session and spends no prekey.
    let plaintext: string;
    try {
      // The declaration against the session that opened it, then the sealed copy
      // against the same session.
      // MUTATION: the declaration not compared — a frame relabelled in flight.
      if (input.declaredSuite !== null) {
        requireSameSuite("call frame envelope", input.declaredSuite, opened.suite);
      }
      plaintext = openLabelledText(opened.plaintext, LABEL_CALL_FRAME, opened.suite);
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof SuiteMismatchError ? "bound-field-mismatch" : "malformed",
        detail: err instanceof Error ? err.message : String(err),
      };
    }
    // Deleted BEFORE the session is kept: a session that exists while the key
    // that derived it is still on disk is a state forward secrecy forbids, and a failed
    // delete must stop the call rather than leave it.
    if (opened.consumedOneTimePrekeyId) {
      await consumeOneTimePrekey(opened.consumedOneTimePrekeyId);
    }
    store.save(
      opened.session.peerUserId,
      opened.session.peerDeviceId,
      opened.session.state,
      opened.session.handshakes,
    );
    return { ok: true, plaintext, senderDeviceId: opened.senderDeviceId };
  });
}
