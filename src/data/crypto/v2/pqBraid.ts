/**
 * The braid: suite 2's sparse post-quantum key agreement, as a pure module.
 *
 * WHAT IT IS. One ML-KEM-768 exchange per EPOCH, its encapsulation key and its
 * ciphertext cut into 192-byte erasure-coded codewords, one in the header of every
 * message (the ML-KEM Braid). When both sides hold an
 * epoch's secret, the next turn mixes it into the root (`deriveRootSuite2`,
 * `ratchetRoot.ts`). This module is the braid's whole state machine and
 * nothing else: it never touches the ratchet, a header, a database or the network.
 * The suite-2 ratchet (`ratchetSessionS2.ts`) calls it.
 *
 * PURE. Every function takes a state and returns a NEW one; the state it was given
 * is never changed. So a caller that refuses the message after the braid answered
 * (the AEAD did not open) keeps the old state by doing nothing, and a refusal
 * here (`ok: false`) leaves the caller nothing to undo. The randomness and the
 * primitives come in through `BraidCrypto` (`braidCoreCrypto` is the core's), so a
 * scripted session is reproducible (V6).
 *
 * THE CALLER'S CONTRACT. Sending: on a send that turns,
 * `mixForTurn` BEFORE `nextBlock`, and the `mix_epoch` it answered is the send chain's,
 * in every header of that chain. Receiving one authenticated message: ONE call,
 * `receiveMessage(state, turn, block)` — `turn` is `{ mixEpoch }` on the first message
 * seen of a new peer chain and `null` otherwise — which takes the turn first and the
 * block second, from one state, and answers one state to commit (with the `x` the root
 * turn needs) or a refusal that moves nothing (the order is the module's,
 * never the caller's). The order is load-bearing: the first `KEY` codeword of epoch
 * `e+1` rides the very turn that mixes `e`, and the block's door refuses (`pq-kind`) a
 * `KEY` of an epoch whose predecessor is not mixed on this side — a gate the peer
 * passed; taken in the other order, every later message of that chain would be
 * refused. `acceptTurn` and `receiveBlock` stay exported as the steps it is made of,
 * for the specs; a caller uses `receiveMessage`. The handshake's chain (the
 * initiator's first) is no turn: its `mix_epoch` is 0 and `turn` is `null`. One `nextBlock` per sealed message: a seal
 * that fails drops the state it returned; a retry resends the same bytes.
 *
 * ROLES. Epoch 0 is the handshake. In epoch `e` ≥ 1 the KEY OWNER `K(e)`
 * is the session's initiator for odd `e` and its responder for even `e`; the other
 * side is the ENCAPSULATOR `E(e)`. No message names a role: each side derives it
 * from the epoch number.
 *
 * STREAMS. `KEY` (sent by `K(e)`, 7 chunks): `ρ ∥ H(ek) ∥ t̂ ∥ 0×128`.
 * `C1` (`E(e)`, 5 chunks): `c1`. `C2` (`E(e)`, 1 chunk): `c2 ∥ mac_e ∥ 0×32`. The
 * pads are canonical: zero after decoding, else `pq-chunk-malformed`.
 *
 * SCHEDULES, fixed by the state, never chosen:
 * - `K(e)`: `none` until its key pair is sampled (the GATE: only once epoch `e − 1` is
 *   mixed on its side); then `KEY` codewords in index order until it has authenticated
 *   a `C2` codeword; then `none` until it decapsulates; then it is `E(e+1)` and its
 *   `none` names epoch `e+1` — the NOTICE.
 * - `E(e)`: `none` while `ρ ∥ H(ek)` is unknown; `C1` while `C2` is not ready; once it
 *   is, `C1` until five distinct `C1` codewords have been sent, then `C2`, then `C1`
 *   and `C2` alternately, until it authenticates the notice.
 *
 * MIXING. A side holds at most ONE unmixed epoch secret (the gate makes it
 * so). At a send that turns, `mixForTurn` mixes it when the peer is known to hold it
 * (`K(e)`: at decapsulation, the confirmed `mac_e` proves it; `E(e)`: at the notice);
 * at a received turn, `acceptTurn` takes `mix_epoch` only as 0 or `last_mixed + 1`
 * with that secret held — `pq-mix-refused` otherwise, the state untouched.
 *
 * FAILURES are named, and end the braid of the session: `pq-ek-mismatch`,
 * `pq-ek-invalid`, `pq-c1-mismatch` (at `E(e)`), `pq-epoch-confirmation-failed`
 * (at `K(e)`), `pq-chunk-malformed`. The message that carried it is delivered; the
 * epoch is never mixed; the session is to be replaced. A block a sender's
 * role never writes is refused (`pq-epoch-ahead`, `pq-kind`, `pq-block-malformed`).
 * `pq-epoch-stalled` (`isStalled`): the peer has opened
 * `PQ_STALL_ROUND_TRIPS` (32) chains in this epoch, each answering a chain of ours begun
 * in this epoch, and the epoch is not complete. A ROUND TRIP is the unit, never a
 * message: a side turns only after reading the peer's newest chain, so a peer chain that
 * answers our chain proves the peer read at least one message of it — a network can
 * delay, reorder or drop, it cannot make one. One-way traffic, a burst of any length and
 * a direction held back make none. Counted in `acceptTurn` (the turn, not the block), so
 * a peer whose blocks keep naming the previous epoch is counted too.
 *
 * BOUNDS. Only the current epoch's codewords, only the streams the side's
 * role receives, at most `k` distinct per stream (7 as `E(e)`; 5 + 1 as `K(e)`): a
 * stream is decoded the moment it has `k`, and a codeword beyond is dropped.
 *
 * ERASURE. The seed at decapsulation; `m` once `c2` is made; `s_e` when the
 * turn mixing it is committed (the caller commits the state `mixForTurn` /
 * `acceptTurn` return); `KEY`, `c1`, `C2` and every held codeword when the epoch ends
 * for this side. Here that is "dropped from the state": JavaScript cannot wipe a
 * buffer it has handed to a garbage collector.
 */

