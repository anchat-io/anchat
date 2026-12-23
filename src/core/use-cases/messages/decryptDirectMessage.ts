/**
 * Open the one envelope in a direct message that is addressed to this device.
 *
 * The mirror of `encryptDirectMessage`, and the asymmetric half of the cutover:
 * a sender chooses its recipients, but a receiver is handed an envelope by the
 * gateway and has to decide, before touching any state, whether it is real.
 *
 * TWO KINDS, AND THE SECOND IS WHERE THE SESSION IS BORN
 *
 * A RATCHET envelope belongs to a session we already have. A HANDSHAKE envelope
 * carries the handshake header sealed to this device's credential keys in
 * front of a ratchet message — on every message the initiator sends until we
 * answer. The header is routed first: to the session it already
 * produced, if this device holds it, with no prekey looked up; otherwise it is
 * run, which derives `RK₀`, and the ratchet message is read under the result.
 * A session that results is BUILT HERE and handed back, because it must be
 * stored in the same transaction as the message it carried.
 *
 * NOTHING IS COMMITTED BEFORE THE MESSAGE AUTHENTICATES
 *
 * Every failure on this path returns a reason and leaves the caller with
 * nothing to save: no session row, no consumed prekey, no message. A receiver
 * that wrote state first would let anyone who can post an envelope move this
 * device's ratchet — which is a denial-of-service against the conversation,
 * delivered by the party the design already distrusts.
 *
 * THE ONE-TIME PREKEY IS CONSUMED BY THE CALLER, NOT HERE
 *
 * Deleting it is what makes the handshake forward-secret, and it has to
 * happen in the same transaction that stores the session — a delete that
 * commits without the session would strand a message we could no longer read,
 * and a session that commits without the delete leaves a key on disk that the
 * protocol says is spent. So the id comes back and the caller does both at once.
 */

