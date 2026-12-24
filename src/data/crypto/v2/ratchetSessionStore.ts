/**
 * Loading and saving a ratchet session.
 *
 * The one place a stored row becomes a live session and back. Three pieces
 * have to come together for that, and keeping them apart in the callers is how
 * a guard quietly stops guarding:
 *
 *   - `RatchetSessionRepository` — the row, sealed and opaque.
 *   - `secretStore` — the wrap key, and the only code that opens a seal.
 *   - `sendHighwater` — the Keychain anchor the row cannot roll back.
 *
 * ── WHY LOAD TAKES THE MAXIMUM OF THREE NUMBERS ──────────────────────────────
 *
 * The state's own `sendHighwater`, the row's `send_highwater` column, and the
 * Keychain mark all claim to be the same number, and in ordinary operation
 * they are. They are read together because they fail DIFFERENTLY, and the
 * highest of them is the only one that is safe to believe:
 *
 *   - A restored database brings back its own blob AND its own column, both
 *     lowered together. The Keychain mark did not move, so it is higher.
 *   - A crash between the commit and the raise leaves the Keychain mark one
 *     behind a state that really did send. The blob is higher.
 *
 * Taking the maximum means whichever survived is the one that decides, and
 * `encrypt` refuses the moment the loaded counter sits below it.
 *
 * ── THE ORDER OF A SAVE IS LOAD-BEARING ──────────────────────────────────────
 *
 * `sealInto` writes the row inside the caller's transaction — it must be the
 * SAME transaction as the message, the receipt and the outbox row, or a
 * session can be saved without its message (re-spending a key) or a message
 * without its session (decryptable twice). The anchor is raised separately,
 * by the `raise` returned from it, AFTER that transaction commits. Raising it
 * inside the transaction would leave a rolled-back send anchored: a mark one
 * ahead of a state that never emitted anything, and a session that refuses to
 * send from then on. See `sendHighwater`'s header.
 *
 * A caller that forgets to raise does not silently weaken the guard — the next
 * `load` finds the column further ahead of the mark than a crash could explain
 * and throws, naming the peer. A guard that cannot tell whether it is being
 * maintained is not a guard.
 */

import type { ReadVia, Tx } from "@/infrastructure/db";
import type { DepositStanding } from "@/data/repositories/depositStanding";
import type {
  RatchetSessionRepository,
  RatchetSessionRow,
} from "@/data/repositories/RatchetSessionRepository";
import {
  ConcurrentStateWrite,
  type SessionExpectation,
} from "@/data/repositories/ConcurrentStateWrite";

import {
  getWrapKey,
  type HeldWrapKey,
  withWrapKeyHeld,
  openSessionHeaderKeys,
  openSessionState,
  sealSessionHeaderKeys,
  sealSessionState,
} from "./secretStore";
import { headerKeysRecognise, sessionHeaderKeys } from "./sessionOps";
import { parseAnySession, serializeAnySession, type AnySessionState } from "./ratchetSessionWire";
import {
  raiseSendHighwater,
  readSendHighwater,
  verifySendHighwaterGeneration,
} from "./sendHighwater";
import { PqReplacementReserve } from "./pqReplacementReserve";
import { isSkippedKeyExpired, type SkippedSweepVerdict } from "./skippedKeys";
import { logger } from "@/infrastructure/logger";
import {
  LOWEST_SUITE_FLOOR,
  type SuiteFloorRepository,
} from "@/data/repositories/SuiteFloorRepository";

/**
 * A commit between the state landing and the mark moving costs at most one
 * send. Anything beyond that is a save path that never raises the mark at all.
 */
const MAX_UNANCHORED_SENDS = 1;

export class RatchetSessionStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RatchetSessionStoreError";
  }
}

/**
 * A handshake this device answered: the signed prekey it rested on and the
 * session id its root derives (migration 0064).
 */
export interface AnsweredHandshake {
  spkId: string;
  sessionId: string;
  /**
   * `SHA-256(header bytes)` — what a later message carrying the
   * same handshake is recognised by, without deriving anything. Null only for
   * a handshake recorded before migration 0112.
   */
  handshakeId: string | null;
}

