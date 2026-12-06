/**
 * The suite-2 ratchet session.
 *
 * Suite 1's ratchet with the per-turn ML-KEM exchange replaced by the braid
 * (`pqBraid.ts`): the X25519 ratchet, Header Encryption, the chains, the skipped-key
 * store and every rule of the ratchet are suite 1's (`ratchetSession.ts`, whose files this
 * reuses: `ratchetChain`, `skippedKeys`), and the root turn mixes, beside the DH
 * output, the epoch secret the braid hands it (`deriveRootSuite2`).
 *
 * Every new pairwise session is suite 2 (`ACCEPTED_SESSION_SUITES`): the handshake
 * makes a suite-2 root and the direct send and session setup select this module.
 *
 * WHAT DIFFERS FROM SUITE 1:
 * - The header is version 3 (`sealHeaderS2` / `openHeaderS2`, 366 bytes sealed): the
 *   X25519 ratchet key, `PN`, `N`, the chain's `mix_epoch`, and one PQ block.
 * - The header is BOUND to the body: the body's key and nonce are derived from
 *   the message key salted with SHA-256 of the header's 326 plaintext bytes
 *   (`messageAeadS2`). A header key alone heals two chains late; the message key heals
 *   with the DH turn. So a header rewritten under a stale header key — its PQ block,
 *   `PN`, anything — fails the body, and nothing moves.
 * - A turn on send: `mixForTurn` (the braid's mixing rule), then the DH and
 *   `deriveRootSuite2` over its output and `x`; `dh_out` and `x` are erased whatever
 *   happens (`turnWith`). The chain's `mix_epoch` rides in every header of it. The
 *   session's FIRST chain is the initiator's, out of the handshake: it carries
 *   `mix_epoch` 0 and asks the braid nothing; a responder sends only after it received.
 * - Every message sealed takes ONE `nextBlock`: the block is in the header, and the
 *   braid state moves with the session state the caller commits with the sealed bytes
 *   (a retry resends the bytes and calls nothing).
 * - A message received is AUTHENTICATED before the braid reads its block: the braid's state moves, and the braid names a refusal or a failure, only for a
 *   message whose body opened. Then `receiveMessage` (the braid's one entry point: the
 *   turn's `mix_epoch` first, the block second), with `turn` only on the first message
 *   of a new peer chain — the responder's first chain included, which the initiator's
 *   braid counts as the session's first round trip; never the handshake's
 *   chain. What IS read before the body, on the header key's word alone: the header's layout and its block's shape (the parser), `PN` and `N`
 *   (the skip bounds, checked before any key is derived), which header key opened it,
 *   a turn's ratchet key (its DH) and a turn's `mix_epoch` (the root it names keys the
 *   body). A refusal of any of these is `authenticated: false` in the result, and so is
 *   `bad-body`; the replacement counts only authenticated refusals. Every later message of a chain
 *   must carry the chain's `mix_epoch` (judged once the body opened), previous chains
 *   read from skipped keys included. The peer's first chain must carry 0. The braid's
 *   state, the root and the chain move together.
 * - A header that opens and does not parse, and a ratchet key whose DH is degenerate,
 *   are refusals by name (`pq-block-malformed`, `header-malformed`, `suite-mismatch`,
 *   `suite-unsupported`, `ratchet-key-invalid`), never a throw.
 * - The state is version 6 (`ratchetSessionWire.ts`, `serializeSessionS2` /
 *   `parseSessionS2`), with the braid in it.
 */

import { agree, DegenerateAgreementError } from "./pqxdh";
import {
  acceptTurn,
  mixForTurn,
  nextBlock,
  receiveMessage,
  newBraid,
  type BraidCrypto,
  type BraidEvent,
  type BraidState,
  type MessageRefusal,
  type SessionRole,
} from "./pqBraid";
import { stepChain } from "./ratchetChain";
import {
  HeaderMalformedError,
  headerPlaintextS2,
  decodeHeaderS2,
  openHeaderBoxS2,
  openHeaderS2,
  sealHeaderS2,
  type RatchetHeaderS2,
} from "./ratchetHeader";
import { deriveRootSuite2 } from "./ratchetRoot";
import { sessionIdFrom, type PendingHandshake } from "./ratchetSession";
import { planSkip, prune, skipAhead, takeSkipped, type SkippedKeyStore } from "./skippedKeys";
import { toHex } from "../utils/encoding";
import {
  requireSessionSuite,
  SuiteMismatchError,
  suiteRefusalVerdict,
  unhandledSuiteRefusal,
} from "./cipherSuite";
import { hkdfSha256, secretboxOpenOrNull, secretboxSeal, sha256 } from "@/data/crypto/core";