import {
  hkdfSha256,
  hmacSha256,
  mlkem768DecapsulateParts,
  mlkem768Encapsulate1,
  mlkem768Encapsulate2,
  mlkem768SplitKeyFromSeed,
  PqC1MismatchError,
  PqEkInvalidError,
  PqEkMismatchError,
  randomBytes,
  rsDecode,
  rsEncode,
  sha256,
  type RsCodeword,
} from "@/data/crypto/core";
import { constantTimeEqual } from "@/data/crypto/utils/encoding";

/** The bytes of one chunk and one codeword. */
export const PQ_CHUNK_BYTES = 192;
/**
 * Round trips within one epoch, not completed, before the session is
 * `pq-epoch-stalled`. An honest epoch takes at most 10 in order without loss and 13 to 15
 * in the worst lossy case found (codeword 0 lost, single-message chains): 32 is twice the
 * one and three times the other.
 */
export const PQ_STALL_ROUND_TRIPS = 32;
/** The session id the transcript binds: 8 bytes of HKDF(RK₀) (`sessionIdFrom`). */
export const SESSION_ID_BYTES = 8;

/** `pq_kind`. */
export const PQ_KIND = { NONE: 0, KEY: 1, C1: 2, C2: 3 } as const;
export type PqKind = (typeof PQ_KIND)[keyof typeof PQ_KIND];

/** One PQ block, as every suite-2 header carries exactly one. */
export interface PqBlock {
  /** `pq_epoch` (u32). */
  epoch: number;
  kind: PqKind;
  /** `pq_index` (u16); 0 for `none`. */
  index: number;
  /** 192 bytes; zero for `none`. */
  chunk: Uint8Array;
}

/** Data chunks of each stream. */
const KEY_CHUNKS = 7;
const C1_CHUNKS = 5;
const KEY_BYTES = KEY_CHUNKS * PQ_CHUNK_BYTES; // 1344
const HEADER_BYTES = 64;
const VECTOR_BYTES = 1152;
const C1_BYTES = 960;
const C2_BYTES = 128;
const MAC_BYTES = 32;
const SECRET_BYTES = 32;
const INDEX_SPAN = 0x10000; // indices wrap at 65 536

const LABEL_TRANSCRIPT = "anchat-pq-epoch-transcript-v1";
const LABEL_SECRET = "anchat-pq-epoch-v1";
const LABEL_MAC = "anchat-pq-epoch-mac-v1";

const utf8 = new TextEncoder();
const ZERO_SECRET = new Uint8Array(SECRET_BYTES);

// ---------------------------------------------------------------------------
// The epoch secret, bound and confirmed. V3.

export interface EpochExchange {
  /** The session id, 8 raw bytes. */
  sessionId: Uint8Array;
  epoch: number;
  /** `ρ`, 32 bytes. */
  rho: Uint8Array;
  /** `H(ek)`, 32 bytes. */
  ekHash: Uint8Array;
  /** 960 bytes. */
  c1: Uint8Array;
  /** 128 bytes. */
  c2: Uint8Array;
}

function requireLength(what: string, b: Uint8Array, n: number): void {
  if (!(b instanceof Uint8Array) || b.length !== n) {
    throw new Error(
      `pqBraid: ${what} must be ${n} bytes, got ${b instanceof Uint8Array ? b.length : typeof b}`,
    );
  }
}

