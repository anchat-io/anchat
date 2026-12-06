/**
 * One interface over both session suites.
 *
 * Suite 1's ratchet (`ratchetSession.ts`, version-2 headers, an ML-KEM exchange on
 * every turn) and suite 2's (`ratchetSessionS2.ts`, version-3 headers, the braid) are
 * two state machines with two state types. A caller holds a stored session without
 * knowing which (`AnySessionState`, read by `parseAnySession`), and asks it the same
 * four things: seal a message, open one, does this header belong to you, and which
 * fresh ratchet keys a send draws. Each answer goes to the session's own ratchet,
 * chosen by the state's suite and nothing else: a session never changes suite, so the state is the only fact that can decide it.
 *
 * WHAT IS MAPPED, AND WHAT IS KEPT. Suite 1's results are the shape suite 2's grew
 * from; the union keeps suite 2's extra facts rather than dropping them:
 * - a refusal carries `authenticated`: whether the message's body opened
 *   before it was refused. Suite 1 refuses nothing after its body opened, so every
 *   suite-1 refusal is `authenticated: false`, on the header key's word, like
 *   suite 2's own header-level refusals;
 * - an open carries what the braid did with the block (`braid`); suite 1 has no
 *   braid, so its list is empty.
 *
 * WHERE THE BRAID'S PRIMITIVES COME FROM. The core's (`braidCoreCrypto`): its only
 * randomness is the core's own, behind the RNG gate. The ratchet's own key
 * draw is the caller's (`RatchetKeyDraw`), as suite 1's always was, so the health
 * check stays where every other draw is made (`freshKeys.ts`).
 */

import {
  decrypt,
  encrypt,
  recognisesHeader,
  sessionFromHandshake,
  type RatchetSessionState,
} from "./ratchetSession";
import {
  decryptS2,
  encryptS2,
  recognisesHeaderS2,
  sessionFromHandshakeS2,
  type RatchetSessionStateS2,
  type RefusalReasonS2,
  type X25519RatchetPair,
} from "./ratchetSessionS2";
import { RatchetKeyInvalidError, type RatchetKeyPair } from "./ratchetRoot";
import { openHeaderBoxS2 } from "./ratchetHeader";
import { DegenerateAgreementError } from "./pqxdh";
import { braidCoreCrypto, type BraidCrypto, type BraidEvent } from "./pqBraid";
import { isSessionS2, type AnySessionState } from "./ratchetSessionWire";

export { isSessionS2, type AnySessionState } from "./ratchetSessionWire";

interface EncryptedMessage {
  header: Uint8Array;
  body: Uint8Array;
}

/**
 * The fresh ratchet keys a send may turn with, one draw per suite: suite 1 turns
 * with an X25519 and an ML-KEM pair, suite 2 with X25519 alone (its ML-KEM
 * keys are the braid's, one per epoch). Only the session's own suite is drawn.
 */
export interface RatchetKeyDraw {
  suite1: () => RatchetKeyPair;
  suite2: () => X25519RatchetPair;
}

/** Why a session refused a message: suite 1's reasons are a subset of suite 2's. */
export type SessionRefusalReason = RefusalReasonS2;

export type SessionDecryptResult =
  | {
      ok: true;
      state: AnySessionState;
      plaintext: Uint8Array;
      /** The device the (authenticated) header names. */
      senderDeviceId: string;
      /** The peer turned onto a new chain (key confirmation reads it as its acknowledgement). */
      turned: boolean;
      /** What the braid did with the message's block; empty for suite 1. */
      braid: readonly BraidEvent[];
    }
  | {
      ok: false;
      reason: SessionRefusalReason;
      /** Did the body open before the refusal? Always false for suite 1. */
      authenticated: boolean;
      detail?: string;
    };

/**
 * Does a header belong to this session (the blame loop)?
 * - `ours`: one of its header keys opened it;
 * - `ours-malformed`: it opened under one of them and does not parse — the peer's
 *   envelope, not the attributable proof failure;
 * - `not-ours`: none of them opened it.
 *
 * Each suite's own reader opens and parses, and answers all three itself; the answer is passed through unchanged.
 */
export type HeaderRecognition = "ours" | "ours-malformed" | "not-ours";

/** Draw the fresh ratchet keys THIS session's suite turns with — the key generator. */
export function freshKeysFor(state: RatchetSessionStateS2, draw: RatchetKeyDraw): X25519RatchetPair;
export function freshKeysFor(state: RatchetSessionState, draw: RatchetKeyDraw): RatchetKeyPair;
export function freshKeysFor(
  state: AnySessionState,
  draw: RatchetKeyDraw,
): RatchetKeyPair | X25519RatchetPair;
export function freshKeysFor(
  state: AnySessionState,
  draw: RatchetKeyDraw,
): RatchetKeyPair | X25519RatchetPair {
  return isSessionS2(state) ? draw.suite2() : draw.suite1();
}