/**
 * What this device knows of a handshake it was handed again: it
 * answered it, and the session it produced is still held or was evicted
 * (dropped by the retained-session bounds) — two facts, two names.
 */
export interface AnsweredHandshakeState {
  evicted: boolean;
}

/** What `sealInto` hands back: the half of the save that runs after commit. */
export interface PendingAnchor {
  raise(): Promise<void>;
}

/**
 * Which stored session a save is written against (migration 0071).
 *
 * THREE KINDS, BECAUSE THEY ARE CHECKED AGAINST THREE DIFFERENT FACTS:
 *
 * - `send` — the device's ACTIVE session, as the send loaded it (a version, or
 *   "absent" for the send that starts it). A send only ever steps the session
 *   it sends on.
 * - `receive` — the session that OPENED the envelope, found by its id, which
 *   may be a retained one: envelopes sealed under a session keep arriving after
 *   this device moved on from it.
 * - `handshake` — a session a handshake just created; nothing to find yet.
 *
 * A receive also says whether to `activate` the session: the peer wrote on it,
 * so it is the one to answer on (the session the peer last wrote on). A batch of opens passes false
 * and activates once, at the end, the session each device wrote on LAST.
 */
export type SessionWrite =
  | { kind: "send"; expected: SessionExpectation }
  | { kind: "receive"; sessionId: string; version: number; activate: boolean }
  | { kind: "handshake"; activate: boolean };

/**
 * A stored session as a send reads it: its state and the version a save must
 * present — or, for a row that unsealed but will not parse, no state, and when
 * the row was last written: what tells a row left by an older build from one
 * this build just wrote and cannot read back (`encryptDirectMessage`).
 */
type LoadedSession =
  { state: AnySessionState; version: number } | { state: null; version: number; writtenAt: string };

/** One session held with a peer's device, without its state. */
export interface SessionRef {
  deviceId: string;
  sessionId: string;
  active: boolean;
}

export class RatchetSessionStore {
  /**
   * One braid replacement's handshake per peer device at a time:
   * taken by the send that replaces, emptied by the commit that stores the replacement.
   * In memory, per account: the cap row decides past a restart.
   */
  readonly pqReserve = new PqReplacementReserve();

  /**
   * Whether this store has held its database's anchor generation against the
   * Keychain's (`verifySendHighwaterGeneration`). Once per store: the
   * generation moves only with a Forget, which ends the account's infra.
   */
  private generationVerified = false;

  constructor(
    private readonly repo: RatchetSessionRepository,
    /** This account, not the peer — the wrap key and the marks are per account. */
    private readonly rootId: string,
    /**
     * The pair's suite floors (migration 0291): raised here, in the
     * transaction that commits a confirmed session, and read by the send and the
     * open through the store they already hold.
     */
    readonly floors: SuiteFloorRepository,
    /**
     * Called in the transaction that stores a session a handshake from that
     * device just made — this device the responder: it owes the
     * initiator its confirmation (`enqueueSessionConfirm`). The composition
     * root always passes it; a store without it (a spec exercising storage
     * alone) queues no confirm, and the initiator keeps carrying its
     * handshake until this device's first real reply — the behaviour before
     * the confirm existed, not a silent loss.
     */
    private readonly onHandshakeAnswered?: (
      tx: Tx,
      session: { peerUserId: string; peerDeviceId: string; sessionId: string },
    ) => Promise<void>,
  ) {}

  /**
   * The ACTIVE session with one of a peer's devices — the one a send uses — or null if there is none.
   *
   * TWO FAILURES THAT LOOK ALIKE AND ARE NOT
   *
   * A row that will not UNSEAL throws. The seal authenticates, so a failure
   * there means the wrap key is wrong or the row was altered — a device-level
   * problem that affects every session, and re-handshaking them all would
   * bury it.
   *
   * A row that unseals but will not PARSE is a different thing: the bytes are
   * provably ours, so the state is simply a shape this build does not read —
   * a format change, like `session_id` arriving in version 2. That session is
   * dead and nothing can revive it (the values it lacks came from `RK₀`, which
   * is long gone), so it is reported and treated as absent, and the next send
   * re-handshakes over it. The alternative is a conversation that can never
   * send again with no way out — the same dead end the key-confirmation recovery exists to
   * avoid, arriving through a different door.
   */
  async load(
    peerUserId: string,
    peerDeviceId: string,
    via: ReadVia,
    held?: HeldWrapKey,
  ): Promise<AnySessionState | null> {
    return (await this.loadVersioned(peerUserId, peerDeviceId, via, held))?.state ?? null;
  }