function u32be(n: number): Uint8Array {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) {
    throw new Error(`pqBraid: ${String(n)} is not a u32`);
  }
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n);
  return b;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/**
 * `H_e = SHA-256("anchat-pq-epoch-transcript-v1" ∥ session_id ∥ u32be(e) ∥ ρ ∥ H(ek)
 * ∥ c1 ∥ c2)`: the exchange, the session and the epoch, so `s_e` binds all of them
 * (ML-KEM's `K` does not bind the ciphertext: C1, C8).
 */
export function epochTranscriptHash(x: EpochExchange): Uint8Array {
  requireLength("session id", x.sessionId, SESSION_ID_BYTES);
  requireLength("rho", x.rho, 32);
  requireLength("H(ek)", x.ekHash, 32);
  requireLength("c1", x.c1, C1_BYTES);
  requireLength("c2", x.c2, C2_BYTES);
  return sha256(
    concat([
      utf8.encode(LABEL_TRANSCRIPT),
      x.sessionId,
      u32be(x.epoch),
      x.rho,
      x.ekHash,
      x.c1,
      x.c2,
    ]),
  );
}

/**
 * `s_e = HKDF(K, 0×32, "anchat-pq-epoch-v1" ∥ H_e, 32)` and
 * `mac_e = HMAC(HKDF(K, 0×32, "anchat-pq-epoch-mac-v1", 32), H_e)`.
 */
export function deriveEpoch(
  x: EpochExchange,
  sharedSecret: Uint8Array,
): { transcriptHash: Uint8Array; secret: Uint8Array; mac: Uint8Array } {
  requireLength("K", sharedSecret, SECRET_BYTES);
  const transcriptHash = epochTranscriptHash(x);
  const secret = hkdfSha256(
    sharedSecret,
    ZERO_SECRET,
    concat([utf8.encode(LABEL_SECRET), transcriptHash]),
    SECRET_BYTES,
  );
  const macKey = hkdfSha256(sharedSecret, ZERO_SECRET, utf8.encode(LABEL_MAC), SECRET_BYTES);
  return { transcriptHash, secret, mac: hmacSha256(macKey, transcriptHash) };
}

// ---------------------------------------------------------------------------
// The primitives, injected.

/** What the braid needs of the core; `braidCoreCrypto` is the production one. */
export interface BraidCrypto {
  /** A key owner's 64-byte ML-KEM seed, drawn behind the RNG gate. */
  drawSeed(): Uint8Array;
  splitKey(seed: Uint8Array): { header: Uint8Array; vector: Uint8Array };
  /** `m` drawn by the core; `c1` for the header. */
  encapsulate1(header: Uint8Array): { c1: Uint8Array; m: Uint8Array };
  encapsulate2(
    header: Uint8Array,
    vector: Uint8Array,
    m: Uint8Array,
    c1: Uint8Array,
  ): { c2: Uint8Array; sharedSecret: Uint8Array };
  decapsulate(c1: Uint8Array, c2: Uint8Array, seed: Uint8Array): Uint8Array;
  rsEncode(data: Uint8Array, index: number): Uint8Array;
  rsDecode(k: number, codewords: readonly RsCodeword[]): Uint8Array;
}

/** The core's primitives: the only randomness is the core's own. */
export const braidCoreCrypto: BraidCrypto = {
  drawSeed: () => randomBytes(64),
  splitKey: mlkem768SplitKeyFromSeed,
  encapsulate1: mlkem768Encapsulate1,
  encapsulate2: mlkem768Encapsulate2,
  decapsulate: mlkem768DecapsulateParts,
  rsEncode,
  rsDecode,
};

// ---------------------------------------------------------------------------
// The state.

export type SessionRole = "initiator" | "responder";

/** The named failures of an exchange; each ends the session's braid. */
export type BraidFailure =
  | "pq-ek-mismatch"
  | "pq-ek-invalid"
  | "pq-c1-mismatch"
  | "pq-epoch-confirmation-failed"
  | "pq-chunk-malformed";

/** A block refused: the message is refused and nothing moves. */
export type BraidRefusal = "pq-block-malformed" | "pq-epoch-ahead" | "pq-kind";

/** `K(e)`'s part of an epoch. */
export interface OwnerPart {
  /** The ML-KEM seed, from sampling until decapsulation. Null before the gate opens. */
  seed: Uint8Array | null;
  /** `KEY`'s 1344 data bytes; its first 64 are this side's `ρ ∥ H(ek)`. */
  keyData: Uint8Array | null;
  /** The next `KEY` index to send (a counter; the index is it mod 65 536). */
  keyNext: number;
  /** A `C2` codeword of this epoch has been authenticated: `E(e)` holds all of `KEY`. */
  c2Seen: boolean;
  c1Words: RsCodeword[];
  c1: Uint8Array | null;
  /** `c2 ∥ mac_e ∥ 0×32`. */
  c2Block: Uint8Array | null;
}