const enc = new TextEncoder();

/** Suite 2's ratchet pair: X25519 only (64 bytes). */
export interface X25519RatchetPair {
  x25519Secret: Uint8Array;
  x25519Public: Uint8Array;
}

export interface SendChainS2 {
  chainKey: Uint8Array;
  headerKey: Uint8Array;
  messageNumber: number;
  previousChainLength: number;
  /** The epoch this chain's turn mixed (0 for none): in every header of it. */
  mixEpoch: number;
}

export interface ReceiveChainS2 {
  chainKey: Uint8Array;
  headerKey: Uint8Array;
  messageNumber: number;
  /** The sender's ratchet key for this chain, hex — the skipped store's key. */
  chainId: string;
  /** The chain's `mix_epoch`: a later header of the chain naming another is refused. */
  mixEpoch: number;
}

export interface RatchetSessionStateS2 {
  suite: 2;
  /** Which side of the handshake this is: the braid's roles follow from it. */
  role: SessionRole;
  rootKey: Uint8Array;
  /** Our X25519 ratchet pair, erased once a receive turn used it, as suite 1. */
  ourKeys: X25519RatchetPair | null; // gitleaks:allow
  /** The peer's current X25519 ratchet key. */
  peerRatchetPublic: Uint8Array | null;
  send: SendChainS2 | null;
  receive: ReceiveChainS2 | null;
  nextSendHeaderKey: Uint8Array;
  nextReceiveHeaderKey: Uint8Array;
  /** Chains moved past, with their `mix_epoch`, so a late message still opens and is held to it. */
  retiredReceiveHeaderKeys: ReadonlyArray<{
    chainId: string;
    headerKey: Uint8Array;
    mixEpoch: number;
  }>;
  skipped: SkippedKeyStore;
  pendingPreviousChainLength: number;
  totalSent: number;
  sendHighwater: number;
  installSalt: Uint8Array;
  senderDeviceId: string;
  /** `sessionIdFrom(RK₀)`: 16 hex characters, the anti-rollback anchor's key; the braid holds the 8 bytes. */
  sessionId: string;
  /** The braid: its session id is `sessionId`'s 8 bytes, its role `role`. */
  braid: BraidState;
  confirmationSeal: Uint8Array | null;
  sendConfirmation: Uint8Array | null;
  expectConfirmation: Uint8Array | null;
  handshakeId: string | null;
  pendingHandshake: PendingHandshake | null;
}

interface EncryptedMessage {
  header: Uint8Array;
  body: Uint8Array;
}

export type DecryptResultS2 =
  | {
      ok: true;
      state: RatchetSessionStateS2;
      plaintext: Uint8Array;
      header: RatchetHeaderS2;
      turned: boolean;
      /** What the braid did with the message's block (a named failure among them). */
      braid: BraidEvent[];
    }
  /**
   * A refusal, nothing moved. `authenticated` says whether the message's body opened
   * before it was refused: true only for a later message's `mix_epoch` and
   * for the braid's own refusals, which are of a message the peer wrote; false for every
   * refusal answered on the header key's word alone — the layout, the block's shape, a
   * turn's `mix_epoch`, `PN` / `N`, the ratchet key — and for `bad-body` itself. The
   * replacement counts only authenticated refusals toward a replacement or a blame.
   */
  | { ok: false; reason: RefusalReasonS2; authenticated: boolean; detail?: string };

/** Why `decryptS2` refused (`DecryptResultS2`). */
export type RefusalReasonS2 =
  | "unknown-header"
  | "suite-mismatch"
  | "bad-body"
  /** The message has no body to open (the envelope reader's to prevent; named, never thrown). */
  | "body-missing"
  | "skip-refused"
  | "ratchet-turn-unexpected"
  | "replayed"
  /** The header opened and its version-3 layout is refused (not the block's shape). */
  | "header-malformed"
  /** The header opened and names a suite this build does not know. */
  | "suite-unsupported"
  /** A turn's ratchet key whose DH with ours is degenerate (small order). */
  | "ratchet-key-invalid"
  /** The braid refused the header's `mix_epoch` or its block. */
  | MessageRefusal;

