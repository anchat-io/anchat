/**
 * Encrypt one direct message for every device that must receive it.
 *
 * This is the shape change v2 makes to sending. v1 encrypted once and wrapped
 * the key per USER; a ratchet exists between two DEVICES, so a DM is now N
 * independent encryptions — one per device on the peer's signed roster, plus
 * one per other device of our own so our own history follows us.
 *
 * THE ROSTER DECIDES WHO RECEIVES, NOT THE SERVER
 *
 * The target list comes from rosters the caller has already verified against
 * pinned account keys. Asking the gateway "which devices does this user have?"
 * would let it add one of its own and be handed a copy of every message —
 * the exact substitution the signed device roster exists to make detectable.
 * The protocol locks fan-out to the sender for the same reason.
 *
 * ONE DEVICE'S FAILURE IS NOT THE MESSAGE'S FAILURE
 *
 * A peer device whose bundle is revoked, expired or unverifiable is REFUSED
 * and reported, and the message still goes to the devices that verified. The
 * alternative — failing the send — hands anyone who can publish one broken
 * bundle the power to silence a conversation. What is NOT allowed is silence:
 * every refusal comes back with its reason, and a send with no recipients at
 * all throws rather than looking like it worked.
 *
 * STATE IS RETURNED, NOT SAVED
 *
 * Encrypting advances N ratchets. Those states have to land in the SAME
 * transaction as the message row and the outbox row, or a crash between them
 * either re-spends a message key or ships a message whose session was never
 * recorded. This function cannot open that transaction — it does network I/O
 * (a first message to a device fetches its prekey bundle) — so it hands the
 * states back and the caller commits them together.
 */

import type { ServerTime } from "@/infrastructure/time/ServerClock";
import type { ReadVia } from "@/infrastructure/db/types";
import type { SignedRoster } from "@/data/crypto/v2/roster";
import type { RatchetSessionStore } from "@/data/crypto/v2/ratchetSessionStore";
import type { SessionExpectation } from "@/data/repositories/ConcurrentStateWrite";
import {
  encrypt,
  sessionFromHandshake,
  type PendingHandshake,
} from "@/data/crypto/v2/ratchetSession";
import { RatchetKeyInvalidError, type RatchetKeyPair } from "@/data/crypto/v2/ratchetRoot";
import type { RatchetSessionStateS2, X25519RatchetPair } from "@/data/crypto/v2/ratchetSessionS2";
import {
  encryptSession,
  isSessionS2,
  sessionFromAnyHandshake,
  type AnySessionState,
} from "@/data/crypto/v2/sessionOps";
import {
  ACCEPTED_SESSION_SUITE_BITS,
  MissingSessionSuitesError,
  selectSessionSuite,
  sessionSuitesOf,
  UnsupportedSessionSuitesError,
} from "@/data/crypto/v2/cipherSuite";
import {
  type PeerDeviceSuiteMarks,
  type ReadOnlySuiteFloors,
  type SuiteFloorReader,
} from "@/data/repositories/SuiteFloorRepository";
import {
  pqReplacementOf,
  type PeerDevice,
  type PqReplacementVerdict,
} from "@/core/use-cases/session/pqReplacement";
import { initialHeaderKeys } from "@/data/crypto/v2/ratchetHeader";
import { sealHandshake, type OuterSealKeys } from "@/data/crypto/v2/bootstrapEnvelope";
import { handshakeSuiteOf } from "@/data/crypto/v2/pqxdhWire";
import {
  encodeConfirmEnvelope,
  encodeHandshakeEnvelope,
  encodeRatchetEnvelope,
} from "@/data/crypto/v2/directEnvelope";
import {
  confirmationSealKey,
  sealConfirmation,
  type InitiatorKeys,
  type PqxdhDomain,
} from "@/data/crypto/v2/pqxdh";
import {
  establishSession,
  type EstablishSessionFailure,
  type EstablishSessionResult,
  type PrekeyBundleSource,
  type ServedSignedPrekey,
  verifiedAdvertisement,
} from "@/core/use-cases/session/establishSession";
import { logger } from "@/infrastructure/logger";

/** One device that must receive this message, and what proves it exists. */
export interface RatchetTarget {
  userId: string;
  /** The ROSTER device id — the namespace prekeys and sessions are keyed on. */
  deviceId: string;
  /** The account key that signed the roster below, already pinned. */
  accountPublicKey: Uint8Array;
  /** That account's roster, ALREADY verified against the key above. */
  roster: SignedRoster;
}