/**
 * Seal one message on the session, by its own ratchet. `state` is never modified.
 *
 * A stored peer ratchet key no turn can be made with is ONE fact for both suites:
 * `RatchetKeyInvalidError`, which the
 * send-side callers (`encryptDirectMessage`, `sessionConfirm`) answer as a refusal of
 * that one device, never as a throw out of the fan-out. Suite 1's turn throws it
 * itself (`ratchetRoot`); suite 2's turn meets the same small-order key as `agree`'s
 * `DegenerateAgreementError`, renamed here so no caller has to know which suite it
 * holds.
 */
export function encryptSession(
  state: AnySessionState,
  plaintext: Uint8Array,
  draw: RatchetKeyDraw,
  nowMs: number,
  crypto: BraidCrypto = braidCoreCrypto,
): { state: AnySessionState; message: EncryptedMessage } {
  if (isSessionS2(state)) {
    try {
      return encryptS2(state, plaintext, draw.suite2(), crypto, nowMs);
    } catch (err) {
      // MUTATION: rethrown as is — a suite-2 peer's small-order ratchet key aborts the
      //   whole fan-out instead of refusing that one device.
      if (err instanceof DegenerateAgreementError) {
        throw new RatchetKeyInvalidError("x25519", err.message);
      }
      throw err;
    }
  }
  return encrypt(state, plaintext, draw.suite1(), nowMs);
}

/**
 * Open one message on the session, by its own ratchet. `state` is never modified:
 * the caller replaces it with the returned one, and only when `ok`.
 */
export function decryptSession(
  state: AnySessionState,
  message: EncryptedMessage,
  nowMs: number,
  crypto: BraidCrypto = braidCoreCrypto,
): SessionDecryptResult {
  if (isSessionS2(state)) {
    const opened = decryptS2(state, message, crypto, nowMs);
    if (!opened.ok) return opened;
    return {
      ok: true,
      state: opened.state,
      plaintext: opened.plaintext,
      senderDeviceId: opened.header.senderDeviceId,
      turned: opened.turned,
      braid: opened.braid,
    };
  }
  const opened = decrypt(state, message, nowMs);
  if (!opened.ok) {
    // Suite 1 judges every refusal before its body opens (a replay has no key, a
    // bad body did not open): none of them is the peer's authenticated word.
    return {
      ok: false,
      reason: opened.reason,
      authenticated: false,
      ...("detail" in opened ? { detail: opened.detail } : {}),
    };
  }
  return {
    ok: true,
    state: opened.state,
    plaintext: opened.plaintext,
    senderDeviceId: opened.header.senderDeviceId,
    turned: opened.turned,
    braid: [],
  };
}

/** See `HeaderRecognition`. Nothing is decrypted past the header and nothing moves. */
export function recognisesSessionHeader(
  state: AnySessionState,
  message: EncryptedMessage,
): HeaderRecognition {
  // Each suite's own three-valued answer, passed through as it is: a
  // string is always truthy, so a ternary here would read every header — another
  // session's included — as "ours".
  // MUTATION: `recognisesHeader(...) ? "ours" : "not-ours"` — a session awaiting its
  //   proof is blamed (`key-confirmation-failed`, forgotten) for another session's
  //   envelope.
  if (isSessionS2(state)) return recognisesHeaderS2(state, message);
  return recognisesHeader(state, message);
}

/**
 * The header keys a session RECEIVES under: the current chain's, the next turn's
 * and the retired chains' — exactly what its own header match tries, either suite. What a
 * session's mark keeps (migration 0335). A header key opens a header and nothing
 * else: the body is sealed under a message key of the chain, which is not among these.
 */
export function sessionHeaderKeys(state: AnySessionState): Uint8Array[] {
  const keys: Uint8Array[] = [];
  if (state.receive) keys.push(state.receive.headerKey);
  keys.push(state.nextReceiveHeaderKey);
  for (const retired of state.retiredReceiveHeaderKeys) keys.push(retired.headerKey);
  return keys;
}

/**
 * Does one of these header keys open the envelope's header box? Recognition
 * alone, the same box for both suites (`openHeaderBoxS2`; suite 1's `openHeader` opens the
 * same nonce-and-secretbox layout before it parses): the header is not parsed and nothing
 * is derived, so a dropped session's mark answers "this envelope is that session's" and
 * can answer nothing else.
 */
export function headerKeysRecognise(
  keys: readonly Uint8Array[],
  message: EncryptedMessage,
): boolean {
  return openHeaderBoxS2(message?.header, keys) !== null;
}

type Suite1HandshakeParams = Omit<Parameters<typeof sessionFromHandshake>[0], "suite">;
type Suite2HandshakeParams = Omit<Parameters<typeof sessionFromHandshakeS2>[0], "suite">;

/** A session straight out of a handshake, of the suite the handshake ran under. */
export function sessionFromAnyHandshake(
  params: ({ suite: 1 } & Suite1HandshakeParams) | ({ suite: 2 } & Suite2HandshakeParams),
): AnySessionState {
  if (params.suite === 2) return sessionFromHandshakeS2(params);
  return sessionFromHandshake(params);
}