const SUITE_2 = 2;

/** A suite-2 session straight out of a (suite-2) handshake. */
export function sessionFromHandshakeS2(params: {
  suite: number;
  role: SessionRole;
  rootKey: Uint8Array;
  ourKeys: X25519RatchetPair; // gitleaks:allow
  peerRatchetPublic: Uint8Array | null;
  sendHeaderKey: Uint8Array;
  receiveHeaderKey: Uint8Array;
  senderDeviceId: string;
  installSalt: Uint8Array;
  confirmationSeal?: Uint8Array;
  sendConfirmation?: Uint8Array;
  expectConfirmation?: Uint8Array;
  handshakeId?: string;
  pendingHandshake?: PendingHandshake;
}): RatchetSessionStateS2 {
  const suite = requireSessionSuite(params.suite, "ratchet session");
  if (suite !== SUITE_2) throw new SuiteMismatchError("a suite-2 ratchet session", suite, SUITE_2);
  const sessionId = sessionIdFrom(params.rootKey);
  return {
    suite: SUITE_2,
    role: params.role,
    rootKey: params.rootKey,
    ourKeys: params.ourKeys,
    peerRatchetPublic: params.peerRatchetPublic,
    send: null,
    receive: null,
    nextSendHeaderKey: params.sendHeaderKey,
    nextReceiveHeaderKey: params.receiveHeaderKey,
    retiredReceiveHeaderKeys: [],
    skipped: [],
    pendingPreviousChainLength: 0,
    totalSent: 0,
    sendHighwater: 0,
    installSalt: params.installSalt,
    senderDeviceId: params.senderDeviceId,
    sessionId,
    braid: newBraid(params.role, sessionIdBytes(sessionId)),
    confirmationSeal: params.confirmationSeal ?? null,
    sendConfirmation: params.sendConfirmation ?? null,
    expectConfirmation: params.expectConfirmation ?? null,
    handshakeId: params.handshakeId ?? null,
    pendingHandshake: params.pendingHandshake ?? null,
  };
}

/** The 8 bytes of a session id kept as 16 hex characters (`sessionIdFrom`). */
export function sessionIdBytes(sessionId: string): Uint8Array {
  if (!/^[0-9a-f]{16}$/.test(sessionId)) {
    throw new Error("ratchetSessionS2: a session id is 16 lowercase hex characters");
  }
  const out = new Uint8Array(8);
  for (let i = 0; i < 8; i++) out[i] = parseInt(sessionId.slice(2 * i, 2 * i + 2), 16);
  return out;
}

/** The label of suite 2's body AEAD: suite 1's `messageAead` takes no header. */
const AEAD_LABEL_S2 = "anchat-msg-aead-s2-v1";

/**
 * Suite 2's body key and nonce: `HKDF(message_key, salt =
 * SHA-256(header plaintext), info = "anchat-msg-aead-s2-v1", 56)`, the key the first 32
 * bytes and the nonce the last 24. Derived together, as suite 1's, so the nonce is
 * never chosen apart from its key; salted with the header, so a body opens only under
 * the very header its sender wrote.
 */
export function messageAeadS2(
  messageKey: Uint8Array,
  headerPlaintext: Uint8Array,
): { key: Uint8Array; nonce: Uint8Array } {
  if (!(messageKey instanceof Uint8Array) || messageKey.length !== 32) {
    throw new Error("ratchetSessionS2: a message key is 32 bytes");
  }
  const material = hkdfSha256(messageKey, sha256(headerPlaintext), enc.encode(AEAD_LABEL_S2), 56);
  return { key: material.slice(0, 32), nonce: material.slice(32) };
}

function openBody(
  body: Uint8Array,
  messageKey: Uint8Array,
  headerPlaintext: Uint8Array,
): Uint8Array | null {
  const aead = messageAeadS2(messageKey, headerPlaintext);
  return secretboxOpenOrNull(aead.key, aead.nonce, body);
}

