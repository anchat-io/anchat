/**
 * The ratchet session: the state machine that turns the pieces into a
 * conversation.
 *
 * Chains, turns, headers and the skipped-key buffer each have their own file
 * and their own tests. This is where they are sequenced, and where the rules
 * that make the sequence safe live.
 *
 * STATE MOVES ONLY AFTER THE TAG PASSES
 *
 * Every function here is pure: it takes a state and returns a NEW one, and the
 * new one only on success. A header announcing a ratchet turn is acted on in
 * local variables; if the body then fails to authenticate, the caller still
 * holds the state it started with and the attacker has achieved nothing.
 * ML-KEM makes this mandatory rather than tidy — implicit rejection means a
 * forged `kem_ct` decapsulates to *a* value instead of failing, so the AEAD
 * tag is the only gate in the entire path.
 *
 * HEADER KEYS RUN ONE TURN AHEAD
 *
 * The header that announces a turn has to be readable by a peer that has not
 * processed that turn — it is the thing telling them to — so it cannot be
 * encrypted under a key that turn produces. Each side therefore holds the
 * header key for the chain it is on and the one the next chain will use,
 * derived at the previous turn. The first pair comes from `RK₀`, so
 * even the very first turn is readable.
 *
 * A SEND COUNTER NEVER GOES BACKWARDS
 *
 * Restored backups and cloned devices roll counters back, and with
 * XSalsa20-Poly1305 a repeated (key, nonce) is keystream reuse and a forgery
 * oracle. The high-water mark refuses instead, and the install salt makes a
 * clone a different chain rather than a silent continuation of the same one.
 */

import { messageAead, stepChain } from "./ratchetChain";
import { HeaderMalformedError, openHeader, sealHeader, type RatchetHeader } from "./ratchetHeader";
import {
  peerMlkemRatchetKeyUsable,
  RatchetKeyInvalidError,
  turnOnReceive,
  turnOnSend,
  type PeerRatchetPublicKeys,
  type RatchetKeyPair,
} from "./ratchetRoot";
import { planSkip, prune, skipAhead, takeSkipped, type SkippedKeyStore } from "./skippedKeys";
import { toHex } from "../utils/encoding";
import {
  requireSessionSuite,
  SuiteMismatchError,
  suiteRefusalVerdict,
  unhandledSuiteRefusal,
} from "./cipherSuite";
import { hkdfSha256, secretboxOpenOrNull, secretboxSeal } from "@/data/crypto/core";

const enc = new TextEncoder();
/** Domain-separated from every other derivation off the root. */
const SESSION_ID_LABEL = "anchat-session-id-v2";

interface SendChain {
  chainKey: Uint8Array;
  /** The key THIS chain's headers are sealed under (the peer already has it). */
  headerKey: Uint8Array;
  /** Carried in every header of the chain: a receiver may miss its first. */
  kemCiphertext: Uint8Array;
  messageNumber: number;
  previousChainLength: number;
}

interface ReceiveChain {
  chainKey: Uint8Array;
  headerKey: Uint8Array;
  messageNumber: number;
  /** The sender's ratchet key for this chain, hex — the skipped store's key. */
  chainId: string;
}

export interface RatchetSessionState {
  /**
   * The cipher suite this session runs under, for its whole life. It came out of
   * the handshake that made the root (the transcript binds it), and every header
   * it sends names it and every header it opens is compared with it
   * (`suite-mismatch`). A session never changes suite: a different one is a new
   * handshake.
   */
  suite: number;
  rootKey: Uint8Array;
  /**
   * Our ratchet key pair — the one secret this session keeps for a turn the
   * peer has not made yet.
   *
   * Used in exactly one place: `turnOnReceive`, to mirror the peer's turn. The
   * peer cannot turn again before we send, and a send draws a fresh pair, so
   * the moment a receive turn is committed the secret has no further use and
   * is ERASED: `null` means "no secret held", a state of its own, not a field
   * that was lost. For a responder this includes the first turn, whose pair IS
   * its signed prekey: the copy in the session no longer outlives the
   * open of the first message.
   */
  ourKeys: RatchetKeyPair | null;
  peerKeys: PeerRatchetPublicKeys | null;