interface EncryptDirectMessageInput {
  /**
   * Labelled (`boundPlaintext`), so no reader can take it for another purpose.
   * A function when the labelled plaintext names the suite of the session it is
   * sealed in ("a mixed pair"): called per device with that session's
   * suite — a stored session's own, or the suite a new handshake selected.
   */
  plaintext: Uint8Array | ((suite: number) => Uint8Array);
  targets: readonly RatchetTarget[];
  /**
   * The send's time on THIS DEVICE's clock — what the sessions it writes
   * record (`updated_at`, skipped-key ages) and what they are aged by. The
   * protocol's judgments (lapse, the 30-day bound) use `deps.serverTime`.
   */
  nowIso: string;
  nowMs: number;
  /**
   * Devices whose session with this one is to be REPLACED by a new handshake: the device asked again for what it could not open on the
   * session it holds — a prekey it no longer has, a session it let go. The old
   * session stays for reading what is still in flight on it.
   */
  replaceSessionsWith?: ReadonlySet<string>;
}

interface EncryptDirectMessageDepsBase {
  /**
   * Where a device with no session gets its prekey bundle: the account plane's
   * `prekeys.fetch` (`rpcPrekeyBundle`), or the bundle a contact's door served
   * (`servedPrekeyBundle`) — chosen by the caller for the plane it seals on.
   */
  prekeyBundle: PrekeyBundleSource;
  /**
   * How a session is read: "fresh" for a seal outside any transaction (the
   * write connection, past the read connection's lag); the caller's `tx` for a
   * seal inside one (a deposit's, which commits its sessions in that same
   * transaction — on the database any other way, it would wait behind it).
   */
  sessionsVia: ReadVia;
  /**
   * Which handshake a device with no session gets: "msg", or "call" for
   * the per-call sessions of a call. It picks the label the root is derived
   * under AND the one-time-prekey pool the bundle is drawn from.
   */
  domain: PqxdhDomain;
  /** This device's roster id — it travels inside every ratchet header. */
  selfDeviceId: string;
  /** This device's identity X25519 pair, for the handshake's `IK_i`. */
  selfIdentity: { secret: Uint8Array; public: Uint8Array };
  /**
   * This device's account-signed credential, encoded (`credentialWire`) — the
   * proof a first message carries of which device wrote it.
   *
   * A function, and asked for only when a handshake is actually made: every
   * send that rides an existing session has no use for it, and a device whose
   * credential is not recorded yet should fail exactly the sends that need it
   * rather than every send. Read on the connection the sessions are
   * (`sessionsVia`): a seal inside a transaction reads through it, for a read on
   * the write connection from inside it waits for that very transaction (on a
   * phone, a deposit seal stalled 30 s this way, `db.lane_stalled`).
   */
  selfCredential: (via: ReadVia) => Promise<Uint8Array>;
  installSalt: Uint8Array;
  /** Fresh ratchet keys, behind the RNG health check: suite 1's pair. */
  freshRatchetKeys: () => RatchetKeyPair;
  /** Suite 2's ratchet pair, X25519 alone, for a send on a suite-2 session. */
  freshRatchetKeysS2: () => X25519RatchetPair;
  /** A fresh ephemeral X25519 pair per handshake — `EK_i` is never reused. */
  freshEphemeralKeys: () => { secret: Uint8Array; public: Uint8Array };
  /** A fresh X25519 pair per bootstrap envelope; reuse would link them. */
  freshOuterSealKeys: () => OuterSealKeys;
  /** Server time: what a fetched bundle's device is judged lapsed against. */
  serverTime: Pick<ServerTime, "nowMs">;
  /**
   * Which signed prekey the server serves for a device now, read without
   * spending one of its one-time prekeys — the evidence that an
   * unanswered session rests on a key the responder has moved on from.
   * Asked at most every `SPK_CHECK_INTERVAL_MS` per unanswered session.
   */
  servedSignedPrekeyId: (userId: string, deviceId: string) => Promise<ServedSignedPrekey>;
}

/**
 * The message domain holds the pair's suite floor and the marks that outlive a
 * session (`SuiteFloorRepository`, the replacement cap), read through the
 * session store it already passes (`floors`). The call domain's sessions live in
 * memory for one call (`CallSessionStore`) and raise nothing: a call handshake
 * selects against the floor the pair's message sessions reached, read-only
 * (`callFloors`), so a call cannot run a pair below it; a call session is never
 * replaced for its suite or its braid.
 */
export type EncryptDirectMessageDeps = EncryptDirectMessageDepsBase &
  (
    | {
        domain: "msg";
        /**
         * Where each target's active session is read from — only the read; saving is the
         * caller's — with the pair's floors and the braid replacement's reserve.
         */
        sessions: Pick<RatchetSessionStore, "loadVersioned" | "pqReserve"> & {
          floors: SuiteFloorReader;
        };
      }
    | {
        domain: "call";
        sessions: Pick<RatchetSessionStore, "loadVersioned">;
        /** The pair's floor, read and never raised. */
        callFloors: ReadOnlySuiteFloors;
      }
  );