/**
 * The suite-2 root turn: the DH, then `deriveRootSuite2` over its output and `x`;
 * `dh_out` and `x` erased on every path, a refused DH included.
 */
function turnWith(
  rootKey: Uint8Array,
  ourSecret: Uint8Array,
  peerPublic: Uint8Array,
  mixEpoch: number,
  x: Uint8Array,
) {
  let dhOut: Uint8Array | null = null;
  try {
    dhOut = agree("ratchet DH", ourSecret, peerPublic);
    return deriveRootSuite2(rootKey, dhOut, mixEpoch, x);
  } finally {
    dhOut?.fill(0);
    x.fill(0);
  }
}

/**
 * Encrypt one message: turn first when the direction changed (mixing what the braid
 * says), step the chain, take the braid's ONE block for this message, seal the header,
 * and seal the body under the message key salted with that header.
 */
export function encryptS2(
  state: RatchetSessionStateS2,
  plaintext: Uint8Array,
  freshKeys: X25519RatchetPair,
  crypto: BraidCrypto,
  nowMs: number,
): { state: RatchetSessionStateS2; message: EncryptedMessage } {
  if (!state.peerRatchetPublic) {
    throw new Error("ratchetSessionS2: cannot send before the peer's ratchet key is known");
  }
  let working = state;
  let send = state.send;
  let braid = state.braid;

  if (!send) {
    // The session's first chain is the initiator's, out of the handshake: it mixes
    // nothing and asks the braid nothing. A responder's first chain is a turn
    // onto the initiator's, so it sends only after it has received.
    const firstChain = state.receive === null;
    if (firstChain && state.role !== "initiator") {
      throw new Error(
        "ratchetSessionS2: a responder sends only after it has received the initiator's first chain",
      );
    }
    let mixEpoch = 0;
    let x: Uint8Array = new Uint8Array(32);
    if (!firstChain) {
      const mixed = mixForTurn(braid);
      braid = mixed.state;
      mixEpoch = mixed.mixEpoch;
      x = mixed.x;
    }
    const turn = turnWith(
      working.rootKey,
      freshKeys.x25519Secret,
      state.peerRatchetPublic,
      mixEpoch,
      x,
    );
    send = {
      chainKey: turn.chainKey,
      headerKey: working.nextSendHeaderKey,
      messageNumber: 0,
      previousChainLength: working.pendingPreviousChainLength,
      mixEpoch,
    };
    working = {
      ...working,
      rootKey: turn.rootKey,
      ourKeys: freshKeys,
      nextSendHeaderKey: turn.nextHeaderKey,
    };
  }

  // The anti-rollback anchor, as suite 1: a rolled-back state never repeats a keystream.
  if (working.totalSent < working.sendHighwater) {
    throw new Error(
      `ratchetSessionS2: this state has sent ${working.totalSent} messages but the high-water mark ` +
        `is ${working.sendHighwater} — it was rolled back; re-handshake rather than reuse a keystream`,
    );
  }
  if (!working.ourKeys) {
    throw new Error(
      "ratchetSessionS2: a sending chain exists but the session holds no ratchet keys",
    );
  }

  // One block per sealed message: it rides this header, and the braid's state
  // moves with the state the caller commits with these bytes.
  const block = nextBlock(braid, crypto);
  const step = stepChain(send.chainKey);
  const header: RatchetHeaderS2 = {
    suite: SUITE_2,
    ratchetPublic: working.ourKeys.x25519Public,
    previousChainLength: send.previousChainLength,
    messageNumber: send.messageNumber,
    mixEpoch: send.mixEpoch,
    pq: block.block,
    senderDeviceId: working.senderDeviceId,
  };
  const aead = messageAeadS2(step.messageKey, headerPlaintextS2(header));
  return {
    state: {
      ...working,
      braid: block.state,
      send: { ...send, chainKey: step.nextChainKey, messageNumber: send.messageNumber + 1 },
      totalSent: working.totalSent + 1,
      sendHighwater: Math.max(working.sendHighwater, working.totalSent + 1),
      skipped: prune(working.skipped, nowMs),
    },
    message: {
      header: sealHeaderS2(header, send.headerKey),
      body: secretboxSeal(aead.key, aead.nonce, plaintext),
    },
  };
}