  send: SendChain | null;
  receive: ReceiveChain | null;
  /** Header key our NEXT sending chain will use. */
  nextSendHeaderKey: Uint8Array;
  /** Header key the peer's next chain will use — how a turn is recognised. */
  nextReceiveHeaderKey: Uint8Array;
  /** Header keys of chains we have moved past, so late messages still open. */
  retiredReceiveHeaderKeys: ReadonlyArray<{ chainId: string; headerKey: Uint8Array }>;

  skipped: SkippedKeyStore;
  /** How long our previous sending chain was, until the next turn spends it. */
  pendingPreviousChainLength: number;
  /**
   * Messages this session has EVER sent, across chains.
   *
   * Not the in-chain counter: that resets at every turn, so it cannot detect a
   * rollback. The total only ever grows, which is what makes it comparable
   * with the anchored high-water mark below.
   */
  totalSent: number;
  /** Anchored outside the database; loaded state may not fall below it. */
  sendHighwater: number;
  installSalt: Uint8Array;
  senderDeviceId: string;
  /**
   * This session, distinctly from every other session with the same device.
   *
   * Derived from `RK₀`, so two handshakes with one peer device never collide
   * and a restored copy of THIS session carries the same value. It exists for
   * the anti-rollback anchor: a mark keyed on the device alone would outlive the
   * session it guards, and pruning makes that routine rather than rare — idle
   * sessions are PRUNED and re-established with a fresh PQXDH, and the new
   * one legitimately starts its counter at zero. Keyed on the device, every
   * re-established session would be refused forever by the guard.
   */
  sessionId: string;

  /**
   * Key confirmation, which outlives the handshake until it is settled.
   *
   * `RK₀` is gone after the first turn, so the two sides cannot re-derive any
   * of this later — it is carried here until the message that settles it.
   *
   * - `confirmationSeal` opens or seals the MAC on the wire. Held by BOTH
   *   roles for different reasons — the initiator to open the proof, the
   *   responder to send it — so each side clears it only when ITS own use is
   *   done. Clearing it on any receive would disarm a responder that reads a
   *   message before it answers, and its reply would go out unconfirmed.
   * - `sendConfirmation` is the MAC we owe the initiator (responder side). It
   *   rides on EVERY message until the initiator is seen to have read one — a
   *   message of theirs on a chain they turned to. Paid on the first message
   *   alone, a lost first message killed the session: the next one arrived
   *   without the proof, which is exactly what a stripping attacker sends.
   * - `expectConfirmation` is the MAC the responder's messages must carry
   *   (initiator side) until one proof has checked. While it is set, a message
   *   WITHOUT a confirmation is refused: an attacker who could strip the field would
   *   otherwise turn the check off by deleting it.
   */
  confirmationSeal: Uint8Array | null;
  sendConfirmation: Uint8Array | null;
  expectConfirmation: Uint8Array | null;

  /**
   * The handshake this session came from, by the id the responder routes on:
   * `SHA-256(header bytes)`. Set on both sides of a session made
   * by this build; null on one an older build stored. On the responder it is what a
   * later message carrying the same handshake is routed to this session by,
   * before any prekey is looked up.
   */
  handshakeId: string | null;
  /**
   * What the initiator re-seals in front of every message until the responder
   * answers — the header, the device it was sealed to, and enough to
   * tell when the session should be replaced instead. Initiator only, and only
   * while `expectConfirmation` is set: the proof checking clears both.
   */
  pendingHandshake: PendingHandshake | null;
}