  /**
   * The session AND the row version it was read at — what a send must present
   * when it saves the stepped state (migration 0061). Null when there is no
   * session, which a send presents as "absent".
   *
   * `held`: the wrap key a batch read before its transaction (`withWrapKeyHeld`); without it the
   * key is read here, as for a caller outside any batch.
   */
  async loadVersioned(
    peerUserId: string,
    peerDeviceId: string,
    via: ReadVia,
    held?: HeldWrapKey,
  ): Promise<LoadedSession | null> {
    // `via`: see `RatchetSessionRepository.find` — a stale session is not an
    // old answer, it is a conversation about to be written backwards.
    const row = await this.repo.find(peerUserId, peerDeviceId, via);
    // AN UNREADABLE ROW IS STILL A ROW. Its state is
    // null — dead, as `load` says — but its version is what the send that
    // re-handshakes must replace: read as "no session", the send saved as
    // "absent" against a row that was there, and every attempt failed as a
    // concurrent write until the message itself failed.
    return row ? this.open(row, via, held) : null;
  }

  /**
   * One session by its id — active or retained — and the version it was read
   * at: what a receive steps and must present when it saves (0061, 0071).
   */
  async loadSession(
    peerUserId: string,
    peerDeviceId: string,
    sessionId: string,
    via: ReadVia,
    held?: HeldWrapKey,
  ): Promise<{ state: AnySessionState; version: number } | null> {
    const row = await this.repo.findSession(peerUserId, peerDeviceId, sessionId, via);
    if (!row) return null;
    const opened = await this.open(row, via, held);
    // A receive has nothing to step on an unreadable row: absent, as before.
    return opened.state ? { state: opened.state, version: opened.version } : null;
  }

  /**
   * Is this session stored at all? Existence only — nothing is unsealed, so an
   * unreadable or mis-anchored row still counts as held rather than throwing
   * or reading as absent.
   */
  async holdsSession(
    peerUserId: string,
    peerDeviceId: string,
    sessionId: string,
    via: ReadVia,
  ): Promise<boolean> {
    return (await this.repo.findSession(peerUserId, peerDeviceId, sessionId, via)) !== null;
  }