/** `E(e)`'s part of an epoch. */
export interface EncapsulatorPart {
  keyWords: RsCodeword[];
  /** The header `c1` was made under (from codeword 0, or the decoded `KEY`). */
  header: Uint8Array | null;
  /** `m`, from `c1` until `c2` is made. */
  m: Uint8Array | null;
  c1: Uint8Array | null;
  /** `c2 ∥ mac_e ∥ 0×32`, once the whole `KEY` is held and checked. */
  c2Block: Uint8Array | null;
  c1Next: number;
  c2Next: number;
  lastWasC2: boolean;
}

export interface BraidState {
  readonly role: SessionRole;
  readonly sessionId: Uint8Array;
  /** `pq_epoch`: the epoch this side is in, ≥ 1. */
  epoch: number;
  /** The last epoch mixed into the root; 0 = only the handshake. */
  lastMixed: number;
  /** Exactly one is set while the braid runs: the part of this side's role in `epoch`. */
  owner: OwnerPart | null;
  encapsulator: EncapsulatorPart | null;
  /** The one unmixed epoch secret, and whether the peer is known to hold it. */
  unmixed: { epoch: number; secret: Uint8Array; peerHolds: boolean } | null;
  /**
   * The stall rule: the peer chains this side has opened in `epoch` that
   * answer a chain of its own begun in `epoch`. Reset when the epoch ends for this side.
   */
  roundTripsInEpoch: number;
  /**
   * The epoch this side's current send chain began in: set by `mixForTurn` on every send
   * that turns, 1 for the initiator's first chain (the handshake's, epoch 1's), 0 for a
   * responder that has not sent yet. Never past `epoch`; left as it is when the epoch ends.
   */
  sendChainEpoch: number;
  /** A named failure ended the braid of this session. */
  failed: BraidFailure | null;
}

function emptyOwner(): OwnerPart {
  return {
    seed: null,
    keyData: null,
    keyNext: 0,
    c2Seen: false,
    c1Words: [],
    c1: null,
    c2Block: null,
  };
}

function emptyEncapsulator(): EncapsulatorPart {
  return {
    keyWords: [],
    header: null,
    m: null,
    c1: null,
    c2Block: null,
    c1Next: 0,
    c2Next: 0,
    lastWasC2: false,
  };
}

/** Does `role` own the key of epoch `e`? Initiator for odd `e`, responder for even. */
export function ownsKeyOf(role: SessionRole, epoch: number): boolean {
  return (epoch % 2 === 1) === (role === "initiator");
}

/** A session's braid at its start: epoch 1, nothing mixed but the handshake. */
export function newBraid(role: SessionRole, sessionId: Uint8Array): BraidState {
  if (role !== "initiator" && role !== "responder")
    throw new Error(`pqBraid: role ${String(role)}`);
  requireLength("session id", sessionId, SESSION_ID_BYTES);
  return {
    role,
    sessionId: sessionId.slice(),
    epoch: 1,
    lastMixed: 0,
    owner: ownsKeyOf(role, 1) ? emptyOwner() : null,
    encapsulator: ownsKeyOf(role, 1) ? null : emptyEncapsulator(),
    unmixed: null,
    roundTripsInEpoch: 0,
    sendChainEpoch: role === "initiator" ? 1 : 0,
    failed: null,
  };
}

/** A deep copy: the functions below change the copy, never what they were handed. */
function clone(s: BraidState): BraidState {
  const words = (w: RsCodeword[]) => w.map(c => ({ index: c.index, chunk: c.chunk.slice() }));
  const copy = (b: Uint8Array | null) => (b ? b.slice() : null);
  return {
    ...s,
    sessionId: s.sessionId.slice(),
    owner: s.owner
      ? {
          ...s.owner,
          seed: copy(s.owner.seed),
          keyData: copy(s.owner.keyData),
          c1Words: words(s.owner.c1Words),
          c1: copy(s.owner.c1),
          c2Block: copy(s.owner.c2Block),
        }
      : null,
    encapsulator: s.encapsulator
      ? {
          ...s.encapsulator,
          keyWords: words(s.encapsulator.keyWords),
          header: copy(s.encapsulator.header),
          m: copy(s.encapsulator.m),
          c1: copy(s.encapsulator.c1),
          c2Block: copy(s.encapsulator.c2Block),
        }
      : null,
    unmixed: s.unmixed ? { ...s.unmixed, secret: s.unmixed.secret.slice() } : null,
  };
}