/** See `RatchetSessionState.pendingHandshake`. */
export interface PendingHandshake {
  headerBytes: Uint8Array;
  /** The responder device's credential keys the header is sealed to. */
  recipientX25519: Uint8Array;
  recipientMlkem: Uint8Array;
  /** The responder's signed prekey the handshake rests on. */
  spkId: string;
  /** When the handshake was made — at 30 days unanswered it is replaced. */
  startedAtMs: number;
  /** When the served bundle was last compared with `spkId`. */
  spkCheckedAtMs: number;
}

interface EncryptedMessage {
  header: Uint8Array;
  body: Uint8Array;
}

interface EncryptResult {
  state: RatchetSessionState;
  message: EncryptedMessage;
}

type DecryptResult =
  | {
      ok: true;
      state: RatchetSessionState;
      plaintext: Uint8Array;
      header: RatchetHeader;
      /**
       * It came on a chain the peer started AFTER one we had already been
       * receiving: the peer turned, which it does only once it has read a
       * message of ours (key confirmation uses this as the acknowledgement of its proof).
       */
      turned: boolean;
    }
  /** No header key we hold opened it: another session, or a chain long gone. */
  | { ok: false; reason: "unknown-header" }
  /**
   * The header opened under this session's keys and names another suite than
   * the session runs under. Authenticated, so not an edit in flight: a sender
   * that built it wrong. Its own fact, never "unknown header" (which would try
   * the next session) and never a bad body.
   */
  | { ok: false; reason: "suite-mismatch" }
  /**
   * The header opened under this session's keys and its version-2 layout does
   * not parse (`HeaderMalformedError`, suite 2's name). A refusal by
   * the session that recognised it — never "unknown header", which would try the
   * next session and leave the envelope waiting for one that never comes — and
   * the state is untouched.
   */
  | { ok: false; reason: "header-malformed" }
  /**
   * The header opened under this session's keys and names a suite this build
   * does not know (suite 2's name). A session runs one suite for its whole life,
   * so no newer build writes another into its header: refused, never thrown.
   */
  | { ok: false; reason: "suite-unsupported" }
  /**
   * A header announcing a turn whose ratchet keys no turn can be made with: an
   * X25519 key whose exchange with ours is degenerate (small order), or an ML-KEM
   * key that fails FIPS 203's input check (suite 2's
   * name). Refused before anything moves: the session is untouched, and the ML-KEM
   * key is never stored for the next send to fail on.
   */
  | { ok: false; reason: "ratchet-key-invalid" }
  /** The header opened but the body did not authenticate — state untouched. */
  | { ok: false; reason: "bad-body" }
  /** Beyond `MAX_SKIP_JUMP`, or a counter that went backwards. */
  | { ok: false; reason: "skip-refused"; detail: string }
  /**
   * A header announces a ratchet turn that needs our secret, and this session
   * holds none. An honest peer cannot produce one — it turns
   * again only after it has read a message of ours, and ours replaces the
   * secret — so this is named apart from `replayed`: it is not a replay, and
   * nothing about the session is wrong.
   */
  | { ok: false; reason: "ratchet-turn-unexpected" }
  /** That key was used once already; a replay does not decrypt twice. */
  | { ok: false; reason: "replayed" };

/**
 * This module runs suite 1 (version-2 headers, the per-turn ML-KEM exchange). A
 * suite-2 session is `ratchetSessionS2.ts`'s: handed suite 2, this factory says so by
 * name, never runs it with suite 1's ratchet.
 */
function suiteOne(value: unknown): number {
  const suite = requireSessionSuite(value, "ratchet session");
  if (suite !== 1) throw new SuiteMismatchError("a suite-1 ratchet session", suite, 1);
  return suite;
}

/** A short, stable name for the session a root key defines (the anti-rollback anchor's key). */
export function sessionIdFrom(rootKey: Uint8Array): string {
  return toHex(hkdfSha256(rootKey, undefined, enc.encode(SESSION_ID_LABEL), 8));
}