type Candidate =
  | { key: Uint8Array; kind: "current" }
  | { key: Uint8Array; kind: "turn" }
  | { key: Uint8Array; kind: "retired"; id: string; mixEpoch: number };

function headerCandidates(state: RatchetSessionStateS2): Candidate[] {
  const out: Candidate[] = [];
  if (state.receive) out.push({ key: state.receive.headerKey, kind: "current" });
  out.push({ key: state.nextReceiveHeaderKey, kind: "turn" });
  for (const r of state.retiredReceiveHeaderKeys) {
    out.push({ key: r.headerKey, kind: "retired", id: r.chainId, mixEpoch: r.mixEpoch });
  }
  return out;
}

/**
 * Does the header belong to this session (the blame loop)? The same three
 * answers as suite 1's `recognisesHeader`: "ours" (a key opened it
 * and it parses), "not-ours" (no key opened it), and "ours-malformed" (it opened under
 * this session's keys and does not parse — the peer's envelope, refused by name with the
 * session kept, never the attributable proof failure). Never throws for any message;
 * a throw left is a fault of this device (its own header keys), as in suite 1.
 * MUTATION: the box alone asked — a header that opens and does not parse is read as
 *   "ours", and a session awaiting its proof is blamed and forgotten for it.
 */
export function recognisesHeaderS2(
  state: RatchetSessionStateS2,
  message: EncryptedMessage,
): "ours" | "ours-malformed" | "not-ours" {
  const box = openHeaderBoxS2(
    message?.header,
    headerCandidates(state).map(c => c.key),
  );
  if (box === null) return "not-ours";
  try {
    decodeHeaderS2(box.plaintext);
  } catch (err) {
    if (headerRefusal(err) !== null) return "ours-malformed";
    throw err;
  }
  return "ours";
}

/** The refusal a header that opened and did not parse is answered with, by its error. */
function headerRefusal(err: unknown): DecryptResultS2 | null {
  if (err instanceof HeaderMalformedError) {
    return {
      ok: false,
      reason: err.block ? "pq-block-malformed" : "header-malformed",
      authenticated: false,
    };
  }
  const refusal = suiteRefusalVerdict(err);
  if (refusal === null) return null;
  switch (refusal.kind) {
    case "mismatch":
      return { ok: false, reason: "suite-mismatch", authenticated: false };
    case "unsupported":
      return { ok: false, reason: "suite-unsupported", authenticated: false };
    // The header parser reads the suite byte with the session reader, which never
    // refuses a scope, and names a zero byte malformed itself; either, if it came, is a
    // header no build writes.
    case "missing":
    case "wrong-scope":
      return { ok: false, reason: "header-malformed", authenticated: false };
    default:
      return unhandledSuiteRefusal(refusal);
  }
}

interface Opened {
  header: RatchetHeaderS2;
  plaintext: Uint8Array;
  message: EncryptedMessage;
}

/**
 * Decrypt one message. `state` is never modified: the caller replaces it with the
 * returned one, and only when `ok` — the braid's state, the root and the chain
 * together.
 */
export function decryptS2(
  state: RatchetSessionStateS2,
  message: EncryptedMessage,
  crypto: BraidCrypto,
  nowMs: number,
): DecryptResultS2 {
  if (!(message?.body instanceof Uint8Array)) {
    return { ok: false, reason: "body-missing", authenticated: false };
  }
  const candidates = headerCandidates(state);
  let opened: ReturnType<typeof openHeaderS2>;
  try {
    opened = openHeaderS2(
      message.header,
      candidates.map(c => c.key),
    );
  } catch (err) {
    const refusal = headerRefusal(err);
    if (refusal) return refusal;
    throw err;
  }
  if (!opened) return { ok: false, reason: "unknown-header", authenticated: false };
  const got: Opened = { header: opened.header, plaintext: opened.plaintext, message };
  const chosen = candidates[opened.keyIndex];
  if (chosen.kind === "retired") {
    return fromBuffer(state, chosen.id, chosen.mixEpoch, got, crypto, nowMs);
  }
  if (chosen.kind === "turn") return receiveTurn(state, got, crypto, nowMs);

  const receive = state.receive!;
  if (got.header.messageNumber < receive.messageNumber) {
    return fromBuffer(state, receive.chainId, receive.mixEpoch, got, crypto, nowMs);
  }
  const walked = walk(state.skipped, receive, got.header.messageNumber, nowMs);
  if (!walked.ok) return walked.failure;
  const plaintext = openBody(message.body, walked.messageKey, got.plaintext);
  if (!plaintext) return { ok: false, reason: "bad-body", authenticated: false };
  // Authenticated: the header is the sender's. Every message of a chain carries the
  // chain's mix_epoch, then the block.
  if (got.header.mixEpoch !== receive.mixEpoch)
    return { ok: false, reason: "pq-mix-refused", authenticated: true };
  const braid = receiveMessage(state.braid, null, got.header.pq, crypto);
  if (!braid.ok) return { ok: false, reason: braid.reason, authenticated: true };
  return {
    ok: true,
    header: got.header,
    plaintext,
    turned: false,
    braid: braid.events,
    state: {
      ...state,
      braid: braid.state,
      receive: {
        ...receive,
        chainKey: walked.chainKey,
        messageNumber: got.header.messageNumber + 1,
      },
      skipped: prune(walked.store, nowMs),
    },
  };
}