/**
 * An unanswered session is replaced at this age (30 days):
 * never daily — a device that is simply
 * offline does not rotate, and a re-handshake toward it every day would spend
 * one of its one-time prekeys each time, which it cannot replenish offline.
 */
export const UNANSWERED_SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** How often an unanswered session's signed prekey is compared with the one served. */
export const SPK_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * How often an established session's suite is compared with the peer device's
 * served advertisement: at most once a day, and on every bundle
 * fetch made for another reason (the unanswered-session check above).
 */
export const SUITE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** The highest session suite this build accepts: no session above it can be selected. */
function ownHighestSuite(): number {
  return Math.max(...sessionSuitesOf(ACCEPTED_SESSION_SUITE_BITS));
}

/**
 * How soon an unreadable session written by this build may be replaced again.
 * One written by an older build is replaced at once; one
 * this build wrote within the hour and cannot read back is a serializer bug,
 * and replacing it on every send would spend one of the peer's one-time
 * prekeys per message — a security-degrading drain.
 */
export const UNREADABLE_REPLACE_INTERVAL_MS = 60 * 60 * 1000;

export interface SessionToSave {
  peerUserId: string;
  peerDeviceId: string;
  state: AnySessionState;
  /**
   * What the ACTIVE row must still be when this is saved (migrations 0061,
   * 0071): the version the send loaded, "absent" for the send that starts
   * the session, or `replaces` it for a handshake that takes over from an
   * unanswered one. A send loads outside any transaction, so
   * anything that moved the row meanwhile makes it start over rather than
   * reuse a key.
   */
  expected: SessionExpectation;
  /**
   * Set when this session REPLACES one for its braid: the record the
   * cap is written from (`recordPqReplacementOn`), by whoever commits this
   * session, in the transaction that stores it (`commitSessions`). Carried here,
   * not recorded by the seal, because a seal outside a transaction (a sender-key
   * or archive hand-over, `sealToDevices`) has no transaction to write it in, and
   * a replacement whose cap is not written with it would be made again on every
   * send.
   */
  pqReplacement?: PqReplacementRecord;
}

/** What the commit of a braid replacement writes the cap from: the verdict, the session it replaces, when. */
export interface PqReplacementRecord {
  verdict: Extract<PqReplacementVerdict, { replace: true }>;
  replaced: RatchetSessionStateS2;
  peer: PeerDevice;
  /** Server time of the verdict: what the cap row records. */
  atMs: number;
  /**
   * The reserve slot the replacement's handshake came from (`PqReplacementReserve`):
   * emptied once the session made from it is committed (`commitSessions`' raise).
   */
  reserveToken: number;
}

export interface RefusedDevice {
  userId: string;
  deviceId: string;
  /**
   * `ratchet-key-invalid`: the session holds a peer ratchet key no turn can be made
   * with (a small-order X25519 key, an ML-KEM key that fails FIPS 203's check),
   * stored before keys were judged on receipt. That one
   * device is refused; the others are sealed to.
   */
  reason: EstablishSessionFailure | "session-unreadable" | "ratchet-key-invalid";
  detail?: string;
}

/**
 * Where a sealing's time went, per device and summed (a hand-over's sealing took 5–12 s in the iOS background and 0.3 s in the
 * foreground, and nothing said whether that was the network or the math).
 *  - load: reading each device's session.
 *  - handshake: a device with no session — fetching its prekeys over the
 *    network and running the handshake.
 *  - crypto: the ratchet step and the envelope seal.
 */
export interface SealTiming {
  load_ms: number;
  handshake_ms: number;
  crypto_ms: number;
  /** Devices sealed to on a new session (a handshake) and on an existing one. */
  handshakes: number;
  ratchets: number;
}

interface EncryptDirectMessageResult {
  /** Roster device id → envelope. Ready for `encodeDirectPayload`. */
  envelopes: Map<string, Uint8Array>;
  sessions: SessionToSave[];
  refused: RefusedDevice[];
  /**
   * Devices whose one-time prekey pool was empty.
   *
   * Reported, not tolerated silently: a handshake with no one-time prekey has
   * no `DH4`, so it is recoverable from the peer's seed alone. An adversary can
   * induce this by draining the pool, which is why it counts as a
   * security-degrading state rather than a capacity problem.
   */
  oneTimePrekeyExhausted: string[];
  timing: SealTiming;
}