/**
 * A session straight out of PQXDH: a root, our first ratchet pair, the peer's
 * if we know it, and the two header keys `RK₀` gives both sides.
 */
export function sessionFromHandshake(params: {
  /** The suite of the handshake that made `rootKey`: `offer.suite`. */
  suite: number;
  rootKey: Uint8Array;
  ourKeys: RatchetKeyPair;
  peerKeys: PeerRatchetPublicKeys | null;
  /** Our first sending chain's header key — both sides derive the same pair. */
  sendHeaderKey: Uint8Array;
  /** The header key the peer's first chain will use. */
  receiveHeaderKey: Uint8Array;
  senderDeviceId: string;
  installSalt: Uint8Array;
  totalSent?: number;
  sendHighwater?: number;
  /** Set on exactly one side each; see `RatchetSessionState`. */
  confirmationSeal?: Uint8Array;
  sendConfirmation?: Uint8Array;
  expectConfirmation?: Uint8Array;
  /** See `RatchetSessionState`. */
  handshakeId?: string;
  pendingHandshake?: PendingHandshake;
}): RatchetSessionState {
  return {
    suite: suiteOne(params.suite),
    rootKey: params.rootKey,
    ourKeys: params.ourKeys,
    peerKeys: params.peerKeys,
    send: null,
    receive: null,
    nextSendHeaderKey: params.sendHeaderKey,
    nextReceiveHeaderKey: params.receiveHeaderKey,
    retiredReceiveHeaderKeys: [],
    skipped: [],
    pendingPreviousChainLength: 0,
    totalSent: params.totalSent ?? 0,
    sendHighwater: params.sendHighwater ?? 0,
    installSalt: params.installSalt,
    senderDeviceId: params.senderDeviceId,
    sessionId: sessionIdFrom(params.rootKey),
    confirmationSeal: params.confirmationSeal ?? null,
    sendConfirmation: params.sendConfirmation ?? null,
    expectConfirmation: params.expectConfirmation ?? null,
    handshakeId: params.handshakeId ?? null,
    pendingHandshake: params.pendingHandshake ?? null,
  };
}

/**
 * Encrypt one message, turning first when the direction changed.
 *
 * `freshKeys` is consumed only when a turn is needed; the caller generates it
 * behind the RNG health check rather than this module reaching for
 * randomness of its own.
 */
export function encrypt(
  state: RatchetSessionState,
  plaintext: Uint8Array,
  freshKeys: RatchetKeyPair,
  nowMs: number,
): EncryptResult {
  const peerKeys = state.peerKeys;
  if (!peerKeys) {
    throw new Error("ratchetSession: cannot send before the peer's ratchet keys are known");
  }

  let working = state;
  let send = state.send;

  if (!send) {
    const turn = turnOnSend(working.rootKey, freshKeys, peerKeys);
    send = {
      chainKey: turn.chainKey,
      // The peer already holds this key: it came from the previous turn.
      headerKey: working.nextSendHeaderKey,
      kemCiphertext: turn.kemCiphertext,
      messageNumber: 0,
      previousChainLength: working.pendingPreviousChainLength,
    };
    working = {
      ...working,
      rootKey: turn.rootKey,
      ourKeys: freshKeys,
      nextSendHeaderKey: turn.nextHeaderKey,
    };
  }

  // State that has sent FEWER messages than the anchored high-water mark
  // is restored or cloned, and sending from it would repeat a (key, nonce)
  // pair — keystream reuse and a Poly1305 forgery oracle. Refuse instead.
  //
  // The comparison is on the session total rather than the in-chain counter,
  // which resets to zero at every turn and would therefore flag every
  // legitimate direction change.
  if (working.totalSent < working.sendHighwater) {
    throw new Error(
      `ratchetSession: this state has sent ${working.totalSent} messages but the high-water mark ` +
        `is ${working.sendHighwater} — it was rolled back; re-handshake rather than reuse a keystream`,
    );
  }

  const step = stepChain(send.chainKey);
  const aead = messageAead(step.messageKey);

  // A sending chain exists only after a send drew the pair it is announced by.
  if (!working.ourKeys) {
    throw new Error("ratchetSession: a sending chain exists but the session holds no ratchet keys");
  }
  const header: RatchetHeader = {
    suite: working.suite,
    ratchetPublic: working.ourKeys.x25519Public,
    mlkemRatchetPublic: working.ourKeys.mlkemPublic,
    kemCiphertext: send.kemCiphertext,
    previousChainLength: send.previousChainLength,
    messageNumber: send.messageNumber,
    senderDeviceId: working.senderDeviceId,
  };

  return {
    state: {
      ...working,
      send: { ...send, chainKey: step.nextChainKey, messageNumber: send.messageNumber + 1 },
      totalSent: working.totalSent + 1,
      sendHighwater: Math.max(working.sendHighwater, working.totalSent + 1),
      skipped: prune(working.skipped, nowMs),
    },
    message: {
      header: sealHeader(header, send.headerKey),
      body: secretboxSeal(aead.key, aead.nonce, plaintext),
    },
  };
}