import type { DevicePrekeySecretRepository } from "@/data/repositories/DevicePrekeySecretRepository";
import type { DepositStanding } from "@/data/repositories/depositStanding";
import type { OpenedSession, SessionReader } from "@/data/crypto/v2/sessionBatch";
import type { AnsweredHandshake } from "@/data/crypto/v2/ratchetSessionStore";
import { openDeviceIdentitySecret, openPrekeySecret } from "@/data/crypto/v2/secretStore";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import {
  decryptSession,
  recognisesSessionHeader,
  sessionFromAnyHandshake,
  type AnySessionState,
  type SessionDecryptResult,
} from "@/data/crypto/v2/sessionOps";
import { initialHeaderKeys } from "@/data/crypto/v2/ratchetHeader";
import { HandshakeSealError, openHandshake } from "@/data/crypto/v2/bootstrapEnvelope";
import { HandshakeHeaderError, parseHandshakeOffer } from "@/data/crypto/v2/pqxdhWire";
import { CredentialWireError } from "@/data/crypto/v2/credentialWire";
import {
  ACCEPTED_SESSION_SUITE_BITS,
  MissingSessionSuitesError,
  requireSessionSuites,
  suiteRefusalVerdict,
  UnsupportedSessionSuitesError,
} from "@/data/crypto/v2/cipherSuite";
import type {
  ReadOnlySuiteFloors,
  SuiteFloorReader,
} from "@/data/repositories/SuiteFloorRepository";
import { notePqTransition } from "@/core/use-cases/session/pqReplacement";
import { handshakeSuiteRefusalDetail } from "@/core/use-cases/messages/retryClass";
import type { SignedDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import type { ReadVia } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import {
  confirmationSealKey,
  DegenerateAgreementError,
  HandshakeOfferError,
  HandshakeSuiteRefusedError,
  keyConfirmation,
  keyConfirmationMatches,
  openConfirmation,
  respondToHandshake,
  type HandshakeOffer,
  type PqxdhDomain,
  type ResponderKeys,
} from "@/data/crypto/v2/pqxdh";
import {
  decodeConfirmEnvelope,
  decodeHandshakeEnvelope,
  decodeRatchetEnvelope,
  envelopeKind,
  ENVELOPE_CONFIRM,
  ENVELOPE_HANDSHAKE,
} from "@/data/crypto/v2/directEnvelope";
import { x25519PublicKey } from "@/data/crypto/core";

/**
 * What opening one envelope needs to know about where it came from. (The v5
 * fan-out payload that wrapped many envelopes is gone: every
 * envelope arrives alone — a deposit, a device mail, a call frame's own.)
 */
interface EnvelopeOrigin {
  senderUserId: string;
  nowMs: number;
  /**
   * How the sender's trust is read (`ReadVia`): the caller's transaction when
   * this runs inside one, "fresh" when it runs after a refresh meant to change
   * the answer. Required — the wrong default here is either a deadlock or a
   * genuine first message refused for good on a stale read.
   */
  via: ReadVia;
}

/**
 * What this device concludes about the device that started a handshake.
 *
 * THREE ANSWERS, NOT TWO. "Not proven" splits into a sender this device cannot
 * judge YET — no pinned key for the account, or a device newer than the roster
 * held for it — and one it has judged and refused. The first is the ordinary
 * shape of a contact's new phone and must heal on its own once the roster is
 * refreshed; the second is a forgery or a revoked device and must never heal.
 * One boolean for both would either drop a friend's first message or retry a
 * forgery forever.
 */
export type InitiatorVerdict =
  | { ok: true }
  /** Cannot be judged yet — nothing held for the account, or a roster that predates the device. */
  | { ok: false; verdict: "unverified"; reason: string }
  /**
   * A genuine account signature on a device the account's roster still does
   * not list after a refresh. NOT a forgery, and not the same fact as one: a
   * later roster may list it, so whatever it sent is kept and never discarded.
   */
  | { ok: false; verdict: "unlisted"; reason: string }
  /** Judged and refused: a signature that fails, a revoked or expired device. */
  | { ok: false; verdict: "refused"; reason: string };

interface DecryptDirectMessageDepsBase {
  /**
   * Is this credential one the sender's account signed and its roster admits? Judged against a key the gateway did not just hand over:
   * the pinned one for a peer, the seed-derived one for ourselves.
   *
   * Required. A reader that could leave it out would be a reader that accepts
   * whatever identity key a header names, which is what this replaced.
   */
  authenticateInitiator: (
    credential: SignedDeviceCredential,
    via: ReadVia,
  ) => Promise<InitiatorVerdict>;
  /**
   * Does the account still list this device? Asked of the
   * device an established session belongs to, on every message it opens.
   * Required, for the same reason as the check above.
   */
  judgeSendingDevice: (
    userId: string,
    deviceId: string,
    via: ReadVia,
    /** A deposit's transaction's facts read once (`DepositStanding`): its sender's roster. */
    standing?: DepositStanding,
  ) => Promise<InitiatorVerdict>;
  prekeySecrets: Pick<
    DevicePrekeySecretRepository,
    "findOne" | "findIdentity" | "openableSignedPrekey"
  >;
  /** This device's roster id — which envelope in the fan-out is ours. */
  selfDeviceId: string;
  wrapKey: Uint8Array;
  installSalt: Uint8Array;
  /**
   * Which handshakes this reader answers: "msg" for messages and every
   * key handed over on them, "call" for the per-call sessions of a call. A
   * first message is derived under this label and may name only a one-time
   * prekey from this pool, so neither kind can be opened as the other.
   */
  domain: PqxdhDomain;
}

/**
 * The message domain judges a handshake against the pair's suite floor, read through the session store it already holds (`floors`), and raises
 * it with a confirmation. The call domain's sessions live in memory for one call
 * (`CallSessionStore`) and raise nothing: a call handshake is judged against the
 * floor the pair's message sessions reached, read-only (`callFloors`), so a call
 * cannot run a pair below it.
 */
export type DecryptDirectMessageDeps = DecryptDirectMessageDepsBase &
  (
    | {
        domain: "msg";
        /** A store, or a `SessionBatch` over one when several opens commit together. */
        sessions: SessionReader & { floors: Pick<SuiteFloorReader, "floorOf"> };
      }
    | { domain: "call"; sessions: SessionReader; callFloors: ReadOnlySuiteFloors }
  );

export type DecryptDirectFailure =
  /** The fan-out carries no envelope for this device. */
  | "not-addressed-to-this-device"
  /**
   * The envelope opened, and its body is bound to another message, version,
   * conversation or sender than the one it was delivered as — or it
   * is not a message body at all. Tamper: the reader of the body names it, and
   * nothing the open produced is committed, so the message the envelope was
   * taken from can still open where it belongs.
   */
  | "bound-field-mismatch"
  /** The payload is not a readable v2 fan-out. */
  | "malformed"
  /**
   * A ratchet envelope that no session this device holds recognises — none at
   * all with that account, or none whose header keys open it.
   *
   * NOT a refusal, and never folded into one. The ordinary cause is a device
   * whose handshake this device has not taken in yet: its first message is
   * waiting for the sender to be judged, or is still on its way, and
   * everything it sent after rides the session that handshake creates. So the
   * row waits and is opened again when a session with that sender lands. It
   * shared a name with "a session recognised it and refused it" once, and that
   * made a new phone's second message a permanent loss.
   */
  | "no-session"
  /** The outer seal, the handshake, or the body failed to authenticate. */
  | "bad-envelope"
  /** The handshake names a prekey this device no longer holds. */
  | "prekey-gone"
  /**
   * The handshake names a signed prekey this device still holds, but whose
   * successor was accepted more than the grace ago. Its own name
   * apart from `prekey-gone`: the sender chose a bundle that had been retired,
   * and only a fresh fetch repairs it. A retry request asks for one only for a message this
   * device holds a row of; a refused handshake deposit left none, and is said by
   * name instead (`unasked_handshake_refusal`).
   */
  | "prekey-retired"
  /**
   * The handshake was answered here, and the session it produced has since
   * been evicted by the retained-session bounds (migration 0112). An
   * honest message, not a replay: its session is what this device let go, and
   * only the sender can start a new one (the retry request's session class).
   */
  | "session-evicted"
  /**
   * The handshake routes to a session this device holds, and that session's
   * row cannot be read (a shape this build does not read; logged as
   * `ratchetSession.unreadable_state`). A local fault, named apart from a
   * replay so nothing that acts on a replay — a key share acknowledged away —
   * acts on it.
   */
  | "session-unreadable"
  /**
   * The sender is an account this device purged (it vanished): its
   * sessions, chains and messages were deleted with it. Refused before anything
   * is parsed or derived, so no one-time prekey is spent and no session is made. Permanent: a vanish is terminal.
   */
  | "sender-purged"
  /**
   * A session recognised it and refused it — replayed, out of bounds, a body
   * that did not authenticate, a header speaking for another device, or a
   * header that opened and does not parse (`detail: header-malformed`).
   */
  | "ratchet-refused"
  /**
   * The first message's sender cannot be judged yet. RETRYABLE: the
   * row waits, the sender's roster is refreshed, and it is opened again.
   */
  | "initiator-unverified"
  /**
   * The sending device carries a genuine account signature but is not on the
   * account's roster even after a refresh. Kept, never acknowledged away: a
   * later roster may list it.
   */
  | "initiator-unlisted"
  /**
   * The first message's sender was judged and refused: its credential does not
   * carry the key the handshake used, names another account, or is not one its
   * account admits. Nothing is derived and nothing will change that.
   */
  | "initiator-refused"
  /**
   * The sending device is one its account has REVOKED, as the roster this
   * device holds says when the message is opened. Its own name
   * apart from `initiator-refused`: that is a forgery or an altered envelope,
   * this is a genuine message from a device the owner removed — possibly after
   * it sent. A message is judged by its sender device's standing at open time, so nothing will change the verdict here, and nothing about
   * the keys is wrong. Raised for a first message and for one on an established
   * session alike.
   */
  | "sender-device-revoked"
  /**
   * A first message this device has already answered, delivered again (migration 0064). Only possible for a handshake that used no one-time
   * prekey — a spent one-time prekey refuses its replay as `prekey-gone`.
   * Permanent: answering it again would put the live session back to its
   * starting state, making every message since openable a second time.
   */
  | "handshake-replayed"
  /**
   * The responder did not prove it reached the same root.
   *
   * Distinct from every other failure on purpose: this one is ATTRIBUTABLE,
   * and only ever to the session whose own header keys open the envelope —
   * its reply, arriving without a valid proof (a stripped or forged
   * confirmation). The defined answer is a re-handshake, never a retry of the
   * same session.
   *
   * A responder that derived a DIFFERENT root — a tampered ML-KEM ciphertext —
   * never gets this far: it cannot open the handshake's body, which is sealed
   * under the root, so it stores nothing and never replies on that session.
   * Its next message to us is a handshake of its own, which becomes the
   * active session beside the one waiting here. So that case does not
   * need blame to be recovered,
   * and an envelope no session recognises is `no-session`, not this.
   */
  | "key-confirmation-failed";

export type DecryptDirectMessageResult =
  | {
      ok: true;
      /** Labelled (`boundPlaintext`): the reader of each purpose checks its own label. */
      plaintext: Uint8Array;
      /** Which of the sender's devices wrote it — the authenticated answer. */
      senderDeviceId: string;
      /**
       * The suite of the session that opened it ("a mixed pair"): what the
       * body's own suite is compared with by its reader.
       */
      suite: number;
      /**
       * This open checked the key-confirmation proof a session of ours was waiting for —
       * the responder answered. What a device's mail must show to be
       * taken as a confirmation.
       */
      confirmed: boolean;
      /**
       * Save in the same transaction as the message row, and make it the
       * session this device answers that device on. `target` says
       * which: the stored session that opened it, as read (0061), or a new
       * one this envelope's handshake created. `handshakes` is the handshake
       * that CREATED the session, when this open did — none on a ratchet open.
       * Saved with it: the handshake is recorded as answered (a replay is
       * refused), and whatever that device wrote after it, which this device
       * could not place, is tried again (`no-session`).
       */
      session: OpenedSession & { handshakes: AnsweredHandshake[] };
      /** A consumed one-time prekey to delete in that same transaction. */
      consumedOneTimePrekeyId: string | null;
      /**
       * The credential a HANDSHAKE carried, judged in this very open by `authenticateInitiator`
       * against the roster this device holds (absent on a ratchet open): what the device stands
       * under, by the one credential rule (a full recovery's new device is judged
       * from a carried roster before any door of its account can be read).
       */
      initiatorCredential?: SignedDeviceCredential;
    }
  | {
      ok: false;
      reason: DecryptDirectFailure;
      detail?: string;
      /**
       * The ONE session that must be dropped for the key-confirmation recovery to happen.
       * Set only for `key-confirmation-failed`: that is the one failure whose
       * defined answer is a re-handshake rather than a retry. The device's
       * other sessions did not fail and are kept.
       */
      forgetSession?: { deviceId: string; sessionId: string };
      /**
       * `ratchet-refused` only: did the
       * message's body open before the session refused it — was it the peer's
       * authenticated word? Said in the log (`attributable`); no refusal is
       * counted, and none replaces a session. Absent on every
       * other failure.
       */
      authenticated?: boolean;
    };

/**
 * Open ONE envelope, without the fan-out around it.
 *
 * Exported because a sender-key distribution is a single envelope
 * addressed to one device rather than a message fanned out to many — and it
 * must come through exactly this path, not a copy of it. Everything a
 * distribution depends on lives here: the key confirmation, the
 * post-auth commit, and the authenticated sender device id its own identity check
 * compares against. A second opener would be a second place for one of those
 * to be forgotten.
 */
export async function openDirectEnvelope(
  envelope: Uint8Array,
  input: EnvelopeOrigin,
  deps: DecryptDirectMessageDeps,
): Promise<DecryptDirectMessageResult> {
  // First, before the envelope is read at all: opening a handshake derives a
  // session and spends the prekey it names, and a purge deleted every session
  // with this account. Logged without ids — an account erased from
  // this device is not the log's to keep.
  if (await deps.sessions.senderPurged(input.senderUserId, input.via)) {
    logger.warn("ratchetSession.open_refused_sender_purged");
    return { ok: false, reason: "sender-purged" };
  }
  let kind;
  try {
    kind = envelopeKind(envelope);
  } catch (err) {
    return { ok: false, reason: "malformed", detail: message(err) };
  }
  return kind === ENVELOPE_HANDSHAKE
    ? openHandshakeEnvelope(envelope, input, deps)
    : openRatchet(envelope, input, deps, kind === ENVELOPE_CONFIRM);
}

async function openRatchet(
  envelope: Uint8Array,
  input: EnvelopeOrigin,
  deps: DecryptDirectMessageDeps,
  carriesConfirmation: boolean,
): Promise<DecryptDirectMessageResult> {
  let framed;
  let sealedConfirmation: Uint8Array | null = null;
  try {
    if (carriesConfirmation) {
      const parts = decodeConfirmEnvelope(envelope);
      sealedConfirmation = parts.sealedConfirmation;
      framed = decodeRatchetEnvelope(parts.ratchetEnvelope);
    } else {
      framed = decodeRatchetEnvelope(envelope);
    }
  } catch (err) {
    return { ok: false, reason: "malformed", detail: message(err) };
  }

  // A ratchet envelope does not say which of the sender's devices wrote it —
  // that is inside the encrypted header — so every session we hold with
  // this peer is a candidate and the header keys decide.
  //
  // WHICH SESSION AN ENVELOPE BELONGS TO IS DECIDED BEFORE ANY SESSION IS
  // BLAMED. The key-confirmation check used to run on whichever candidate came first, so
  // with two sessions for one account — a contact's two phones, or our own
  // other device next to a contact's — a message from the second failed the
  // first's confirmation and the first, perfectly healthy, was deleted. A
  // session that is waiting for a proof this envelope does not satisfy is
  // simply not the one it belongs to.
  //
  // AND A SESSION IS BLAMED ONLY FOR ITS OWN ENVELOPE. A waiting session whose
  // proof this envelope does not satisfy is asked one more question: do its
  // header keys open it? If they do, the envelope is the reply it was waiting
  // for, without a valid proof — the attributable confirmation failure. If they do not,
  // it was written by some other device (a contact's new phone, whose handshake
  // this device has not taken in yet) and says nothing about this session.
  // Counting sessions was the previous answer, and one waiting session next to
  // a new phone's second message was enough to delete a healthy session.
  //
  // EVERY SESSION, NOT ONLY THE ACTIVE ONE. A device keeps the sessions
  // it moved on from, because what the peer sealed under them is still in
  // flight — two devices that start sessions with each other at once each
  // write under their own while holding the other's. The active ones come
  // first; the header keys decide.
  const rows = await deps.sessions.sessionsForPeer(input.senderUserId, input.via);
  for (const ref of rows) {
    const peerDeviceId = ref.deviceId;
    const loaded = await deps.sessions.loadSession(
      input.senderUserId,
      peerDeviceId,
      ref.sessionId,
      input.via,
    );
    if (!loaded) continue;
    const { state } = loaded;
    const awaitingProof = Boolean(state.expectConfirmation && state.confirmationSeal);
    if (awaitingProof && !proofMatches(sealedConfirmation, state)) {
      const recognised = recognisesSessionHeader(state, framed);
      if (recognised === "not-ours") continue;
      // The session's own envelope whose header does not parse: refused by
      // name, and the session KEPT — not the attributable proof failure.
      // MUTATION: treated as "ours" — `key-confirmation-failed` and `forgetSession`.
      if (recognised === "ours-malformed") {
        return {
          ok: false,
          reason: "ratchet-refused",
          detail: "header-malformed",
          authenticated: false,
        };
      }
      return {
        ok: false,
        reason: "key-confirmation-failed",
        detail: sealedConfirmation
          ? "the responder derived a different root"
          : `a reply carried no confirmation while one is expected (session ${peerDeviceId})`,
        forgetSession: { deviceId: peerDeviceId, sessionId: ref.sessionId },
      };
    }

    // By the session's own ratchet (`sessionOps`), whichever suite it runs under.
    const opened = decryptSession(state, framed, input.nowMs);
    if (!opened.ok) {
      // `unknown-header`: not this session's envelope — try the next. Any
      // other refusal came from the session that DID recognise it, and trying
      // another would turn a precise answer into a vague one — a header that
      // opened and does not parse (`header-malformed`) included: refused, with
      // no `forgetSession`.
      if (opened.reason === "unknown-header") continue;
      return sessionRefused(opened);
    }
    notePqTransition(state, opened.state, { userId: input.senderUserId, deviceId: peerDeviceId });
    return openedFromSession(opened, peerDeviceId, loaded.version, awaitingProof, input, deps);
  }
  // NO HELD SESSION RECOGNISED IT: was it written on a session dropped because its device
  // left the account's verified roster? A ratchet envelope names no device, so
  // a message the removed device sealed before its removal, read after the roster's drop,
  // used to read as "no session" — and waited `awaiting-session` for a session that never
  // comes. The drop kept the session's header keys alone (`revoked_session_marks`): they
  // recognise the envelope and cannot open its body. The device is judged as an
  // established session's is (`judgeSendingDevice`), so a roster that revoked it answers
  // `sender-device-revoked`, the handshake path's verdict, final and acknowledged.
  // MUTATION: the mark not asked — the message waits "awaiting-session" until it expires.
  const revoked = await deps.sessions.revokedSessionDevice(
    input.senderUserId,
    framed,
    input.nowMs,
    input.via,
  );
  if (revoked) {
    const standing = await deps.judgeSendingDevice(input.senderUserId, revoked.deviceId, input.via);
    if (!standing.ok) return refusedSender(revoked.deviceId, standing);
    // A revoked id never stands again, and a device the roster still lists
    // never has its sessions dropped: a listed device behind a mark is a contradiction
    // in this device's own records, thrown so it is seen, never opened or waited on.
    throw new Error(
      `envelope recognised by the mark of session ${revoked.sessionId}, dropped with device ` +
        `${revoked.deviceId}, which its account's roster lists`,
    );
  }
  return {
    ok: false,
    reason: "no-session",
    detail:
      rows.length === 0
        ? "no session with that account"
        : `none of ${rows.length} sessions recognised it`,
  };
}

/** Did this envelope carry the proof THIS waiting session expects? */
function proofMatches(sealedConfirmation: Uint8Array | null, state: AnySessionState): boolean {
  if (!sealedConfirmation || !state.confirmationSeal || !state.expectConfirmation) return false;
  const mac = openConfirmation(sealedConfirmation, state.confirmationSeal);
  return Boolean(mac && keyConfirmationMatches(mac, state.expectConfirmation));
}

/**
 * The session opened it. Two things are checked before it counts:
 *
 * - The device is the SESSION'S device. The header names one too, written by
 *   the sender; a header naming a sibling is a device of one account speaking
 *   for another.
 * - The device is still one its account lists. A session
 *   with a device its account has since removed can outlive the removal — a
 *   send that loaded it before the roster moved writes it back — and a session
 *   is not a licence the account cannot withdraw.
 */
async function openedFromSession(
  opened: Extract<SessionDecryptResult, { ok: true }>,
  peerDeviceId: string,
  version: number,
  awaitingProof: boolean,
  input: EnvelopeOrigin,
  deps: DecryptDirectMessageDeps,
): Promise<DecryptDirectMessageResult> {
  if (opened.senderDeviceId !== peerDeviceId) {
    return {
      ok: false,
      reason: "ratchet-refused",
      detail: `header names ${opened.senderDeviceId}, session is ${peerDeviceId}`,
      // The body opened under the session's keys: the peer's own words.
      authenticated: true,
    };
  }
  const standing = await deps.judgeSendingDevice(input.senderUserId, peerDeviceId, input.via);
  if (!standing.ok) return refusedSender(peerDeviceId, standing);
  return {
    ok: true,
    plaintext: opened.plaintext,
    senderDeviceId: peerDeviceId,
    suite: opened.state.suite,
    confirmed: awaitingProof,
    session: {
      peerUserId: input.senderUserId,
      peerDeviceId,
      state: settleConfirmation(opened.state, awaitingProof, opened.turned),
      // Loaded outside any transaction on some paths (a pull, a reopen): the
      // save must find the row as it was read (migration 0061).
      target: { kind: "receive", version },
      handshakes: [],
    },
    consumedOneTimePrekeyId: null,
  };
}

/**
 * What key confirmation leaves in the session after a message opened on it.
 *
 * - Initiator: the proof was checked here, so it is no longer expected.
 * - Responder: the confirmation it owes rides on every message it sends until
 *   the initiator is seen to have read one — a message on a chain the
 *   initiator turned to, which it starts only after taking in ours, and takes
 *   in only with the proof. A responder that reads before it answers keeps
 *   both fields: the initiator has not read anything yet.
 */
function settleConfirmation(
  state: AnySessionState,
  proofChecked: boolean,
  peerTurned: boolean,
): AnySessionState {
  // The proof checked: the responder answered, so nothing is carried any more.
  if (proofChecked) {
    return { ...state, expectConfirmation: null, confirmationSeal: null, pendingHandshake: null };
  }
  if (peerTurned && state.sendConfirmation) {
    return { ...state, sendConfirmation: null, confirmationSeal: null };
  }
  return state;
}

async function openHandshakeEnvelope(
  envelope: Uint8Array,
  input: EnvelopeOrigin,
  deps: DecryptDirectMessageDeps,
): Promise<DecryptDirectMessageResult> {
  let parts;
  let framed;
  try {
    parts = decodeHandshakeEnvelope(envelope);
    framed = decodeRatchetEnvelope(parts.ratchetEnvelope);
  } catch (err) {
    return { ok: false, reason: "malformed", detail: message(err) };
  }

  const identityRow = await deps.prekeySecrets.findIdentity();
  if (!identityRow) {
    return { ok: false, reason: "prekey-gone", detail: "this device has no identity row" };
  }
  const identity = openDeviceIdentitySecret(identityRow.sealed_secret, deps.wrapKey);
  const identityMlkem = MlKem.keygenFromSeed(identity.mlkemSeed);

  let opened;
  try {
    opened = openHandshake(parts.sealedHandshake, {
      x25519SecretKey: identity.x25519Priv,
      mlkemSecretKey: identityMlkem.secretKey,
    });
  } catch (err) {
    // Only what the sender's bytes can cause, by name: a seal that
    // does not open or parse, a header or credential inside it that does not,
    // a suite declared against another. Anything else is this device's fault
    // and throws as it came.
    if (!isEnvelopeFault(err)) throw err;
    return { ok: false, reason: "bad-envelope", detail: message(err) };
  }
  const credential = opened.senderCredential;
  if (credential.userId !== input.senderUserId) {
    return {
      ok: false,
      reason: "initiator-refused",
      detail: `credential names ${credential.userId}, message is from ${input.senderUserId}`,
    };
  }

  // ROUTED BY THE HANDSHAKE, BEFORE ANY PREKEY. This device holds the
  // session this handshake produced: the message is that session's, read like
  // any ratchet message. The one-time prekey the first message spent is gone,
  // and a second message carrying the same handshake must not need it.
  const routed = await deps.sessions.sessionForHandshake(
    input.senderUserId,
    credential.deviceId,
    opened.handshakeId,
    input.via,
  );
  if (routed) {
    const loaded = await deps.sessions.loadSession(
      input.senderUserId,
      credential.deviceId,
      routed,
      input.via,
    );
    // MUTATION: falling through — the answer record makes it a "replay", and
    // a key share is acknowledged away for a row that could not be read.
    if (!loaded) {
      return {
        ok: false,
        reason: "session-unreadable",
        detail: `the session handshake ${opened.handshakeId.slice(0, 16)} made cannot be read`,
      };
    }
    // Only a session this device ANSWERED is routed to. One this device
    // started is waiting for the responder's key-confirmation proof, and a message that
    // skipped `openRatchet` would skip that check.
    if (loaded.state.expectConfirmation || loaded.state.pendingHandshake) {
      return {
        ok: false,
        reason: "bad-envelope",
        detail: "a handshake routed to a session this device started",
      };
    }
    const result = decryptSession(loaded.state, framed, input.nowMs);
    if (!result.ok) return sessionRefused(result);
    notePqTransition(loaded.state, result.state, {
      userId: input.senderUserId,
      deviceId: credential.deviceId,
    });
    return openedFromSession(result, credential.deviceId, loaded.version, false, input, deps);
  }

  let offer;
  try {
    offer = parseHandshakeOffer(opened.headerBytes);
  } catch (err) {
    if (!isEnvelopeFault(err)) throw err;
    return { ok: false, reason: "bad-envelope", detail: message(err) };
  }

  // WHO SENT THIS, proven before anything is derived from it — and
  // before the answer to "did we take this handshake already", so a device its
  // account has removed is named as refused, not as a lost session.
  const initiator = await judgeInitiator(credential, offer, input, deps);
  if (initiator) return initiator;

  // ANSWERED, AND ITS SESSION IS GONE. Two facts, two names: the session was
  // evicted here (the retained-session bounds let it go) — an honest message
  // the sender must start over for — or the handshake is being replayed.
  const answered = await deps.sessions.answeredHandshake(opened.handshakeId, input.via);
  if (answered) {
    return answered.evicted
      ? {
          ok: false,
          reason: "session-evicted",
          detail: `the session handshake ${opened.handshakeId.slice(0, 16)} produced was evicted`,
        }
      : {
          ok: false,
          reason: "handshake-replayed",
          detail: `handshake ${opened.handshakeId.slice(0, 16)} was answered and is not held`,
        };
  }

  // The offer names the prekeys it used. Looking them up is storage's job: an id we no longer hold is a handshake against a key retired past
  // its grace window, which is a real, nameable outcome and not a
  // decryption failure.
  const opening = await deps.prekeySecrets.openableSignedPrekey(deps.selfDeviceId, offer.spkId);
  if (opening.kind === "gone") {
    return { ok: false, reason: "prekey-gone", detail: `signed prekey ${offer.spkId}` };
  }
  if (opening.kind === "retired") {
    return {
      ok: false,
      reason: "prekey-retired",
      detail: `signed prekey ${offer.spkId} was retired at ${opening.retiredAt}`,
    };
  }
  // THE SET OF THE PREKEY THE HANDSHAKE NAMES: what the initiator
  // was served and a suite-2 transcript binds — not the set this build accepts
  // now, which a rotation pending after an update may already differ from. A
  // pair drawn before the set was stored names none (migration 0292): refused as
  // `prekey-retired`; only the sender's fresh fetch serves a pair that does.
  let responderSuites: number;
  try {
    responderSuites = requireSessionSuites(
      opening.row.session_suites ?? undefined,
      `signed prekey ${offer.spkId}`,
    );
  } catch (err) {
    if (!(
      err instanceof MissingSessionSuitesError || err instanceof UnsupportedSessionSuitesError
    )) {
      throw err;
    }
    return { ok: false, reason: "prekey-retired", detail: message(err) };
  }
  // The floor this device holds for the initiator's device: the
  // message domain's through its store, a call's read-only.
  // MUTATION: a call judged against suite 1 — a suite-1 call handshake from a
  // device whose pair reached suite 2 is answered.
  const initiatorDevice = { userId: input.senderUserId, deviceId: credential.deviceId };
  const floor =
    deps.domain === "msg"
      ? await deps.sessions.floors.floorOf(initiatorDevice, input.via)
      : await deps.callFloors.floorOf(initiatorDevice, input.via);

  const spk = openPrekeySecret(opening.row.sealed_secret, deps.wrapKey);
  const spkMlkem = MlKem.keygenFromSeed(spk.mlkemSeed);

  let opk: ResponderKeys["oneTimePrekey"];
  if (offer.opkId) {
    const opkRow = await deps.prekeySecrets.findOne(deps.selfDeviceId, "opk", offer.opkId);
    if (!opkRow) {
      // Either it was already spent — a replayed first message — or it aged
      // out. Both mean this envelope cannot be answered, and neither is a
      // reason to derive a session without the leg it claimed to use.
      return { ok: false, reason: "prekey-gone", detail: `one-time prekey ${offer.opkId}` };
    }
    if (opkRow.pool !== deps.domain) {
      // The pools are separate so that one kind of handshake cannot drain the
      // other's. A first message naming a key from the other pool was
      // not drawn from what this reader serves, and answering it would spend
      // that key for a purpose it was not published for.
      return {
        ok: false,
        reason: "bad-envelope",
        detail: `one-time prekey ${offer.opkId} is from the ${String(opkRow.pool)} pool, not ${deps.domain}`,
      };
    }
    const secret = openPrekeySecret(opkRow.sealed_secret, deps.wrapKey);
    const opkMlkem = MlKem.keygenFromSeed(secret.mlkemSeed);
    opk = {
      x25519Secret: secret.x25519Priv,
      x25519Pub: x25519PublicKey(secret.x25519Priv),
      mlkemSecret: opkMlkem.secretKey,
      mlkemPub: opkMlkem.publicKey,
    };
  }

  const responder: ResponderKeys = {
    identitySecret: identity.x25519Priv,
    identityPub: x25519PublicKey(identity.x25519Priv),
    signedPrekeySecret: spk.x25519Priv,
    signedPrekeyPub: x25519PublicKey(spk.x25519Priv),
    signedPrekeyMlkemSecret: spkMlkem.secretKey,
    signedPrekeyMlkemPub: spkMlkem.publicKey,
    oneTimePrekey: opk,
  };

  let answer;
  try {
    // The responder's three checks, before anything is derived:
    // the suite in this build's CURRENT accepted set, the highest the
    // initiator's set and the named prekey's set share, and not below the floor
    // held for the initiator's device.
    // MUTATION: `floor: 1` — a suite-1 handshake from a device whose pair reached
    // suite 2 is answered (the downgrade the floor exists to refuse).
    answer = respondToHandshake(offer, responder, deps.domain, {
      accepted: ACCEPTED_SESSION_SUITE_BITS,
      floor,
      responderSuites,
    });
  } catch (err) {
    // Named only: the suite refused, an offer no honest initiator
    // writes, a degenerate key. Anything else throws as it came.
    if (!(
      err instanceof HandshakeSuiteRefusedError ||
      err instanceof HandshakeOfferError ||
      err instanceof DegenerateAgreementError ||
      isEnvelopeFault(err)
    )) {
      throw err;
    }
    return {
      ok: false,
      reason: "bad-envelope",
      // A suite refusal is refused by its name; on the deposit plane
      // nothing asks the sender to fetch again, so the name is what is said.
      detail:
        err instanceof HandshakeSuiteRefusedError
          ? handshakeSuiteRefusalDetail(err.reason)
          : message(err),
    };
  }

  // Our signed prekey IS our first ratchet key, which is what let the
  // sender encapsulate to us on turn 1 (suite 1) or turn on it (suite 2). The
  // pair has to be reconstructed here rather than generated, or the ratchet
  // would start from a key the sender never saw.
  const headerKeys = initialHeaderKeys(answer.rootKey);
  const common = {
    rootKey: answer.rootKey,
    sendHeaderKey: headerKeys.responderToInitiator,
    receiveHeaderKey: headerKeys.initiatorToResponder,
    senderDeviceId: deps.selfDeviceId,
    installSalt: deps.installSalt,
    // Owed to the initiator, on every message until it is seen to have
    // read one (settleConfirmation). Recomputed here rather than read from
    // `answer` so the MAC and the key that carries it come from the same root
    // in the same place.
    confirmationSeal: confirmationSealKey(answer.rootKey),
    sendConfirmation: keyConfirmation(answer.rootKey, answer.transcript),
    handshakeId: opened.handshakeId,
  };
  // The session of the suite the handshake ran under: suite 2's ratchet
  // keys are X25519 alone, its first peer key learned from the header.
  const fresh: AnySessionState =
    offer.suite === 2
      ? sessionFromAnyHandshake({
          suite: 2,
          role: "responder",
          ourKeys: { x25519Secret: spk.x25519Priv, x25519Public: x25519PublicKey(spk.x25519Priv) },
          peerRatchetPublic: null,
          ...common,
        })
      : sessionFromAnyHandshake({
          suite: 1,
          ourKeys: {
            x25519Secret: spk.x25519Priv,
            x25519Public: x25519PublicKey(spk.x25519Priv),
            mlkemSeed: spk.mlkemSeed,
            mlkemPublic: spkMlkem.publicKey,
          },
          // Learned from the header of the message we are about to open.
          peerKeys: null,
          ...common,
        });

  // A REPLAY IS REFUSED BEFORE IT CAN REPLACE ANYTHING — for an answer recorded
  // before handshakes had ids (migration 0112), by the root's session id, which
  // a replay reproduces and a fresh handshake cannot.
  if (await deps.sessions.handshakeAnswered(offer.spkId, fresh.sessionId, input.via)) {
    return {
      ok: false,
      reason: "handshake-replayed",
      detail: `session ${fresh.sessionId} over signed prekey ${offer.spkId}`,
    };
  }
  // The same answer when the session is simply HELD under no handshake id — one
  // stored before 0112. Left to the save, it would fail on the session already
  // there and abort the whole sync batch, on every retry. Existence only
  // (`holdsSession`): opening the row would throw on a
  // mis-anchored one and read an unparseable one as absent.
  if (
    await deps.sessions.holdsSession(
      input.senderUserId,
      credential.deviceId,
      fresh.sessionId,
      input.via,
    )
  ) {
    return {
      ok: false,
      reason: "handshake-replayed",
      detail: `session ${fresh.sessionId} is already held`,
    };
  }

  // DERIVE AND HOLD UNTIL THE TAG PASSES. The open is pure: a ratchet
  // message that does not authenticate under the derived session leaves
  // nothing to save — a tampered ML-KEM ciphertext, which derives a different
  // root, fails here, and no session is stored.
  const result = decryptSession(fresh, framed, input.nowMs);
  if (!result.ok) {
    // A header that opened and does not parse is the envelope's fault under a root this
    // device only derived: `bad-envelope`, of either suite, as a body that
    // does not open is; nothing is stored.
    const badEnvelope =
      result.reason === "unknown-header" ||
      result.reason === "bad-body" ||
      result.reason === "header-malformed";
    return {
      ok: false,
      reason: badEnvelope ? "bad-envelope" : "ratchet-refused",
      detail: `under the derived root: ${result.reason}`,
      ...(badEnvelope ? {} : { authenticated: result.authenticated }),
    };
  }
  const deviceId = credential.deviceId;
  if (result.senderDeviceId !== deviceId) {
    // The credential proved which device this is; a header naming another is
    // one device of an account speaking for its sibling.
    return {
      ok: false,
      reason: "bad-envelope",
      detail: `header names ${result.senderDeviceId}, credential is ${deviceId}`,
    };
  }
  notePqTransition(null, result.state, { userId: input.senderUserId, deviceId });
  return {
    ok: true,
    plaintext: result.plaintext,
    senderDeviceId: deviceId,
    suite: result.state.suite,
    confirmed: false,
    session: {
      peerUserId: input.senderUserId,
      peerDeviceId: deviceId,
      state: result.state,
      // A NEW session, beside whatever this device already holds with that
      // device — never over it. The session this device had may be the
      // one the peer is still sealing under: two devices that start sessions
      // with each other at once each receive the other's handshake while
      // their own messages are in flight. Replacing it is what crossed them.
      target: { kind: "handshake" },
      handshakes: [
        { spkId: offer.spkId, sessionId: result.state.sessionId, handshakeId: opened.handshakeId },
      ],
    },
    // The new session becomes the one this device sends on, so a sender key
    // sealed through the previous one is re-handed: the group send compares
    // the session each key was sealed into with the active one
    // (`owedSenderKeyDevices`), which a crash cannot forget.
    consumedOneTimePrekeyId: offer.opkId ?? null,
    initiatorCredential: credential,
  };
}

/**
 * Null when the credential proves the sender; the refusal otherwise.
 *
 * The two binding checks are local and absolute: the credential must name the
 * account the message is attributed to, and carry the exact `IK_i` the
 * handshake used — that key is what `DH2` ties the session root to, so it is
 * the key that actually authenticates the initiator, and a credential for some
 * OTHER key of the same device would prove nothing about this handshake.
 * Whether the account admits the credential is the injected judgement.
 */
async function judgeInitiator(
  credential: SignedDeviceCredential,
  offer: HandshakeOffer,
  input: EnvelopeOrigin,
  deps: DecryptDirectMessageDeps,
): Promise<Extract<DecryptDirectMessageResult, { ok: false }> | null> {
  if (credential.userId !== input.senderUserId) {
    return {
      ok: false,
      reason: "initiator-refused",
      detail: `credential names ${credential.userId}, message is from ${input.senderUserId}`,
    };
  }
  if (!bytesEqual(credential.x25519Pub, offer.initiatorIdentityPub)) {
    return {
      ok: false,
      reason: "initiator-refused",
      detail: `handshake identity key is not ${credential.deviceId}'s`,
    };
  }
  // Judged by server time, inside the authenticator.
  const verdict = await deps.authenticateInitiator(credential, input.via);
  if (verdict.ok) return null;
  return refusedSender(credential.deviceId, verdict);
}

/**
 * The reason `verifyDeviceCredential` and the sending-device judge give for a
 * device its account's roster lists as revoked: the one refusal
 * that is a verdict about the device's standing and not about the bytes.
 */
const DEVICE_REVOKED = "device-revoked";

/** One mapping from a verdict on the sending device to the reason callers act on. */
function refusedSender(
  deviceId: string,
  verdict: Extract<InitiatorVerdict, { ok: false }>,
): Extract<DecryptDirectMessageResult, { ok: false }> {
  const reason =
    verdict.verdict === "unverified"
      ? "initiator-unverified"
      : verdict.verdict === "unlisted"
        ? "initiator-unlisted"
        : verdict.reason === DEVICE_REVOKED
          ? "sender-device-revoked"
          : "initiator-refused";
  return { ok: false, reason, detail: `${deviceId}: ${verdict.reason}` };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A session's refusal, carrying whether the peer wrote it. */
function sessionRefused(
  refusal: Extract<SessionDecryptResult, { ok: false }>,
): Extract<DecryptDirectMessageResult, { ok: false }> {
  return {
    ok: false,
    reason: "ratchet-refused",
    detail: refusal.reason,
    // MUTATION: `authenticated: true` for every refusal — a stale header key
    // forges a refusal the pipeline then counts as the peer's.
    authenticated: refusal.authenticated,
  };
}

/**
 * Is this a fault of the bytes the sender wrote, by its name? A
 * seal that does not open or parse, a header or credential that does not, a
 * suite unknown, missing, swapped or of the wrong scope, a session-suite set
 * that names nothing or an unknown suite. Anything else is not the envelope's.
 */
function isEnvelopeFault(err: unknown): boolean {
  return (
    err instanceof HandshakeSealError ||
    err instanceof HandshakeHeaderError ||
    err instanceof CredentialWireError ||
    suiteRefusalVerdict(err) !== null ||
    err instanceof MissingSessionSuitesError ||
    err instanceof UnsupportedSessionSuitesError
  );
}