export async function encryptDirectMessage(
  input: EncryptDirectMessageInput,
  deps: EncryptDirectMessageDeps,
): Promise<EncryptDirectMessageResult> {
  const plaintextFor = (suite: number): Uint8Array =>
    typeof input.plaintext === "function" ? input.plaintext(suite) : input.plaintext;
  const envelopes = new Map<string, Uint8Array>();
  const sessions: SessionToSave[] = [];
  const refused: RefusedDevice[] = [];
  const oneTimePrekeyExhausted: string[] = [];
  const timing: SealTiming = {
    load_ms: 0,
    handshake_ms: 0,
    crypto_ms: 0,
    handshakes: 0,
    ratchets: 0,
  };

  // Carrying the handshake until it is answered applies to the message domain
  // only. A call's per-call session lives as long as the call, its invite is
  // the only frame that may carry a handshake (CallCrypto refuses a handshake
  // where a session frame belongs), and a lost invite is a call that did not ring, not a session to repair.
  const carriesHandshake = deps.domain === "msg";
  // The message domain's floors; the call domain holds none (see the deps).
  const floors = deps.domain === "msg" ? deps.sessions.floors : null;

  for (const target of input.targets) {
    const peer: PeerDevice = { userId: target.userId, deviceId: target.deviceId };
    const loadStarted = Date.now();
    // Fresh: a send runs outside any transaction, straight after the previous
    // send or receive may have committed this very session. The read
    // connection could hand back the state before it — which the session's anti-rollback anchor
    // would refuse to send from, failing a send that had nothing wrong with it.
    const loaded = await deps.sessions.loadVersioned(
      target.userId,
      target.deviceId,
      deps.sessionsVia,
    );
    const existing = loaded?.state ?? null;
    // The pair's floor and marks, outside the session: read on
    // every send, so a pruned, evicted or replaced session never takes them along.
    // A call reads the floor alone: its handshake selects at or above it.
    // MUTATION: a call's floor taken as suite 1 — a call walks a pair that
    // confirmed suite 2 back to suite 1 when a gateway serves a suite-1 prekey.
    const marks: PeerDeviceSuiteMarks =
      deps.domain === "msg"
        ? await deps.sessions.floors.marksOf(peer, deps.sessionsVia)
        : {
            floor: await deps.callFloors.floorOf(peer, deps.sessionsVia),
            pqReplacedAt: null,
            suitesCheckedAt: null,
          };
    timing.load_ms += Date.now() - loadStarted;

    // AN UNANSWERED SESSION IS REPLACED ON EVIDENCE, NOT ON A CLOCK:
    // at 30 days unanswered, or when the server now serves a different signed
    // prekey for that device than the handshake used — the responder has moved
    // on, and past its grace it can no longer answer. Until then the session is
    // kept and every message carries its handshake.
    let replaces = loaded !== null && input.replaceSessionsWith?.has(target.deviceId) === true;
    let spkCheckedAtMs: number | null = null;
    /** Set when this send replaces the session for its braid: committed with the handshake's session. */
    let pqReplacement: PqReplacementRecord | null = null;
    const pending =
      carriesHandshake && existing?.expectConfirmation ? existing.pendingHandshake : null;

    // A SESSION BELOW THE PAIR'S FLOOR IS RECEIVE-ONLY ("no downgrade"):
    // never sent on. The send takes a new handshake, which selects at or above
    // the floor or refuses the device by name; the old session stays to read
    // what is still in flight on it.
    // MUTATION: not checked — a suite-1 session kept from before the move is
    // sent on after the pair confirmed suite 2.
    // The message domain only: a call's session was selected at or above the
    // floor when the call began, and a call carries no handshake past its invite,
    // so it runs to the call's end on the session it has.
    if (floors && existing && !replaces && existing.suite < marks.floor) {
      logger.info("session.below_floor_replaced", {
        peerDeviceId: target.deviceId,
        suite: existing.suite,
        floor: marks.floor,
      });
      replaces = true;
    }

    // A SESSION OF A SUITE THIS BUILD NO LONGER ACCEPTS IS RECEIVE-ONLY TOO ("Closing suite 1": no such session is made OR KEPT for sending). The floor
    // says what the PAIR reached; the accepted set says what
    // THIS BUILD seals under, and a session kept from before a cut (a phone updated in
    // place) is below neither the floor nor anything the daily compare would see. The
    // send takes a new handshake, which selects from the accepted set against the
    // peer's advertisement and the floor, or refuses the device by name; the old
    // session stays to read what is still in flight on it, as a below-floor one does.
    // MUTATION: not checked — a stored suite-1 session is sealed on after the cut.
    if (floors && existing && !replaces && !sessionSuiteAccepted(existing.suite)) {
      logger.info("session.suite_not_accepted_replaced", {
        peerDeviceId: target.deviceId,
        suite: existing.suite,
      });
      replaces = true;
    }

    if (loaded && pending && !replaces) {
      const nowMs = deps.serverTime.nowMs();
      if (nowMs - pending.startedAtMs >= UNANSWERED_SESSION_MAX_AGE_MS) {
        replaces = true;
      } else if (nowMs - pending.spkCheckedAtMs >= SPK_CHECK_INTERVAL_MS) {
        const served = await deps.servedSignedPrekeyId(target.userId, target.deviceId);
        if (served.kind === "expired") {
          // One device's verdict, never the message's.
          refused.push({
            userId: target.userId,
            deviceId: target.deviceId,
            reason: "credential-expired",
          });
          continue;
        }
        const servedId =
          served.kind === "served" || served.kind === "advertised" ? served.spkId : null;
        if (servedId !== null && servedId !== pending.spkId) {
          replaces = true;
        } else if (
          compareAdvertisement(served, existing!, target, marks.floor, nowMs) === "higher"
        ) {
          // A bundle fetched for another reason is compared too.
          replaces = true;
        } else {
          // The same key, or it could not be told: the session keeps carrying
          // its handshake, and the question waits for the next interval.
          if (served.kind === "unknown") {
            logger.warn("session.spk_check_failed", {
              peerDeviceId: target.deviceId,
              detail: served.detail,
            });
          }
          spkCheckedAtMs = nowMs;
        }
      }
    }

    // AN ESTABLISHED SESSION MOVES UP WHEN THE PEER ADVERTISES A HIGHER COMMON
    // SUITE: compared at most once a day (the mark outlives the
    // session), with a read that spends none of the peer's one-time prekeys, and
    // answered only by a VERIFIED advertisement. Replaced as a refused session is: a
    // new handshake under that suite, the old session receive-only. Only when
    // this build accepts a suite above the session's — otherwise nothing served
    // could be higher, and nothing is asked.
    if (floors && existing && !pending && !replaces && ownHighestSuite() > existing.suite) {
      const nowMs = deps.serverTime.nowMs();
      // MUTATION: the interval not read — every send asks the gateway again.
      if (
        marks.suitesCheckedAt === null ||
        nowMs - marks.suitesCheckedAt >= SUITE_CHECK_INTERVAL_MS
      ) {
        const served = await deps.servedSignedPrekeyId(target.userId, target.deviceId);
        if (served.kind === "unknown") {
          logger.warn("session.suite_check_failed", {
            peerDeviceId: target.deviceId,
            detail: served.detail,
          });
        }
        const compared = compareAdvertisement(served, existing, target, marks.floor, nowMs);
        // "Compared" and "asked" are two facts: the mark is
        // written only once a VERIFIED advertisement was judged. A failed read, an
        // expired device, an id without its bundle or a bundle that does not verify
        // compared nothing, and the next send asks again — a gateway that fails one
        // read a day cannot hold the move off for ever.
        // MUTATION: the mark written for every answer — one failed read costs a day.
        if (compared !== "not-compared") {
          await floors.markSuitesChecked(peer, nowMs, deps.sessionsVia);
        }
        if (compared === "higher") {
          logger.info("session.suite_upgrade", {
            peerDeviceId: target.deviceId,
            suite: existing.suite,
          });
          replaces = true;
        }
      }
    }

    // A BRAID THAT FAILED OR STALLED IS REPLACED: read from the
    // stored state on every send, at most once a day per peer device. The cap is
    // written by whoever commits the replacement's session, in the transaction
    // that stores it (`SessionToSave.pqReplacement` → `commitSessions`): inside a
    // deposit's transaction or in the one a hand-over's seal commits in after it,
    // so a seal outside a transaction replaces too, and never without its cap.
    //
    // ONE REPLACEMENT'S HANDSHAKE PER PEER DEVICE AT A TIME: the cap is
    // written at the commit, after the seal, so the fetch — which spends one of the peer's
    // one-time prekeys — is reserved here first (`PqReplacementReserve`). Another seal
    // fetching for that device now replaces nothing; a handshake fetched and not committed
    // (a commit that rolled back, a seal dropped before its commit) is the replacement's,
    // fetched once. The cap is read again AFTER the slot is taken: a replacement committed
    // since this send read its marks is seen, and nothing is fetched.
    let reserved: ReservedHandshake | null = null;
    if (deps.domain === "msg" && existing && !replaces && isSessionS2(existing)) {
      const nowMs = deps.serverTime.nowMs();
      const verdict = pqReplacementOf(existing, marks.pqReplacedAt, nowMs);
      if (verdict.replace) {
        const reserve = deps.sessions.pqReserve;
        const taken = reserve.take(peer, existing.sessionId);
        if (taken.kind === "busy") {
          logger.info("session.pq_replacement_in_flight", { peerDeviceId: target.deviceId });
        } else {
          const capNow = await deps.sessions.floors.pqReplacedAt(peer, deps.sessionsVia);
          // Read again here, not taken from the marks: a seal whose marks predate a
          // committed replacement would fetch a second bundle for a session replaced.
          if (pqReplacementOf(existing, capNow, nowMs).replace) {
            pqReplacement = {
              verdict,
              replaced: existing,
              peer,
              atMs: nowMs,
              reserveToken: taken.token,
            };
            reserved = {
              token: taken.token,
              handshake: taken.kind === "ready" ? taken.handshake : null,
            };
            replaces = true;
          } else {
            reserve.release(peer, taken.token);
          }
        }
      }
    }

    if (existing && !replaces) {
      // What the save must find: this version — anything else means another
      // send or a receive stepped it meanwhile, and saving over it would reuse
      // a message key (migration 0061).
      const expected: SessionExpectation = { version: loaded!.version };
      const cryptoStarted = Date.now();
      timing.ratchets += 1;
      // By the session's own ratchet (`sessionOps`): a stored suite-2 session is
      // sealed on, never replaced by a suite-1 handshake because it is not suite 1's.
      let sent;
      try {
        sent = encryptSession(
          existing,
          plaintextFor(existing.suite),
          { suite1: deps.freshRatchetKeys, suite2: deps.freshRatchetKeysS2 },
          input.nowMs,
        );
      } catch (err) {
        // One device's stored key, never the message's, of either suite
        // (`encryptSession` names both): refused by name, and the fan-out goes on to
        // every other device, this account's own included.
        // MUTATION: rethrown — one peer's poisoned session aborts the whole fan-out.
        if (!(err instanceof RatchetKeyInvalidError)) throw err;
        logger.warn("session.peer_ratchet_key_invalid", {
          peerDeviceId: target.deviceId,
          key: err.key,
        });
        refused.push({
          userId: target.userId,
          deviceId: target.deviceId,
          reason: "ratchet-key-invalid",
          detail: err.key,
        });
        timing.crypto_ms += Date.now() - cryptoStarted;
        continue;
      }
      const ratchet = encodeRatchetEnvelope(sent.message);
      let envelope: Uint8Array;
      let state = sent.state;

      if (pending) {
        // Not answered yet, so this message carries the handshake as
        // the first one did — the responder may never have received that one.
        // A fresh outer key, so the two seals are not linkable.
        envelope = encodeHandshakeEnvelope(
          sealHandshake(
            {
              suite: handshakeSuiteOf(pending.headerBytes),
              headerBytes: pending.headerBytes,
              senderCredential: await deps.selfCredential(deps.sessionsVia),
            },
            { x25519PublicKey: pending.recipientX25519, mlkemPublicKey: pending.recipientMlkem },
            deps.freshOuterSealKeys(),
          ),
          ratchet,
        );
        if (spkCheckedAtMs !== null) {
          state = {
            ...state,
            pendingHandshake: { ...pending, spkCheckedAtMs },
          };
        }
      } else if (existing.sendConfirmation && existing.confirmationSeal) {
        // A session born from a handshake WE answered owes the initiator
        // a confirmation, and carries it on every message until the initiator
        // is seen to have read one (the debt is cleared on receive, in
        // decryptDirectMessage). Not on the first message alone: when that one
        // was lost — a call frame published while the caller's socket was down —
        // the next arrived without the proof and the initiator, rightly, took
        // it for a stripped one and dropped the session.
        envelope = encodeConfirmEnvelope(
          sealConfirmation(existing.sendConfirmation, existing.confirmationSeal),
          ratchet,
        );
      } else {
        envelope = ratchet;
      }

      envelopes.set(target.deviceId, envelope);
      sessions.push({
        peerUserId: target.userId,
        peerDeviceId: target.deviceId,
        state,
        expected,
      });
      timing.crypto_ms += Date.now() - cryptoStarted;
      continue;
    }

    // AN UNREADABLE SESSION IS REPLACED, BUT NOT ON EVERY SEND. A row left by
    // an older build (a fractional time in its state)
    // is replaced at once. One last written within the hour is this build's
    // own, and a build that cannot read what it writes would re-handshake on
    // every message: that device is refused by name until the interval passes.
    // The age is on this device's clock, the one every session write records
    // (`input.nowMs` is the send's own time on it). Its replacement is a
    // handshake like any other: it selects against the pair's floor.
    if (
      loaded &&
      loaded.state === null &&
      input.nowMs - Date.parse(loaded.writtenAt) < UNREADABLE_REPLACE_INTERVAL_MS
    ) {
      logger.warn("session.unreadable_replace_held", {
        peerDeviceId: target.deviceId,
        writtenAt: loaded.writtenAt,
      });
      refused.push({
        userId: target.userId,
        deviceId: target.deviceId,
        reason: "session-unreadable",
      });
      continue;
    }

    // No session, or one replaced: a handshake. A replacement keeps the old
    // session to read with and takes over from it as active (`replaces`).
    const expected: SessionExpectation = loaded ? { replaces: loaded.version } : "absent";

    // BEFORE the handshake: `prekeys.fetch` spends one of the peer's one-time
    // prekeys, and a device that then found it had no credential to send would
    // have burned it for nothing.
    const handshakeStarted = Date.now();
    timing.handshakes += 1;
    const senderCredential = await deps.selfCredential(deps.sessionsVia);
    const ephemeral = deps.freshEphemeralKeys();
    const selfKeys: InitiatorKeys = {
      identitySecret: deps.selfIdentity.secret,
      identityPub: deps.selfIdentity.public,
      ephemeralSecret: ephemeral.secret,
      ephemeralPub: ephemeral.public,
    };

    // A braid replacement whose reserve holds a handshake fetched and not committed makes
    // its session from that one: nothing is fetched, no second prekey spent.
    let handshake: EstablishSessionResult;
    if (reserved?.handshake && isEstablished(reserved.handshake)) {
      handshake = reserved.handshake;
    } else {
      handshake = await establishSession(
        {
          peerUserId: target.userId,
          peerDeviceId: target.deviceId,
          domain: deps.domain,
          peerAccountPublicKey: target.accountPublicKey,
          peerRoster: target.roster,
          selfKeys,
          nowMs: deps.serverTime.nowMs(),
          // Selection before the handshake, never below the pair's floor.
          floor: marks.floor,
        },
        { prekeyBundle: deps.prekeyBundle },
      ).catch((err: unknown) => {
        // A fetch that threw holds the slot no longer; the error goes on as it came.
        if (pqReplacement && deps.domain === "msg") {
          deps.sessions.pqReserve.release(peer, pqReplacement.reserveToken);
        }
        throw err;
      });
      if (pqReplacement && deps.domain === "msg") {
        if (handshake.ok) {
          deps.sessions.pqReserve.fill(
            peer,
            pqReplacement.reserveToken,
            pqReplacement.replaced.sessionId,
            handshake,
          );
        } else {
          deps.sessions.pqReserve.release(peer, pqReplacement.reserveToken);
        }
      }
    }

    timing.handshake_ms += Date.now() - handshakeStarted;
    if (!handshake.ok) {
      refused.push({
        userId: target.userId,
        deviceId: target.deviceId,
        reason: handshake.reason,
        detail: handshake.detail,
      });
      continue;
    }
    if (handshake.oneTimePrekeyExhausted) oneTimePrekeyExhausted.push(target.deviceId);

    const cryptoStarted = Date.now();
    const headerKeys = initialHeaderKeys(handshake.rootKey);
    const startedAtMs = deps.serverTime.nowMs();
    const pendingHandshake: PendingHandshake | undefined = carriesHandshake
      ? {
          headerBytes: handshake.headerBytes,
          recipientX25519: handshake.recipientDeviceKeys.x25519PublicKey,
          recipientMlkem: handshake.recipientDeviceKeys.mlkemPublicKey,
          spkId: handshake.offer.spkId,
          startedAtMs,
          spkCheckedAtMs: startedAtMs,
        }
      : undefined;
    const common = {
      rootKey: handshake.rootKey,
      sendHeaderKey: headerKeys.initiatorToResponder,
      receiveHeaderKey: headerKeys.responderToInitiator,
      senderDeviceId: deps.selfDeviceId,
      installSalt: deps.installSalt,
      // Until the responder proves it reached the same root, its first
      // message is required to carry the proof. Kept on the session because
      // `RK₀` is gone after the first turn and neither value can be re-derived.
      confirmationSeal: confirmationSealKey(handshake.rootKey),
      expectConfirmation: handshake.expectedConfirmation,
      // No `handshakeId` here: it is what a responder routes on, and only the
      // responder's session may be routed to. The header is
      // in `pendingHandshake` for as long as it is carried.
      pendingHandshake,
    };
    // The session of the suite the handshake SELECTED. One pair,
    // used twice on purpose: the session records it as our ratchet key and the
    // first send turns with it, replacing what it recorded with the same value —
    // a second draw for the slot about to be overwritten would cost a keygen.
    let sent: { state: AnySessionState; message: { header: Uint8Array; body: Uint8Array } };
    if (handshake.offer.suite === 2) {
      const ours = deps.freshRatchetKeysS2();
      const fresh = sessionFromAnyHandshake({
        suite: 2,
        role: "initiator",
        ourKeys: ours,
        // The responder's signed prekey is its first ratchet key.
        peerRatchetPublic: handshake.peerInitialRatchetKeys.x25519Public,
        ...common,
      });
      sent = encryptSession(
        fresh,
        plaintextFor(2),
        { suite1: deps.freshRatchetKeys, suite2: () => ours },
        input.nowMs,
      );
    } else {
      const ours = deps.freshRatchetKeys();
      const fresh = sessionFromHandshake({
        suite: handshake.offer.suite,
        ourKeys: ours,
        // The responder's signed prekey is its first ratchet key, so the
        // ML-KEM ratchet engages on turn 1 instead of after a classical-only one.
        peerKeys: {
          x25519Public: handshake.peerInitialRatchetKeys.x25519Public,
          mlkemPublic: handshake.peerInitialRatchetKeys.mlkemPublic,
        },
        ...common,
      });
      sent = encrypt(fresh, plaintextFor(handshake.offer.suite), ours, input.nowMs);
    }

    // The sealed handshake in front of the ratchet message.
    // The ratchet message needs no seal of its own: the session the header
    // establishes is what reads it, and its AEAD authenticates it before the
    // responder commits anything.
    const sealed = sealHandshake(
      { suite: handshake.offer.suite, headerBytes: handshake.headerBytes, senderCredential },
      {
        x25519PublicKey: handshake.recipientDeviceKeys.x25519PublicKey,
        mlkemPublicKey: handshake.recipientDeviceKeys.mlkemPublicKey,
      },
      deps.freshOuterSealKeys(),
    );

    envelopes.set(
      target.deviceId,
      encodeHandshakeEnvelope(sealed, encodeRatchetEnvelope(sent.message)),
    );
    sessions.push({
      peerUserId: target.userId,
      peerDeviceId: target.deviceId,
      state: sent.state,
      expected,
      // Only once the handshake was made: a refused device leaves the cap untouched.
      // MUTATION: dropped — the cap is never written and a broken peer is
      // re-handshaken on every send.
      ...(pqReplacement ? { pqReplacement } : {}),
    });
    timing.crypto_ms += Date.now() - cryptoStarted;
  }

  return { envelopes, sessions, refused, oneTimePrekeyExhausted, timing };
}