/**
 * Decrypt one message. `state` is never modified: the caller replaces it with
 * the returned one, and only when `ok`.
 */
export function decrypt(
  state: RatchetSessionState,
  message: EncryptedMessage,
  nowMs: number,
): DecryptResult {
  const candidates = headerCandidates(state);
  const opened = openOwnHeader(candidates, message);
  if (opened.kind === "not-ours") return { ok: false, reason: "unknown-header" };
  // MUTATION: `header-malformed` mapped to `unknown-header` — the opener tries the next
  //   session, answers `no-session`, and the deposit WAITS for a session instead of being
  //   refused.
  if (opened.kind === "malformed") return { ok: false, reason: "header-malformed" };
  if (opened.kind === "suite") return { ok: false, reason: opened.reason };
  const header = opened.header;
  if (header.suite !== state.suite) return { ok: false, reason: "suite-mismatch" };
  const chosen = candidates[opened.keyIndex];

  // A chain we have moved past: the key is either still buffered or gone.
  if (chosen.kind === "retired") {
    return fromBuffer(state, chosen.id as string, header, message, nowMs, false);
  }

  let working = state;
  let receive = state.receive;
  // The first chain a session receives on is the one it was born expecting;
  // only a turn past an existing receive chain says the peer read us.
  const turned = chosen.kind === "turn" && state.receive !== null;

  if (chosen.kind === "turn") {
    if (!state.ourKeys) return { ok: false, reason: "ratchet-turn-unexpected" };
    const staged = stageTurn(state, state.ourKeys, header, nowMs);
    if (!staged.ok) return staged.failure;
    working = staged.state;
    receive = staged.receive;
  }

  if (!receive) return { ok: false, reason: "unknown-header" };

  if (header.messageNumber < receive.messageNumber) {
    return fromBuffer(working, receive.chainId, header, message, nowMs, turned);
  }

  const plan = planSkip(receive.messageNumber, header.messageNumber);
  if (!plan.ok) {
    return { ok: false, reason: "skip-refused", detail: `${plan.reason} (${plan.claimed})` };
  }

  const walked = skipAhead(working.skipped, {
    chainId: receive.chainId,
    chainKey: receive.chainKey,
    currentNumber: receive.messageNumber,
    claimedNumber: header.messageNumber,
    nowMs,
  });

  const plaintext = open(message.body, walked.messageKey);
  if (!plaintext) return { ok: false, reason: "bad-body" };

  return {
    ok: true,
    header,
    plaintext,
    turned,
    state: {
      ...working,
      receive: { ...receive, chainKey: walked.chainKey, messageNumber: header.messageNumber + 1 },
      skipped: prune(walked.store, nowMs),
    },
  };
}