type Walked =
  | { ok: true; messageKey: Uint8Array; chainKey: Uint8Array; store: SkippedKeyStore }
  | { ok: false; failure: DecryptResultS2 };

/** Walk a receive chain to message `n`, the keys passed stored (staged). */
function walk(skipped: SkippedKeyStore, receive: ReceiveChainS2, n: number, nowMs: number): Walked {
  const plan = planSkip(receive.messageNumber, n);
  if (!plan.ok) {
    return {
      ok: false,
      failure: {
        ok: false,
        reason: "skip-refused",
        authenticated: false,
        detail: `${plan.reason} (${plan.claimed})`,
      },
    };
  }
  const walked = skipAhead(skipped, {
    chainId: receive.chainId,
    chainKey: receive.chainKey,
    currentNumber: receive.messageNumber,
    claimedNumber: n,
    nowMs,
  });
  return {
    ok: true,
    messageKey: walked.messageKey,
    chainKey: walked.chainKey,
    store: walked.store,
  };
}

/**
 * The first message seen of a new peer chain. Its `mix_epoch` is taken first (the root
 * it names keys the body), then the turn is staged, then the body is opened under the
 * header it came with, and only then does the braid read the block — from one state,
 * the turn before the block (`receiveMessage`).
 */
function receiveTurn(
  state: RatchetSessionStateS2,
  got: Opened,
  crypto: BraidCrypto,
  nowMs: number,
): DecryptResultS2 {
  if (!state.ourKeys) return { ok: false, reason: "ratchet-turn-unexpected", authenticated: false };
  const header = got.header;
  // The peer's first chain carries mix_epoch 0: nothing can be mixed before it. For the
  // responder it is the handshake's chain, no turn for the braid; for the initiator it is
  // the responder's first chain, a turn onto the handshake's, and the braid takes it as
  // one (`{ mixEpoch: 0 }`): it is the session's first round trip.
  const firstChain = state.receive === null;
  const handshakeChain = firstChain && state.role === "responder";
  let x: Uint8Array;
  if (firstChain) {
    if (header.mixEpoch !== 0) return { ok: false, reason: "pq-mix-refused", authenticated: false };
    x = new Uint8Array(32);
  } else {
    const accepted = acceptTurn(state.braid, header.mixEpoch);
    if (!accepted.ok) return { ok: false, reason: accepted.reason, authenticated: false };
    x = accepted.x;
  }
  let staged: StagedTurn;
  try {
    staged = stageTurn(state, state.ourKeys, header, x, nowMs);
  } catch (err) {
    if (err instanceof DegenerateAgreementError) {
      return { ok: false, reason: "ratchet-key-invalid", authenticated: false };
    }
    throw err;
  } finally {
    // Erased on every path, the PN refusal before the DH included (T-2 m9).
    x.fill(0);
  }
  if (!staged.ok) return staged.failure;
  const receive = staged.receive;
  const walked = walk(staged.state.skipped, receive, header.messageNumber, nowMs);
  if (!walked.ok) return walked.failure;
  const plaintext = openBody(got.message.body, walked.messageKey, got.plaintext);
  if (!plaintext) return { ok: false, reason: "bad-body", authenticated: false };
  // Authenticated. The braid, from the state it was in: the turn, then the block.
  const braid = receiveMessage(
    state.braid,
    handshakeChain ? null : { mixEpoch: header.mixEpoch },
    header.pq,
    crypto,
  );
  if (!braid.ok) return { ok: false, reason: braid.reason, authenticated: true };
  braid.x?.fill(0);
  return {
    ok: true,
    header,
    plaintext,
    turned: !firstChain,
    braid: braid.events,
    state: {
      ...staged.state,
      braid: braid.state,
      receive: { ...receive, chainKey: walked.chainKey, messageNumber: header.messageNumber + 1 },
      skipped: prune(walked.store, nowMs),
    },
  };
}