/** Codewords this side holds (at most 7 as `E(e)`, 6 as `K(e)`). */
export function heldCodewords(s: BraidState): number {
  if (s.owner) return s.owner.c1Words.length + (s.owner.c2Block ? 1 : 0);
  if (s.encapsulator) return s.encapsulator.keyWords.length;
  return 0;
}

/**
 * Stalled: 32 round trips in this epoch and the epoch not complete. A braid
 * that failed is not stalled: its failure drives its own replacement.
 */
export function isStalled(s: BraidState): boolean {
  return s.failed === null && s.roundTripsInEpoch >= PQ_STALL_ROUND_TRIPS;
}

const noneBlock = (epoch: number): PqBlock => ({
  epoch,
  kind: PQ_KIND.NONE,
  index: 0,
  chunk: new Uint8Array(PQ_CHUNK_BYTES),
});

/** The epoch ends for this side: its next role, and nothing of the old epoch kept. */
function enterEpoch(s: BraidState, epoch: number): void {
  s.epoch = epoch;
  s.owner = ownsKeyOf(s.role, epoch) ? emptyOwner() : null;
  s.encapsulator = ownsKeyOf(s.role, epoch) ? null : emptyEncapsulator();
  // A new epoch counts its own round trips. `sendChainEpoch` stays: our current chain
  // began in the epoch that just ended, so a peer chain answering it is no round trip of
  // this epoch until we turn again.
  s.roundTripsInEpoch = 0;
}

function fail(s: BraidState, reason: BraidFailure): void {
  s.failed = reason;
  // Nothing of the exchange is kept: the seed, m, the streams, and an unmixed secret
  // that can never be mixed now.
  s.owner = null;
  s.encapsulator = null;
  s.unmixed = null;
}

// ---------------------------------------------------------------------------
// Sending.

/**
 * The PQ block of the next message this side sends, and the state after it. Call
 * AFTER `mixForTurn` on a send that turns: the gate can open at that turn, and the
 * first `KEY` codeword then travels on it.
 */
export function nextBlock(
  state: BraidState,
  crypto: BraidCrypto,
): { state: BraidState; block: PqBlock } {
  const s = clone(state);
  if (s.failed) return { state: s, block: noneBlock(s.epoch) };
  if (s.owner) {
    const o = s.owner;
    if (!o.keyData) {
      // THE GATE: K(e) samples only once epoch e − 1 is mixed on its side.
      if (s.lastMixed < s.epoch - 1) return { state: s, block: noneBlock(s.epoch) };
      const seed = crypto.drawSeed();
      requireLength("ml-kem seed", seed, 64);
      const split = crypto.splitKey(seed);
      o.seed = seed;
      o.keyData = concat([
        split.header,
        split.vector,
        new Uint8Array(KEY_BYTES - HEADER_BYTES - VECTOR_BYTES),
      ]);
    }
    if (o.c2Seen) return { state: s, block: noneBlock(s.epoch) };
    const index = o.keyNext % INDEX_SPAN;
    o.keyNext += 1;
    return {
      state: s,
      block: { epoch: s.epoch, kind: PQ_KIND.KEY, index, chunk: crypto.rsEncode(o.keyData, index) },
    };
  }
  const e = s.encapsulator;
  if (!e) {
    // Neither part and no failure: no state this module makes (a bad decode would).
    throw new Error(
      "pqBraid: a running braid holds neither a key owner's nor an encapsulator's part",
    );
  }
  if (!e.header || !e.c1) return { state: s, block: noneBlock(s.epoch) };
  const sendC2 = e.c2Block !== null && e.c1Next >= C1_CHUNKS && (e.c2Next === 0 || !e.lastWasC2);
  if (sendC2) {
    const index = e.c2Next % INDEX_SPAN;
    e.c2Next += 1;
    e.lastWasC2 = true;
    return {
      state: s,
      block: { epoch: s.epoch, kind: PQ_KIND.C2, index, chunk: crypto.rsEncode(e.c2Block!, index) },
    };
  }
  const index = e.c1Next % INDEX_SPAN;
  e.c1Next += 1;
  e.lastWasC2 = false;
  return {
    state: s,
    block: { epoch: s.epoch, kind: PQ_KIND.C1, index, chunk: crypto.rsEncode(e.c1, index) },
  };
}

/**
 * At a send that turns: the epoch to mix (`mix_epoch`) and its secret `x`, or 0 and
 * the zero block. An epoch is mixed when its secret is held unmixed and the
 * peer is known to hold it; it is mixed once, and dropped from the state returned.
 */