/**
 * What the served answer says of the session's suite:
 *  - `higher`: a VERIFIED advertisement whose highest common suite with this build,
 *    at or above the pair's floor, is above the session's;
 *  - `not-higher`: a verified advertisement was judged, and offers nothing above it;
 *  - `not-compared`: nothing was judged — the read failed, the device's credential
 *    lapsed, an id came without its bundle, or the bundle does not verify.
 * Only the first two are a compare.
 */
function compareAdvertisement(
  served: ServedSignedPrekey,
  session: AnySessionState,
  target: RatchetTarget,
  floor: number,
  nowMs: number,
): "higher" | "not-higher" | "not-compared" {
  if (served.kind !== "advertised") return "not-compared";
  const advertised = verifiedAdvertisement(served.bundle, target, nowMs);
  if (!advertised.ok) {
    logger.warn("session.advertisement_refused", {
      peerDeviceId: target.deviceId,
      reason: advertised.reason,
    });
    return "not-compared";
  }
  let selection;
  try {
    selection = selectSessionSuite(ACCEPTED_SESSION_SUITE_BITS, advertised.sessionSuites, floor);
  } catch (err) {
    // A verified prekey whose set names nothing or a suite this build does not
    // know: the bundle verdict refuses both first; named, never read as a suite.
    if (err instanceof MissingSessionSuitesError || err instanceof UnsupportedSessionSuitesError) {
      return "not-compared";
    }
    throw err;
  }
  return selection.ok && selection.suite > session.suite ? "higher" : "not-higher";
}

/** Is `suite` in the set this build accepts (and so seals under)? */
function sessionSuiteAccepted(suite: number): boolean {
  return suite >= 1 && suite <= 16 && (ACCEPTED_SESSION_SUITE_BITS & (1 << (suite - 1))) !== 0;
}

/** The handshake a braid replacement reserved (`PqReplacementReserve`): null to fetch. */
interface ReservedHandshake {
  token: number;
  handshake: unknown;
}

/** A reserve slot holds what `establishSession` answered ok, and nothing else. */
function isEstablished(h: unknown): h is Extract<EstablishSessionResult, { ok: true }> {
  return typeof h === "object" && h !== null && (h as { ok?: unknown }).ok === true;
}