/**
 * A late message, from the skipped-key store: its body first, then its chain's
 * `mix_epoch`, then its block (applied if its epoch is still current, idempotently;
 * an older epoch's is ignored).
 */
function fromBuffer(
  state: RatchetSessionStateS2,
  chainId: string,
  chainMix: number,
  got: Opened,
  crypto: BraidCrypto,
  nowMs: number,
): DecryptResultS2 {
  const taken = takeSkipped(state.skipped, chainId, got.header.messageNumber);
  if (!taken) return { ok: false, reason: "replayed", authenticated: false };
  const plaintext = openBody(got.message.body, taken.messageKey, got.plaintext);
  if (!plaintext) return { ok: false, reason: "bad-body", authenticated: false };
  if (got.header.mixEpoch !== chainMix)
    return { ok: false, reason: "pq-mix-refused", authenticated: true };
  const braid = receiveMessage(state.braid, null, got.header.pq, crypto);
  if (!braid.ok) return { ok: false, reason: braid.reason, authenticated: true };
  return {
    ok: true,
    header: got.header,
    plaintext,
    turned: false,
    braid: braid.events,
    state: { ...state, braid: braid.state, skipped: prune(taken.store, nowMs) },
  };
}

type StagedTurn =
  | { ok: true; state: RatchetSessionStateS2; receive: ReceiveChainS2 }
  | { ok: false; failure: DecryptResultS2 };

/** Suite 2 keeps at most this many chains moved past, as suite 1. */
const RETIRED_CHAINS = 5;

/** The peer's turn, staged and not committed, as suite 1's `stageTurn`. */
function stageTurn(
  state: RatchetSessionStateS2,
  ourKeys: X25519RatchetPair,
  header: RatchetHeaderS2,
  x: Uint8Array,
  nowMs: number,
): StagedTurn {
  let skipped = state.skipped;
  if (state.receive && header.previousChainLength > state.receive.messageNumber) {
    const plan = planSkip(state.receive.messageNumber, header.previousChainLength);
    if (!plan.ok) {
      return {
        ok: false,
        failure: {
          ok: false,
          reason: "skip-refused",
          authenticated: false,
          detail: `${plan.reason} on PN`,
        },
      };
    }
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
  const turn = turnWith(
    state.rootKey,
    ourKeys.x25519Secret,
    header.ratchetPublic,
    header.mixEpoch,
    x,
  );
  const receive: ReceiveChainS2 = {
    chainKey: turn.chainKey,
    headerKey: state.nextReceiveHeaderKey,
    messageNumber: 0,
    chainId: toHex(header.ratchetPublic),
    mixEpoch: header.mixEpoch,
  };
  const retired = state.receive
    ? [
        {
          chainId: state.receive.chainId,
          headerKey: state.receive.headerKey,
          mixEpoch: state.receive.mixEpoch,
        },
        ...state.retiredReceiveHeaderKeys,
      ].slice(0, RETIRED_CHAINS)
    : state.retiredReceiveHeaderKeys;
  return {
    ok: true,
    receive,
    state: {
      ...state,
      rootKey: turn.rootKey,
      ourKeys: null,
      peerRatchetPublic: header.ratchetPublic,
      receive,
      nextReceiveHeaderKey: turn.nextHeaderKey,
      retiredReceiveHeaderKeys: retired,
      pendingPreviousChainLength: state.send ? state.send.messageNumber : 0,
      send: null,
      skipped,
    },
  };
}