export function mixForTurn(state: BraidState): {
  state: BraidState;
  mixEpoch: number;
  x: Uint8Array;
} {
  const s = clone(state);
  // The chain this send opens begins in this epoch: a peer chain answering it is a
  // round trip of this epoch.
  s.sendChainEpoch = s.epoch;
  const u = s.unmixed;
  if (u && u.epoch !== s.lastMixed + 1) {
    // The twin of holdSecret's assertion: the gate makes the slot last_mixed + 1.
    throw new Error(
      `pqBraid: epoch ${u.epoch}'s secret is held unmixed after epoch ${s.lastMixed} — the gate was passed`,
    );
  }
  if (!s.failed && u && u.peerHolds) {
    s.unmixed = null;
    s.lastMixed = u.epoch;
    return { state: s, mixEpoch: u.epoch, x: u.secret };
  }
  return { state: s, mixEpoch: 0, x: new Uint8Array(SECRET_BYTES) };
}

// ---------------------------------------------------------------------------
// Receiving.

/**
 * STEP of `receiveMessage` (a caller uses that): a received turn's `mix_epoch`: 0, or `last_mixed + 1` with that epoch's
 * secret held — whose `x` it answers, the secret dropped from the state returned.
 * Anything else is `pq-mix-refused`: the message is refused, nothing moves.
 *
 * An accepted turn is a peer chain answering our current send chain (the ratchet takes no
 * turn onto a chain of ours it has not answered: `ratchet-turn-unexpected`). When that
 * chain began in this epoch it is a round trip of this epoch, counted here,
 * before the block is read: what the block names — the previous epoch included — does
 * not decide whether the peer answered.
 */
export function acceptTurn(
  state: BraidState,
  mixEpoch: number,
): { ok: true; state: BraidState; x: Uint8Array } | { ok: false; reason: "pq-mix-refused" } {
  if (!Number.isInteger(mixEpoch) || mixEpoch < 0 || mixEpoch > 0xffffffff) {
    return { ok: false, reason: "pq-mix-refused" };
  }
  const s = clone(state);
  if (s.sendChainEpoch === s.epoch) s.roundTripsInEpoch += 1;
  if (mixEpoch === 0) return { ok: true, state: s, x: new Uint8Array(SECRET_BYTES) };
  const u = s.unmixed;
  if (s.failed || mixEpoch !== s.lastMixed + 1 || !u || u.epoch !== mixEpoch) {
    return { ok: false, reason: "pq-mix-refused" };
  }
  s.unmixed = null;
  s.lastMixed = mixEpoch;
  return { ok: true, state: s, x: u.secret };
}

/** What a received block did, for the log and the tests. */
export type BraidEvent =
  | "ignored"
  | "stored"
  | "duplicate"
  | "header-known"
  | "c2-ready"
  | "decapsulated"
  | "epoch-ended"
  | { failed: BraidFailure };

type Received =
  | { ok: true; state: BraidState; events: BraidEvent[] }
  | { ok: false; reason: BraidRefusal };

function wellFormed(b: PqBlock): boolean {
  if (typeof b !== "object" || b === null) return false;
  if (!Number.isInteger(b.epoch) || b.epoch < 0 || b.epoch > 0xffffffff) return false;
  if (!Number.isInteger(b.index) || b.index < 0 || b.index >= INDEX_SPAN) return false;
  if (!(b.chunk instanceof Uint8Array) || b.chunk.length !== PQ_CHUNK_BYTES) return false;
  if (![PQ_KIND.NONE, PQ_KIND.KEY, PQ_KIND.C1, PQ_KIND.C2].includes(b.kind)) return false;
  // `none` carries index 0 and a zero chunk, and nothing else.
  if (b.kind === PQ_KIND.NONE && (b.index !== 0 || b.chunk.some(x => x !== 0))) return false;
  return true;
}

const isZero = (b: Uint8Array) => b.every(x => x === 0);

/**
 * STEP of `receiveMessage` (a caller uses that): the PQ block of an AUTHENTICATED
 * message (call it only once the message opened). Answers the new state and what happened, or a refusal that moves
 * nothing. A failure of the exchange is not a refusal: the message is delivered,
 * the event names the failure, and the state returned records it.
 */