/**
 * Does this envelope belong to this session — would one of its header keys open
 * the header? Nothing is decrypted past the header and nothing is advanced.
 *
 * For the one question `decrypt` cannot be asked: whether a session that is
 * waiting for a key-confirmation proof should be BLAMED for an envelope that did not carry
 * it. Blame is only fair when the envelope is the session's own; one written
 * by a device we hold no session with yet says nothing about this one.
 *
 * THREE ANSWERS: "ours" (it opened and parsed), "not-ours" (no key
 * opened it), and "ours-malformed" — it opened under this session's keys and its
 * layout or suite does not parse. The last is the peer's envelope but not the
 * attributable proof failure: the caller refuses it by name and keeps the session.
 */
export function recognisesHeader(
  state: RatchetSessionState,
  message: EncryptedMessage,
): "ours" | "ours-malformed" | "not-ours" {
  const opened = openOwnHeader(headerCandidates(state), message);
  if (opened.kind === "opened") return "ours";
  if (opened.kind === "not-ours") return "not-ours";
  return "ours-malformed";
}

/**
 * The header, opened with this session's keys and read: a verdict for every
 * input a peer can send. A header that opens and does not parse is
 * `malformed`; one that names another suite, or one this build does not know,
 * is `suite`. A throw left here is a fault of this device (its own header keys
 * not the right size), never of the peer's bytes.
 */
function openOwnHeader(
  candidates: ReadonlyArray<{ key: Uint8Array }>,
  message: EncryptedMessage,
):
  | { kind: "opened"; header: RatchetHeader; keyIndex: number }
  | { kind: "not-ours" }
  | { kind: "malformed" }
  | { kind: "suite"; reason: "suite-mismatch" | "suite-unsupported" } {
  try {
    const opened = openHeader(
      message.header,
      candidates.map(c => c.key),
    );
    return opened ? { kind: "opened", ...opened } : { kind: "not-ours" };
  } catch (err) {
    if (err instanceof HeaderMalformedError) return { kind: "malformed" };
    const refusal = suiteRefusalVerdict(err);
    if (refusal === null) throw err;
    switch (refusal.kind) {
      case "mismatch":
        return { kind: "suite", reason: "suite-mismatch" };
      case "unsupported":
        return { kind: "suite", reason: "suite-unsupported" };
      // Never thrown by the header parser (a zero suite byte is its own malformed, the
      // session reader refuses no scope); either would be a header no build writes.
      case "missing":
      case "wrong-scope":
        return { kind: "malformed" };
      default:
        return unhandledSuiteRefusal(refusal);
    }
  }
}

function headerCandidates(
  state: RatchetSessionState,
): Array<{ key: Uint8Array; kind: "current" | "turn" | "retired"; id?: string }> {
  const candidates: Array<{ key: Uint8Array; kind: "current" | "turn" | "retired"; id?: string }> =
    [];
  if (state.receive) candidates.push({ key: state.receive.headerKey, kind: "current" });
  candidates.push({ key: state.nextReceiveHeaderKey, kind: "turn" });
  for (const retired of state.retiredReceiveHeaderKeys) {
    candidates.push({ key: retired.headerKey, kind: "retired", id: retired.chainId });
  }
  return candidates;
}

/** A message whose key was kept when we walked past it. Single use. */
function fromBuffer(
  state: RatchetSessionState,
  chainId: string,
  header: RatchetHeader,
  message: EncryptedMessage,
  nowMs: number,
  turned: boolean,
): DecryptResult {
  const taken = takeSkipped(state.skipped, chainId, header.messageNumber);
  if (!taken) return { ok: false, reason: "replayed" };
  const plaintext = open(message.body, taken.messageKey);
  if (!plaintext) return { ok: false, reason: "bad-body" };
  return {
    ok: true,
    header,
    plaintext,
    turned,
    state: { ...state, skipped: prune(taken.store, nowMs) },
  };
}

function open(body: Uint8Array, messageKey: Uint8Array): Uint8Array | null {
  const aead = messageAead(messageKey);
  return secretboxOpenOrNull(aead.key, aead.nonce, body);
}