  /**
   * Delete the skipped message keys past `SKIP_TTL` at `nowMs` from EVERY session held, and
   * nothing else: one verdict per session.
   *
   * The sessions and their sealed states are listed in ONE statement on the read connection,
   * and each is opened here only to judge whether a key in it has outlived its bound (the
   * buffer lives inside the sealed state, so every state is opened; what goes is the fresh
   * read of each). A session with nothing past it is `clean` and costs the write connection
   * nothing. One that has is swept exactly as `sweepExpiredSkipped` does: read again fresh,
   * decided on that read, and saved against ITS version in a transaction of its own. A listing
   * that lags a write that just landed can only delay a sweep to the next pass (`raced`, or
   * `clean` on the fresh read), never write an older state back.
   *
   * The wrap key is read once for the pass and wiped when it ends (`withWrapKeyHeld`).
   * `reread`: how many sessions were read again fresh (what the write connection paid).
   */
  async sweepAllExpiredSkipped(
    nowMs: number,
    db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> },
  ): Promise<{ verdicts: SkippedSweepVerdict[]; reread: number }> {
    const rows = await this.repo.listAllForSweep();
    if (rows.length === 0) return { verdicts: [], reread: 0 };
    return this.holdWrapKey(async held => {
      const verdicts: SkippedSweepVerdict[] = [];
      let reread = 0;
      for (const row of rows) {
        const ref = {
          peerUserId: row.peer_user_id,
          peerDeviceId: row.peer_device_id,
          sessionId: row.session_id,
        };
        const listed = this.openForSweep(row.sealed_state, ref, held.bytes());
        if (listed === null) {
          verdicts.push({ kind: "unreadable" });
        } else if (!listed.skipped.some(k => isSkippedKeyExpired(k.storedAtMs, nowMs))) {
          verdicts.push({ kind: "clean" });
        } else {
          reread += 1;
          verdicts.push(await this.sweepExpiredSkipped(ref, nowMs, db, held));
        }
      }
      return { verdicts, reread };
    });
  }

  /**
   * Delete the skipped message keys of ONE session that are older than `SKIP_TTL`
   * at `nowMs`, and nothing else.
   *
   * A session drops its expired keys whenever it is next opened; one nobody opens
   * again (a peer who went quiet, a retained session) kept them for ever, each an
   * unused key on disk for a message that can no longer exist. This is the
   * pass that reaches it. Either suite's session: both keep the same
   * skipped-key store, and a suite-2 row read as "unreadable" would keep its keys
   * for ever.
   *
   * THE ROW IS READ, DECIDED ON, AND WRITTEN AGAINST THE VERSION IT WAS READ AT
   * (`saveReceived`), in a transaction of its own: a send or a receive that stepped
   * the session in between made the decision stale, and the write is refused
   * (`raced`) instead of putting an older state back over a newer one. Everything
   * but the buffer is carried over as it stood: the state, `send_highwater` and
   * above all `updated_at`, which a retained session's own idle bound is read from
   * (a sweep must not make a session look used).
   *
   * Never throws for the ordinary outcomes. A row that will not UNSEAL throws, as
   * everywhere: the wrap key is wrong or the row was altered, which every row
   * shares and which must not be buried here.
   */
  async sweepExpiredSkipped(
    ref: { peerUserId: string; peerDeviceId: string; sessionId: string },
    nowMs: number,
    db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> },
    held?: HeldWrapKey,
  ): Promise<SkippedSweepVerdict> {
    const row = await this.repo.findSession(
      ref.peerUserId,
      ref.peerDeviceId,
      ref.sessionId,
      "fresh",
    );
    if (!row) return { kind: "gone" };
    const wrapKey = await this.wrapKey(held);
    const state = this.openForSweep(row.sealed_state, ref, wrapKey);
    if (state === null) return { kind: "unreadable" };
    const live = state.skipped.filter(k => !isSkippedKeyExpired(k.storedAtMs, nowMs));
    const dropped = state.skipped.length - live.length;
    if (dropped === 0) return { kind: "clean" };
    const swept: AnySessionState = { ...state, skipped: live };
    const sealed = sealSessionState(serializeAnySession(swept), wrapKey);
    try {
      await db.runInTransaction(tx =>
        this.repo.saveReceived(
          {
            peer_user_id: row.peer_user_id,
            peer_device_id: row.peer_device_id,
            sealed_state: sealed,
            sealed_header_keys: sealSessionHeaderKeys(sessionHeaderKeys(swept), wrapKey),
            send_highwater: row.send_highwater,
            updated_at: row.updated_at,
            session_id: row.session_id,
            handshake_id: row.handshake_id,
          },
          { sessionId: row.session_id, version: row.row_version },
          tx,
        ),
      );
    } catch (err) {
      if (err instanceof ConcurrentStateWrite) return { kind: "raced" };
      throw err;
    }
    return { kind: "swept", dropped };
  }

  /**
   * A session's state opened for the sweep, or null for a shape this build does not read: such
   * a session is dead (see `load`), there is nothing in it to sweep, and it is reported by the
   * next send that meets it. A row that will not UNSEAL throws, as everywhere.
   */
  private openForSweep(
    sealedState: string,
    ref: { peerUserId: string; peerDeviceId: string },
    wrapKey: Uint8Array,
  ): AnySessionState | null {
    const opened = openSessionState(sealedState, wrapKey);
    try {
      return parseAnySession(opened);
    } catch (err) {
      logger.error("ratchetSession.unreadable_state", err, {
        peerUserId: ref.peerUserId,
        peerDeviceId: ref.peerDeviceId,
      });
      return null;
    }
  }

  /**
   * THE DATABASE MUST BE OF THE ANCHORS' GENERATION. The marks are
   * never pruned one by one; they go all together with a Forget, and the next
   * header draws a new generation. A database that recorded another one was
   * restored from before that reset, and one that recorded a generation where
   * the Keychain holds no anchors cannot have its bound proved: both refuse by
   * name, before any session of it is opened. A database that recorded none (a
   * new one, or one from before migration 0308) adopts the Keychain's, through
   * the caller's own `via`.
   */
  private async verifyGeneration(via: ReadVia): Promise<void> {
    if (this.generationVerified) return;
    const recorded = await this.repo.sendHighwaterGeneration(this.rootId, via);
    const generation = await verifySendHighwaterGeneration(this.rootId, recorded);
    if (recorded === null) {
      await this.repo.adoptSendHighwaterGeneration(this.rootId, generation, via);
    }
    this.generationVerified = true;
  }

  /**
   * The wrap key: the one the caller's batch holds, else read now. A key held for another
   * account is refused: it would open nothing here, and seal what it saved under the wrong key.
   */
  private async wrapKey(held: HeldWrapKey | undefined): Promise<Uint8Array> {
    if (!held) return getWrapKey(this.rootId);
    if (held.rootId !== this.rootId) {
      throw new RatchetSessionStoreError("a wrap key held for another account");
    }
    return held.bytes();
  }

  /** A row, unsealed and checked against its anchor — see `load`. */
  private async open(
    row: RatchetSessionRow,
    via: ReadVia,
    held?: HeldWrapKey,
  ): Promise<LoadedSession> {
    const peerUserId = row.peer_user_id;
    const peerDeviceId = row.peer_device_id;
    const wrapKey = await this.wrapKey(held);
    const opened = openSessionState(row.sealed_state, wrapKey);

    let state: AnySessionState;
    try {
      state = parseAnySession(opened);
    } catch (err) {
      // Loud, never silent: a build that cannot read its own sessions is
      // something to see in a log, not to discover from a re-handshake count.
      logger.error("ratchetSession.unreadable_state", err, { peerUserId, peerDeviceId });
      return { state: null, version: row.row_version, writtenAt: row.updated_at };
    }
    await this.verifyGeneration(via);
    const anchored = await readSendHighwater(
      this.rootId,
      peerUserId,
      peerDeviceId,
      state.sessionId,
    );

    // The row holds one session for good (0071), but a row written before
    // 0046 may still name none — the check is for the session it names.
    if (
      row.session_id === state.sessionId &&
      row.send_highwater > anchored + MAX_UNANCHORED_SENDS
    ) {
      throw new RatchetSessionStoreError(
        `session with ${peerUserId}/${peerDeviceId} has sent ${row.send_highwater} messages but ` +
          `the anchor stands at ${anchored} — a save path is not raising it, so the ` +
          `rollback guard is not being maintained`,
      );
    }

    return {
      state: {
        ...state,
        sendHighwater: Math.max(
          state.sendHighwater,
          row.session_id === state.sessionId ? row.send_highwater : 0,
          anchored,
        ),
      },
      version: row.row_version,
    };
  }

  /**
   * Every session held with a peer — active ones first, then the most recently
   * written — as ids.
   *
   * Ids only, and deliberately: a ratchet envelope does not name its sender's
   * device or session, so a receiver has to try sessions until one's
   * header key opens it. Opening every session to answer "which ones exist"
   * would decrypt state we may never need — this returns the candidates and
   * lets the caller load them one at a time, stopping at the first that fits.
   */
  async sessionsForPeer(peerUserId: string, via: ReadVia): Promise<SessionRef[]> {
    const rows = await this.repo.listForPeer(peerUserId, via);
    return rows.map(r => ({
      deviceId: r.peer_device_id,
      sessionId: r.session_id,
      active: r.active === 1,
    }));
  }

  /** `userId:deviceId` → the session id we hold with it — see `owedSenderKeyDevices`. */
  async sessionIdsFor(userIds: readonly string[], via: ReadVia): Promise<Map<string, string>> {
    return this.repo.sessionIdsFor(userIds, via);
  }

  /**
   * Is the account on the vanish tombstone? Asked before an envelope from it is
   * opened (`openDirectEnvelope`) and again before a session is written for it
   * (`sealInto`): a purge deletes every session with its devices, so
   * none may be made again.
   */
  async senderPurged(userId: string, via: ReadVia): Promise<boolean> {
    return this.repo.peerPurged(userId, via);
  }

  /**
   * The device whose session, dropped when its account's verified roster stopped listing
   * it, wrote this envelope — or null when no mark recognises it. Asked only
   * of an envelope no held session recognised (`openRatchet`).
   *
   * A mark is the dropped session's header keys and nothing else (migration 0335): it
   * opens the header box and is not enough to open the body, so a match is a verdict on
   * WHO wrote it — a device its account removed — and the message is never read. Marks
   * past their life (the deposit retention after the drop) are not asked.
   *
   * A mark that will not unseal throws, as a session does: the wrap key is wrong or the
   * row was altered, which every row shares.
   */
  async revokedSessionDevice(
    peerUserId: string,
    message: { header: Uint8Array; body: Uint8Array },
    nowMs: number,
    via: ReadVia,
    held?: HeldWrapKey,
  ): Promise<{ deviceId: string; sessionId: string } | null> {
    const marks = await this.repo.revokedMarksForPeer(peerUserId, nowMs, via);
    if (marks.length === 0) return null;
    const wrapKey = await this.wrapKey(held);
    for (const mark of marks) {
      const keys = openSessionHeaderKeys(mark.sealed_header_keys, wrapKey);
      if (headerKeysRecognise(keys, message)) {
        return { deviceId: mark.peer_device_id, sessionId: mark.session_id };
      }
    }
    return null;
  }

  /** Drop sessions with devices a newly accepted roster no longer lists. */
  async deleteForPeerExcept(
    peerUserId: string,
    keepDeviceIds: readonly string[],
    tx: Tx,
  ): Promise<number> {
    return this.repo.deleteForPeerExcept(peerUserId, keepDeviceIds, tx);
  }

  /**
   * Drop the ONE session whose reply failed key confirmation — when it was the active one,
   * the next send re-handshakes. The device's other sessions were not what
   * failed and stay.
   */
  async forget(peerUserId: string, peerDeviceId: string, sessionId: string, tx: Tx): Promise<void> {
    await this.repo.deleteSession(peerUserId, peerDeviceId, sessionId, tx);
  }

  /**
   * Stop sending on the active session with that device, and keep it to read
   * with: the next send starts over with a handshake, and whatever the peer
   * already sealed under the old one still opens (the archive reset).
   */
  async retire(peerUserId: string, peerDeviceId: string, tx: Tx): Promise<void> {
    await this.repo.retireActive(peerUserId, peerDeviceId, tx);
  }

  /** Make the session the peer last wrote on the one to send on. */
  async activate(
    peerUserId: string,
    peerDeviceId: string,
    sessionId: string,
    tx: Tx,
  ): Promise<void> {
    await this.repo.activate(peerUserId, peerDeviceId, sessionId, tx);
  }

  /** Has this device already answered that handshake? See migration 0064. */
  async handshakeAnswered(spkId: string, sessionId: string, via: ReadVia): Promise<boolean> {
    return this.repo.handshakeAnswered(spkId, sessionId, via);
  }

  /**
   * The session a handshake produced, by the handshake's id — how a
   * message carrying an answered handshake reaches its session without any
   * prekey being looked up. Active or retained; null when none is held.
   */
  async sessionForHandshake(
    peerUserId: string,
    peerDeviceId: string,
    handshakeId: string,
    via: ReadVia,
  ): Promise<string | null> {
    return this.repo.sessionIdForHandshake(peerUserId, peerDeviceId, handshakeId, via);
  }

  /** A handshake this device answered, by its id — null when it never did. */
  async answeredHandshake(
    handshakeId: string,
    via: ReadVia,
  ): Promise<AnsweredHandshakeState | null> {
    return this.repo.answeredHandshakeById(handshakeId, via);
  }

  /**
   * This store as a batch sees it: every open and save through it uses `held`, the wrap key the
   * batch read before its transaction (`withWrapKeyHeld`), instead of reading the Keychain inside
   * that transaction; and the sender's purge is asked through `standing`, the facts the deposit's
   * transaction reads once (`DepositStanding`), when it is that transaction's. Everything else is
   * the store's own — its floors and its braid reserve are shared, never copied. Built per batch
   * and dropped with it; a use of the key after the batch's wipe throws.
   */
  /**
   * Run a batch with THIS store's account's wrap key held (`withWrapKeyHeld`): bound to the
   * account the store was built for, never to whoever is signed in when the batch begins — a
   * batch running across a sign-out or an account switch must not read the other account's key.
   */
  holdWrapKey<T>(work: (held: HeldWrapKey) => Promise<T>): Promise<T> {
    return withWrapKeyHeld(this.rootId, work);
  }

  holding(held: HeldWrapKey | undefined, standing?: DepositStanding): HeldSessionStore {
    if (held && held.rootId !== this.rootId) {
      throw new RatchetSessionStoreError("a wrap key held for another account");
    }
    return {
      floors: this.floors,
      pqReserve: this.pqReserve,
      sessionsForPeer: (peerUserId, via) => this.sessionsForPeer(peerUserId, via),
      holdsSession: (peerUserId, peerDeviceId, sessionId, via) =>
        this.holdsSession(peerUserId, peerDeviceId, sessionId, via),
      handshakeAnswered: (spkId, sessionId, via) => this.handshakeAnswered(spkId, sessionId, via),
      sessionForHandshake: (peerUserId, peerDeviceId, handshakeId, via) =>
        this.sessionForHandshake(peerUserId, peerDeviceId, handshakeId, via),
      answeredHandshake: (handshakeId, via) => this.answeredHandshake(handshakeId, via),
      senderPurged: (userId, via) =>
        standing?.answersFor(via)
          ? standing.userPurged(via as Tx, userId)
          : this.senderPurged(userId, via),
      loadSession: (peerUserId, peerDeviceId, sessionId, via) =>
        this.loadSession(peerUserId, peerDeviceId, sessionId, via, held),
      loadVersioned: (peerUserId, peerDeviceId, via) =>
        this.loadVersioned(peerUserId, peerDeviceId, via, held),
      revokedSessionDevice: (peerUserId, message, nowMs, via) =>
        this.revokedSessionDevice(peerUserId, message, nowMs, via, held),
      forget: (peerUserId, peerDeviceId, sessionId, tx) =>
        this.forget(peerUserId, peerDeviceId, sessionId, tx),
      sealInto: (tx, params) => this.sealInto(tx, { ...params, held, standing }),
    };
  }

  /**
   * Seal the state into the caller's transaction, and hand back the anchor
   * raise to run once that transaction has committed.
   */
  async sealInto(
    tx: Tx,
    params: {
      peerUserId: string;
      peerDeviceId: string;
      state: AnySessionState;
      nowIso: string;
      /** Which stored session this is written against — see `SessionWrite`. */
      write: SessionWrite;
      /**
       * Handshakes RECEIVED in the course of reaching this state — usually
       * none or one; more than one when a pull took in a device's handshake
       * and then a newer one from the same device. Two things follow, both in
       * this transaction:
       *
       * - EACH is recorded as answered (migration 0064), so a replay of any of
       *   them is refused rather than resetting the session — recording only
       *   the newest would leave the older one replayable;
       * - the session is announced after the commit as
       *   `ratchet_session_established`, because messages that device wrote
       *   after its handshake — and that this device could not place — can
       *   open now (`no-session`).
       */
      handshakes?: readonly AnsweredHandshake[];
      /** The wrap key the caller's batch holds (`withWrapKeyHeld`); else read here. */
      held?: HeldWrapKey;
      /**
       * The facts the deposit's transaction reads once (`DepositStanding`): when it is `tx`'s,
       * the purge is the one the open asked in this same transaction — nothing can commit
       * between the two.
       */
      standing?: DepositStanding;
    },
  ): Promise<PendingAnchor> {
    const { peerUserId, peerDeviceId, state, nowIso, write, handshakes = [], held } = params;
    // The backstop of the refusal in `openDirectEnvelope`: a purge
    // that committed between an open and its commit must not leave a session
    // for a vanished account. Thrown, so the whole commit — the message, the
    // spent one-time prekey — rolls back with it. An open and a commit in ONE transaction
    // share its answer (`standing`); a commit in a transaction of its own reads its own.
    const purged = params.standing?.answersFor(tx)
      ? await params.standing.userPurged(tx, peerUserId)
      : await this.repo.peerPurged(peerUserId, tx);
    if (purged) {
      throw new RatchetSessionStoreError(
        "refusing to store a session for an account on the vanish tombstone",
      );
    }
    const wrapKey = await this.wrapKey(held);
    const row = {
      peer_user_id: peerUserId,
      peer_device_id: peerDeviceId,
      sealed_state: sealSessionState(serializeAnySession(state), wrapKey),
      // Rewritten with the state, every save: the mark a drop of this session
      // for its device's removal keeps must name the keys the session reads under NOW.
      sealed_header_keys: sealSessionHeaderKeys(sessionHeaderKeys(state), wrapKey),
      send_highwater: state.sendHighwater,
      updated_at: nowIso,
      session_id: state.sessionId,
      handshake_id: state.handshakeId,
    };

    if (write.kind === "send") {
      await this.repo.saveSend(row, write.expected, tx);
    } else {
      if (write.kind === "receive" && write.sessionId !== state.sessionId) {
        // The state is written into the row it came from, and only that one.
        throw new RatchetSessionStoreError(
          `receive opened session ${write.sessionId} but saves ${state.sessionId}`,
        );
      }
      await this.repo.saveReceived(
        row,
        write.kind === "handshake" ? "new" : { sessionId: write.sessionId, version: write.version },
        tx,
      );
      if (write.activate) await this.repo.activate(peerUserId, peerDeviceId, state.sessionId, tx);
    }
    for (const answered of handshakes) {
      await this.repo.recordHandshake(
        {
          spkId: answered.spkId,
          sessionId: answered.sessionId,
          handshakeId: answered.handshakeId,
          peerUserId,
          peerDeviceId,
          answeredAt: nowIso,
        },
        tx,
      );
    }
    // THE FLOOR RISES WITH THE CONFIRMATION, in this transaction:
    // the receive that checked the responder's proof (initiator) or saw the
    // initiator turn (responder) leaves a state that neither expects nor owes a
    // confirmation. A send never confirms anything. Suite 1 is every pair's floor
    // already, so only a session above it writes.
    // MUTATION: the raise dropped — a pair that confirmed suite 2 takes a served
    // suite-1-only prekey and goes back (the downgrade the floor exists to stop).
    if (write.kind !== "send" && state.suite > LOWEST_SUITE_FLOOR && sessionConfirmed(state)) {
      await this.floors.raise(
        { userId: peerUserId, deviceId: peerDeviceId },
        state.suite,
        nowIso,
        tx,
      );
    }
    if (handshakes.length > 0) tx.emit("ratchet_session_established", { userId: peerUserId });
    if (write.kind === "handshake" && handshakes.length > 0 && this.onHandshakeAnswered) {
      await this.onHandshakeAnswered(tx, { peerUserId, peerDeviceId, sessionId: state.sessionId });
    }

    return {
      raise: () =>
        raiseSendHighwater(
          this.rootId,
          peerUserId,
          peerDeviceId,
          state.sessionId,
          state.sendHighwater,
        ),
    };
  }
}

/** What a batch holding the wrap key opens and saves sessions through (`holding`). */
export type HeldSessionStore = Pick<
  RatchetSessionStore,
  | "floors"
  | "pqReserve"
  | "sessionsForPeer"
  | "holdsSession"
  | "handshakeAnswered"
  | "sessionForHandshake"
  | "answeredHandshake"
  | "senderPurged"
  | "loadSession"
  | "loadVersioned"
  | "revokedSessionDevice"
  | "forget"
  | "sealInto"
>;

/**
 * A session both sides are known to hold: it waits for no proof, owes
 * none, and carries no handshake. What raises the pair's floor.
 */
export function sessionConfirmed(state: AnySessionState): boolean {
  return !state.expectConfirmation && !state.sendConfirmation && !state.pendingHandshake;
}