export function receiveBlock(state: BraidState, block: PqBlock, crypto: BraidCrypto): Received {
  if (!wellFormed(block)) return { ok: false, reason: "pq-block-malformed" };
  const s = clone(state);
  if (s.failed) return { ok: true, state: s, events: ["ignored"] };
  // An older epoch: read for well-formedness (above) and ignored. The stall rule counts
  // the chain it rode, not the block (`acceptTurn`).
  if (block.epoch < s.epoch) return { ok: true, state: s, events: ["ignored"] };
  if (block.epoch > s.epoch + 1) return { ok: false, reason: "pq-epoch-ahead" };
  if (block.epoch === s.epoch + 1) {
    // Only K(current), having decapsulated, names the next epoch, and only with `none`.
    if (s.owner) return { ok: false, reason: "pq-epoch-ahead" };
    if (block.kind !== PQ_KIND.NONE) return { ok: false, reason: "pq-kind" };
    // A notice for an exchange this side never completed — no secret, or a C2 never
    // sent, which K(e) cannot have decapsulated — is no honest sender's.
    const completed =
      (s.unmixed?.epoch === s.epoch || s.lastMixed === s.epoch) &&
      s.encapsulator !== null &&
      s.encapsulator.c2Next > 0;
    if (!completed) return { ok: false, reason: "pq-kind" };
    if (s.unmixed) s.unmixed.peerHolds = true;
    enterEpoch(s, s.epoch + 1);
    return { ok: true, state: s, events: ["epoch-ended"] };
  }
  // The current epoch: a kind the sender's role writes in it, or refused.
  if (block.kind === PQ_KIND.NONE) return { ok: true, state: s, events: ["ignored"] };
  if (s.owner) {
    if (block.kind === PQ_KIND.KEY || !s.owner.keyData) return { ok: false, reason: "pq-kind" };
    return ownerReceives(s, block, crypto);
  }
  if (block.kind !== PQ_KIND.KEY) return { ok: false, reason: "pq-kind" };
  // K(e) samples only once epoch e − 1 is mixed on its side, and its codewords travel
  // behind that turn (which `acceptTurn` takes first): a KEY of an epoch whose
  // predecessor is not mixed here is a gate the peer passed.
  if (s.lastMixed < s.epoch - 1) return { ok: false, reason: "pq-kind" };
  return encapsulatorReceives(s, block, crypto);
}

function ownerReceives(s: BraidState, block: PqBlock, crypto: BraidCrypto): Received {
  const o = s.owner!;
  const events: BraidEvent[] = [];
  if (block.kind === PQ_KIND.C2) {
    // k = 1: arrival is decoding, so the pad of EVERY C2 codeword is judged on the
    // message that carried it, a repeat included: no honest E(e)
    // sends one with a non-zero pad.
    if (!isZero(block.chunk.subarray(C2_BYTES + MAC_BYTES))) {
      fail(s, "pq-chunk-malformed");
      return { ok: true, state: s, events: [{ failed: "pq-chunk-malformed" }] };
    }
    o.c2Seen = true;
    if (o.c2Block) events.push("duplicate");
    else {
      o.c2Block = block.chunk.slice();
      events.push("stored");
    }
  } else if (o.c1 || o.c1Words.some(w => w.index === block.index)) {
    // A stream already decoded, or an index already held: nothing is stored.
    events.push("duplicate");
  } else {
    o.c1Words.push({ index: block.index, chunk: block.chunk.slice() });
    events.push("stored");
    if (o.c1Words.length === C1_CHUNKS) {
      o.c1 = crypto.rsDecode(C1_CHUNKS, o.c1Words);
      o.c1Words = [];
    }
  }
  if (o.c1 && o.c2Block) return decapsulate(s, crypto, events);
  return { ok: true, state: s, events };
}

function decapsulate(s: BraidState, crypto: BraidCrypto, events: BraidEvent[]): Received {
  const o = s.owner!;
  const c2Block = o.c2Block!; // its pad was judged on arrival
  const c2 = c2Block.slice(0, C2_BYTES);
  const mac = c2Block.slice(C2_BYTES, C2_BYTES + MAC_BYTES);
  const k = crypto.decapsulate(o.c1!, c2, o.seed!);
  const header = o.keyData!.subarray(0, HEADER_BYTES);
  const derived = deriveEpoch(
    {
      sessionId: s.sessionId,
      epoch: s.epoch,
      rho: header.slice(0, 32),
      ekHash: header.slice(32, 64),
      c1: o.c1!,
      c2,
    },
    k,
  );
  // Key confirmation: implicit rejection turns a wrong ciphertext into a
  // wrong K, never an error; mixed, it would split the roots in silence.
  if (!constantTimeEqual(derived.mac, mac)) {
    fail(s, "pq-epoch-confirmation-failed");
    return { ok: true, state: s, events: [...events, { failed: "pq-epoch-confirmation-failed" }] };
  }
  holdSecret(s, s.epoch, derived.secret, true);
  enterEpoch(s, s.epoch + 1);
  return { ok: true, state: s, events: [...events, "decapsulated"] };
}

/** The one unmixed slot: the gate makes a second secret impossible. */
function holdSecret(s: BraidState, epoch: number, secret: Uint8Array, peerHolds: boolean): void {
  if (s.unmixed) {
    throw new Error(
      `pqBraid: epoch ${epoch}'s secret while epoch ${s.unmixed.epoch}'s is unmixed — the gate was passed`,
    );
  }
  s.unmixed = { epoch, secret, peerHolds };
}