type StagedTurn =
  | { ok: true; state: RatchetSessionState; receive: ReceiveChain }
  | { ok: false; failure: DecryptResult };

/**
 * Work out everything the peer's turn implies, WITHOUT committing it.
 *
 * The old receiving chain is walked to `PN` so the messages it still owed stay
 * readable, the new chain opens from the turn, and our sending chain is
 * dropped so the next send turns in reply — carrying a truthful `PN`.
 */
function stageTurn(
  state: RatchetSessionState,
  ourKeys: RatchetKeyPair,
  header: RatchetHeader,
  nowMs: number,
): StagedTurn {
  let skipped = state.skipped;

  if (state.receive && header.previousChainLength > state.receive.messageNumber) {
    const plan = planSkip(state.receive.messageNumber, header.previousChainLength);
    if (!plan.ok) {
      return {
        ok: false,
        failure: { ok: false, reason: "skip-refused", detail: `${plan.reason} on PN` },
      };
    }
    // Walk to PN - 1 and keep that key too: the old chain owes every message
    // up to and including its last.
    const tail = skipAhead(skipped, {
      chainId: state.receive.chainId,
      chainKey: state.receive.chainKey,
      currentNumber: state.receive.messageNumber,
      claimedNumber: header.previousChainLength - 1,
      nowMs,
    });
    skipped = [
      ...tail.store,
      {
        chainId: state.receive.chainId,
        messageNumber: header.previousChainLength - 1,
        messageKey: tail.messageKey,
        storedAtMs: nowMs,
      },
    ];
  }

  // The peer's ML-KEM key is stored below and encapsulated to at our next send:
  // judged now, while it is still the peer's message that is refused.
  // MUTATION: no check — a contact stores 1184 bytes of 0xFF and this device's
  //   every later send to it throws.
  if (!peerMlkemRatchetKeyUsable(header.mlkemRatchetPublic)) {
    return { ok: false, failure: { ok: false, reason: "ratchet-key-invalid" } };
  }
  let turn;
  try {
    turn = turnOnReceive(state.rootKey, ourKeys, {
      x25519Public: header.ratchetPublic,
      kemCiphertext: header.kemCiphertext,
    });
  } catch (err) {
    // A small-order ratchet key: the peer's bytes, answered by name.
    // MUTATION: rethrown — the deposit pipeline reads the throw as this device's
    //   fault and stops the mailbox page at every pull.
    if (err instanceof RatchetKeyInvalidError) {
      return { ok: false, failure: { ok: false, reason: "ratchet-key-invalid" } };
    }
    throw err;
  }

  const receive: ReceiveChain = {
    chainKey: turn.chainKey,
    // This chain's headers arrive under the key we were expecting, and the
    // turn produced the one AFTER it.
    headerKey: state.nextReceiveHeaderKey,
    messageNumber: 0,
    chainId: toHex(header.ratchetPublic),
  };

  const retired = state.receive
    ? [
        { chainId: state.receive.chainId, headerKey: state.receive.headerKey },
        ...state.retiredReceiveHeaderKeys,
      ].slice(0, 5)
    : state.retiredReceiveHeaderKeys;

  return {
    ok: true,
    receive,
    state: {
      ...state,
      rootKey: turn.rootKey,
      // The secret did its one job. Erased with the turn, committed (or
      // dropped) together with it: the state moves only after the tag passes.
      ourKeys: null,
      peerKeys: {
        x25519Public: header.ratchetPublic,
        mlkemPublic: header.mlkemRatchetPublic,
      },
      receive,
      nextReceiveHeaderKey: turn.nextHeaderKey,
      retiredReceiveHeaderKeys: retired,
      // The next send turns, and reports how long the chain it replaces was.
      pendingPreviousChainLength: state.send ? state.send.messageNumber : 0,
      send: null,
      skipped,
    },
  };
}