function encapsulatorReceives(s: BraidState, block: PqBlock, crypto: BraidCrypto): Received {
  const e = s.encapsulator!;
  const events: BraidEvent[] = [];
  if (e.c2Block || e.keyWords.some(w => w.index === block.index)) {
    return { ok: true, state: s, events: ["duplicate"] };
  }
  e.keyWords.push({ index: block.index, chunk: block.chunk.slice() });
  events.push("stored");
  // Codeword 0 is the first data chunk: its first 64 bytes are ρ ∥ H(ek), all c1 needs.
  if (block.index === 0 && !e.header) {
    e.header = block.chunk.slice(0, HEADER_BYTES);
    startEncapsulation(e, crypto);
    events.push("header-known");
  }
  if (e.keyWords.length < KEY_CHUNKS) return { ok: true, state: s, events };
  const keyData = crypto.rsDecode(KEY_CHUNKS, e.keyWords);
  e.keyWords = [];
  if (!isZero(keyData.subarray(HEADER_BYTES + VECTOR_BYTES))) {
    fail(s, "pq-chunk-malformed");
    return { ok: true, state: s, events: [...events, { failed: "pq-chunk-malformed" }] };
  }
  if (!e.header) {
    e.header = keyData.slice(0, HEADER_BYTES);
    startEncapsulation(e, crypto);
    events.push("header-known");
  }
  let second: { c2: Uint8Array; sharedSecret: Uint8Array };
  try {
    // The DECODED header, with the c1 made under the header first seen: a KEY whose
    // header is not that one is `pq-c1-mismatch`.
    second = crypto.encapsulate2(
      keyData.slice(0, HEADER_BYTES),
      keyData.slice(HEADER_BYTES, HEADER_BYTES + VECTOR_BYTES),
      e.m!,
      e.c1!,
    );
  } catch (err) {
    const reason: BraidFailure | null =
      err instanceof PqEkMismatchError
        ? "pq-ek-mismatch"
        : err instanceof PqEkInvalidError
          ? "pq-ek-invalid"
          : err instanceof PqC1MismatchError
            ? "pq-c1-mismatch"
            : null;
    if (reason === null) throw err;
    fail(s, reason);
    return { ok: true, state: s, events: [...events, { failed: reason }] };
  }
  const derived = deriveEpoch(
    {
      sessionId: s.sessionId,
      epoch: s.epoch,
      rho: e.header.slice(0, 32),
      ekHash: e.header.slice(32, 64),
      c1: e.c1!,
      c2: second.c2,
    },
    second.sharedSecret,
  );
  e.c2Block = concat([
    second.c2,
    derived.mac,
    new Uint8Array(PQ_CHUNK_BYTES - C2_BYTES - MAC_BYTES),
  ]);
  e.m = null; // erased once c2 is made
  holdSecret(s, s.epoch, derived.secret, false);
  return { ok: true, state: s, events: [...events, "c2-ready"] };
}

function startEncapsulation(e: EncapsulatorPart, crypto: BraidCrypto): void {
  const first = crypto.encapsulate1(e.header!);
  requireLength("c1", first.c1, C1_BYTES);
  requireLength("m", first.m, 32);
  e.c1 = first.c1;
  e.m = first.m;
}

/** What `receiveMessage` refuses: the turn's `mix_epoch`, or the block. */
export type MessageRefusal = BraidRefusal | "pq-mix-refused";

/**
 * THE receive entry point: one authenticated message. `turn` is the
 * header's `{ mixEpoch }` when the message is the first seen of a new peer chain (a
 * turn), `null` otherwise (a later message of a chain, a previous chain read
 * from skipped keys, the handshake's chain). The turn is taken first, then the block,
 * from one state: the answer is one state to commit with the message, and `x`, the
 * secret the root turn mixes (the zero block for `mix_epoch` 0; `null` when there was no
 * turn) — or a refusal, with nothing moved. A failure of the exchange is not a refusal:
 * the message is delivered and `events` names it.
 */
export function receiveMessage(
  state: BraidState,
  turn: { mixEpoch: number } | null,
  block: PqBlock,
  crypto: BraidCrypto,
):
  | { ok: true; state: BraidState; x: Uint8Array | null; events: BraidEvent[] }
  | { ok: false; reason: MessageRefusal } {
  let s = state;
  let x: Uint8Array | null = null;
  if (turn !== null) {
    const accepted = acceptTurn(s, turn.mixEpoch);
    if (!accepted.ok) return accepted;
    s = accepted.state;
    x = accepted.x;
  }
  const got = receiveBlock(s, block, crypto);
  if (!got.ok) {
    // The turn was taken and the block refused: the copy of the epoch secret the turn
    // answered goes with the refusal.
    x?.fill(0);
    return got;
  }
  return { ok: true, state: got.state, x, events: got.events };
}
