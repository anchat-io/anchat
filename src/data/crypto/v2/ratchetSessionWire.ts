/**
 * Serializing a ratchet session for storage.
 *
 * Writer and reader in one file, the same discipline as every other wire
 * format in v2 — but this one crosses TIME rather than the network, which
 * changes what the failure looks like. A field the reader drops is not a
 * message that fails to decrypt; it is a session that comes back from disk
 * subtly wrong, keeps working for a while, and then cannot read a message
 * whose chain it silently lost. So parsing is strict here for the same reason
 * it is strict everywhere else, and a blob that cannot be read exactly is
 * refused rather than half-restored.
 *
 * JSON, not a byte layout, unlike `pqxdhWire`. That format's job was to keep
 * ~2.2 KB of ciphertext compact on the wire; this one is sealed and written to
 * SQLite, where the cost of base64 is a fraction of a message body and the
 * benefit — a state whose shape can be read by a human during an incident,
 * before it is sealed — is real. The seal is what keeps it private.
 */

import { fromBase64, toBase64, toHex } from "../utils/encoding";
import { requireSessionSuite, SuiteMismatchError } from "./cipherSuite";
import type { RatchetSessionState } from "./ratchetSession";
import type { RatchetSessionStateS2 } from "./ratchetSessionS2";
import {
  ownsKeyOf,
  PQ_CHUNK_BYTES,
  SESSION_ID_BYTES,
  type BraidFailure,
  type BraidState,
  type EncapsulatorPart,
  type OwnerPart,
  type SessionRole,
} from "./pqBraid";

/**
 * Bumped when the shape changes; an unknown version refuses to load.
 *
 * 2: `session_id` became a required field, because the anti-rollback
 * anchor is keyed on the session rather than the device. A version-1 blob has
 * no id and cannot be given one — the id comes from `RK₀`, which is gone by
 * then. Bumping is what makes that say "unsupported state version" instead of
 * "session_id must be a non-empty string": the first names the cause, the
 * second describes a symptom and sends the reader hunting for corruption.
 */
const STATE_VERSION = 5;
/**
 * 3: `handshake_id` and `pending_handshake`. A version-2
 * blob is still read, with both null — and that is what they mean for it, not
 * a guess: a session written before 3 was made by the first-message-only
 * handshake, so it routes by nothing and carries nothing. It keeps working as
 * it did; a session made from now on carries its handshake until answered.
 *
 * 4: `our_keys` may be an explicit `null` — "no secret
 * held", written once a receive turn has used and erased it.
 *
 * 5: `suite`, the cipher suite the session runs under.
 * It is the only version read. Versions 2–4 were written before the devnet
 * reset that this change rides with; they are refused by their number
 * ("unsupported state version"), not read with a suite guessed for them.
 */

interface WireKeyPair {
  x25519_secret: string;
  x25519_public: string;
  mlkem_seed: string;
  mlkem_public: string;
}

interface WireSendChain {
  chain_key: string;
  header_key: string;
  kem_ciphertext: string;
  message_number: number;
  previous_chain_length: number;
}

interface WireReceiveChain {
  chain_key: string;
  header_key: string;
  message_number: number;
  chain_id: string;
}

interface WireState {
  version: number;
  suite: number;
  root_key: string;
  /** null = no secret held; required in every version, never absent. */
  our_keys: WireKeyPair | null;
  peer_keys: { x25519_public: string; mlkem_public: string } | null;
  send: WireSendChain | null;
  receive: WireReceiveChain | null;
  next_send_header_key: string;
  next_receive_header_key: string;
  retired_receive_header_keys: Array<{ chain_id: string; header_key: string }>;
  skipped: Array<{
    chain_id: string;
    message_number: number;
    message_key: string;
    stored_at_ms: number;
  }>;
  pending_previous_chain_length: number;
  total_sent: number;
  send_highwater: number;
  install_salt: string;
  sender_device_id: string;
  session_id: string;
  /** Null once the confirmation has been paid or checked. */
  confirmation_seal: string | null;
  send_confirmation: string | null;
  expect_confirmation: string | null;
  /** Null on a session that predates it. */
  handshake_id: string | null;
  pending_handshake: {
    header: string;
    recipient_x25519: string;
    recipient_mlkem: string;
    spk_id: string;
    started_at_ms: number;
    spk_checked_at_ms: number;
  } | null;
}

export function serializeSession(state: RatchetSessionState): string {
  const wire: WireState = {
    version: STATE_VERSION,
    suite: state.suite,
    root_key: toBase64(state.rootKey),
    our_keys: state.ourKeys
      ? {
          x25519_secret: toBase64(state.ourKeys.x25519Secret),
          x25519_public: toBase64(state.ourKeys.x25519Public),
          mlkem_seed: toBase64(state.ourKeys.mlkemSeed),
          mlkem_public: toBase64(state.ourKeys.mlkemPublic),
        }
      : null,
    peer_keys: state.peerKeys
      ? {
          x25519_public: toBase64(state.peerKeys.x25519Public),
          mlkem_public: toBase64(state.peerKeys.mlkemPublic),
        }
      : null,
    send: state.send
      ? {
          chain_key: toBase64(state.send.chainKey),
          header_key: toBase64(state.send.headerKey),
          kem_ciphertext: toBase64(state.send.kemCiphertext),
          message_number: state.send.messageNumber,
          previous_chain_length: state.send.previousChainLength,
        }
      : null,
    receive: state.receive
      ? {
          chain_key: toBase64(state.receive.chainKey),
          header_key: toBase64(state.receive.headerKey),
          message_number: state.receive.messageNumber,
          chain_id: state.receive.chainId,
        }
      : null,
    next_send_header_key: toBase64(state.nextSendHeaderKey),
    next_receive_header_key: toBase64(state.nextReceiveHeaderKey),
    retired_receive_header_keys: state.retiredReceiveHeaderKeys.map(r => ({
      chain_id: r.chainId,
      header_key: toBase64(r.headerKey),
    })),
    skipped: state.skipped.map(k => ({
      chain_id: k.chainId,
      message_number: k.messageNumber,
      message_key: toBase64(k.messageKey),
      stored_at_ms: k.storedAtMs,
    })),
    pending_previous_chain_length: state.pendingPreviousChainLength,
    total_sent: state.totalSent,
    send_highwater: state.sendHighwater,
    install_salt: toBase64(state.installSalt),
    sender_device_id: state.senderDeviceId,
    session_id: state.sessionId,
    confirmation_seal: state.confirmationSeal ? toBase64(state.confirmationSeal) : null,
    send_confirmation: state.sendConfirmation ? toBase64(state.sendConfirmation) : null,
    expect_confirmation: state.expectConfirmation ? toBase64(state.expectConfirmation) : null,
    handshake_id: state.handshakeId,
    pending_handshake: state.pendingHandshake
      ? {
          header: toBase64(state.pendingHandshake.headerBytes),
          recipient_x25519: toBase64(state.pendingHandshake.recipientX25519),
          recipient_mlkem: toBase64(state.pendingHandshake.recipientMlkem),
          spk_id: state.pendingHandshake.spkId,
          started_at_ms: state.pendingHandshake.startedAtMs,
          spk_checked_at_ms: state.pendingHandshake.spkCheckedAtMs,
        }
      : null,
  };
  return JSON.stringify(wire);
}

function requireString(value: unknown, what: string): string {
  if (typeof value !== "string" || value === "") {
    throw new Error(`parseSession: ${what} must be a non-empty string`);
  }
  return value;
}

function requireInt(value: unknown, what: string): number {
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new Error(`parseSession: ${what} must be a non-negative integer`);
  }
  return value as number;
}

function optionalBytes(value: unknown, what: string): Uint8Array | null {
  if (value === null) return null;
  return fromBase64(requireString(value, what));
}

function keyPair(raw: WireKeyPair | undefined, what: string) {
  if (!raw || typeof raw !== "object") throw new Error(`parseSession: ${what} missing`);
  return {
    x25519Secret: fromBase64(requireString(raw.x25519_secret, `${what}.x25519_secret`)),
    x25519Public: fromBase64(requireString(raw.x25519_public, `${what}.x25519_public`)),
    mlkemSeed: fromBase64(requireString(raw.mlkem_seed, `${what}.mlkem_seed`)),
    mlkemPublic: fromBase64(requireString(raw.mlkem_public, `${what}.mlkem_public`)),
  };
}

export function parseSession(blob: string): RatchetSessionState {
  let raw: unknown;
  try {
    raw = JSON.parse(blob);
  } catch {
    throw new Error("parseSession: state is not valid JSON");
  }
  if (typeof raw !== "object" || raw === null) {
    throw new Error("parseSession: state is not an object");
  }
  const w = raw as Partial<WireState>;
  if (w.version === STATE_VERSION_S2) {
    // Version 6 is suite 2's state, read by `parseSessionS2` only.
    throw new SuiteMismatchError("ratchet session state version 6", 2, 1);
  }
  if (w.version !== STATE_VERSION) {
    // A session written by a newer build. Guessing at its shape would produce
    // a state that half-works, which is worse than re-handshaking.
    throw new Error(`parseSession: unsupported state version ${String(w.version)}`);
  }

  return {
    suite: suiteOfVersion5(w.suite),
    rootKey: fromBase64(requireString(w.root_key, "root_key")),
    ourKeys: ourKeys(w.our_keys),
    peerKeys: w.peer_keys
      ? {
          x25519Public: fromBase64(
            requireString(w.peer_keys.x25519_public, "peer_keys.x25519_public"),
          ),
          mlkemPublic: fromBase64(
            requireString(w.peer_keys.mlkem_public, "peer_keys.mlkem_public"),
          ),
        }
      : null,
    send: w.send
      ? {
          chainKey: fromBase64(requireString(w.send.chain_key, "send.chain_key")),
          headerKey: fromBase64(requireString(w.send.header_key, "send.header_key")),
          kemCiphertext: fromBase64(requireString(w.send.kem_ciphertext, "send.kem_ciphertext")),
          messageNumber: requireInt(w.send.message_number, "send.message_number"),
          previousChainLength: requireInt(
            w.send.previous_chain_length,
            "send.previous_chain_length",
          ),
        }
      : null,
    receive: w.receive
      ? {
          chainKey: fromBase64(requireString(w.receive.chain_key, "receive.chain_key")),
          headerKey: fromBase64(requireString(w.receive.header_key, "receive.header_key")),
          messageNumber: requireInt(w.receive.message_number, "receive.message_number"),
          chainId: requireString(w.receive.chain_id, "receive.chain_id"),
        }
      : null,
    nextSendHeaderKey: fromBase64(requireString(w.next_send_header_key, "next_send_header_key")),
    nextReceiveHeaderKey: fromBase64(
      requireString(w.next_receive_header_key, "next_receive_header_key"),
    ),
    retiredReceiveHeaderKeys: (w.retired_receive_header_keys ?? []).map((r, i) => ({
      chainId: requireString(r?.chain_id, `retired[${i}].chain_id`),
      headerKey: fromBase64(requireString(r?.header_key, `retired[${i}].header_key`)),
    })),
    skipped: (w.skipped ?? []).map((k, i) => ({
      chainId: requireString(k?.chain_id, `skipped[${i}].chain_id`),
      messageNumber: requireInt(k?.message_number, `skipped[${i}].message_number`),
      messageKey: fromBase64(requireString(k?.message_key, `skipped[${i}].message_key`)),
      storedAtMs: requireInt(k?.stored_at_ms, `skipped[${i}].stored_at_ms`),
    })),
    pendingPreviousChainLength: requireInt(
      w.pending_previous_chain_length,
      "pending_previous_chain_length",
    ),
    totalSent: requireInt(w.total_sent, "total_sent"),
    sendHighwater: requireInt(w.send_highwater, "send_highwater"),
    installSalt: fromBase64(requireString(w.install_salt, "install_salt")),
    senderDeviceId: requireString(w.sender_device_id, "sender_device_id"),
    sessionId: requireString(w.session_id, "session_id"),
    // Nullable, and a MISSING field is not the same as an explicit null: a
    // blob written without these was written by something that does not know
    // about key confirmation, and reading it as "nothing to confirm" would turn the check
    // off silently. `optionalBytes` refuses anything but a string or null.
    confirmationSeal: optionalBytes(w.confirmation_seal, "confirmation_seal"),
    sendConfirmation: optionalBytes(w.send_confirmation, "send_confirmation"),
    expectConfirmation: optionalBytes(w.expect_confirmation, "expect_confirmation"),
    // Required, like the confirmation fields: a missing one is a writer that does not
    // know about carried handshakes, not "nothing pending".
    handshakeId: optionalString(w.handshake_id, "handshake_id"),
    pendingHandshake: pendingHandshake(w.pending_handshake),
  };
}

/**
 * Our ratchet pair, or the explicit "none held". A MISSING field is
 * refused — absent and erased are two facts.
 */
function ourKeys(raw: WireKeyPair | null | undefined) {
  if (raw === null) return null;
  return keyPair(raw, "our_keys");
}

function optionalString(value: unknown, what: string): string | null {
  if (value === null) return null;
  return requireString(value, what);
}

function pendingHandshake(raw: WireState["pending_handshake"] | undefined) {
  if (raw === null) return null;
  if (!raw || typeof raw !== "object") {
    throw new Error("parseSession: pending_handshake must be an object or null");
  }
  return {
    headerBytes: fromBase64(requireString(raw.header, "pending_handshake.header")),
    recipientX25519: fromBase64(
      requireString(raw.recipient_x25519, "pending_handshake.recipient_x25519"),
    ),
    recipientMlkem: fromBase64(
      requireString(raw.recipient_mlkem, "pending_handshake.recipient_mlkem"),
    ),
    spkId: requireString(raw.spk_id, "pending_handshake.spk_id"),
    startedAtMs: requireInt(raw.started_at_ms, "pending_handshake.started_at_ms"),
    spkCheckedAtMs: requireInt(raw.spk_checked_at_ms, "pending_handshake.spk_checked_at_ms"),
  };
}

// ---------------------------------------------------------------------------
// Version 5's suite, and version 6: suite 2's state (V11).

/** Version 5 is suite 1's state: a version-5 blob naming another suite is refused by name. */
function suiteOfVersion5(value: unknown): number {
  const suite = requireSessionSuite(value, "ratchet session");
  if (suite !== 1) throw new SuiteMismatchError("ratchet session state version 5", suite, 1);
  return suite;
}

/** Suite 2's state: read only as suite 2, by `parseSessionS2`. */
const STATE_VERSION_S2 = 6;

interface WireCodeword {
  index: number;
  chunk: string;
}

interface WireBraid {
  role: string;
  session_id: string;
  epoch: number;
  last_mixed: number;
  owner: {
    seed: string | null;
    key_data: string | null;
    key_next: number;
    c2_seen: boolean;
    c1_words: WireCodeword[];
    c1: string | null;
    c2_block: string | null;
  } | null;
  encapsulator: {
    key_words: WireCodeword[];
    header: string | null;
    m: string | null;
    c1: string | null;
    c2_block: string | null;
    c1_next: number;
    c2_next: number;
    last_was_c2: boolean;
  } | null;
  unmixed: { epoch: number; secret: string; peer_holds: boolean } | null;
  round_trips_in_epoch: number;
  send_chain_epoch: number;
  failed: string | null;
}

interface WireStateS2 {
  version: number;
  suite: number;
  role: string;
  root_key: string;
  our_keys: { x25519_secret: string; x25519_public: string } | null;
  peer_ratchet_public: string | null;
  send: {
    chain_key: string;
    header_key: string;
    message_number: number;
    previous_chain_length: number;
    mix_epoch: number;
  } | null;
  receive: {
    chain_key: string;
    header_key: string;
    message_number: number;
    chain_id: string;
    mix_epoch: number;
  } | null;
  next_send_header_key: string;
  next_receive_header_key: string;
  retired_receive_header_keys: Array<{ chain_id: string; header_key: string; mix_epoch: number }>;
  skipped: Array<{
    chain_id: string;
    message_number: number;
    message_key: string;
    stored_at_ms: number;
  }>;
  pending_previous_chain_length: number;
  total_sent: number;
  send_highwater: number;
  install_salt: string;
  sender_device_id: string;
  session_id: string;
  braid: WireBraid;
  confirmation_seal: string | null;
  send_confirmation: string | null;
  expect_confirmation: string | null;
  handshake_id: string | null;
  pending_handshake: WireState["pending_handshake"];
}

const b64 = (b: Uint8Array) => toBase64(b);
const b64OrNull = (b: Uint8Array | null) => (b ? toBase64(b) : null);
const words = (w: ReadonlyArray<{ index: number; chunk: Uint8Array }>) =>
  w.map(c => ({ index: c.index, chunk: b64(c.chunk) }));

export function serializeSessionS2(state: RatchetSessionStateS2): string {
  const br = state.braid;
  const wire: WireStateS2 = {
    version: STATE_VERSION_S2,
    suite: state.suite,
    role: state.role,
    root_key: b64(state.rootKey),
    our_keys: state.ourKeys
      ? {
          x25519_secret: b64(state.ourKeys.x25519Secret),
          x25519_public: b64(state.ourKeys.x25519Public),
        }
      : null,
    peer_ratchet_public: b64OrNull(state.peerRatchetPublic),
    send: state.send
      ? {
          chain_key: b64(state.send.chainKey),
          header_key: b64(state.send.headerKey),
          message_number: state.send.messageNumber,
          previous_chain_length: state.send.previousChainLength,
          mix_epoch: state.send.mixEpoch,
        }
      : null,
    receive: state.receive
      ? {
          chain_key: b64(state.receive.chainKey),
          header_key: b64(state.receive.headerKey),
          message_number: state.receive.messageNumber,
          chain_id: state.receive.chainId,
          mix_epoch: state.receive.mixEpoch,
        }
      : null,
    next_send_header_key: b64(state.nextSendHeaderKey),
    next_receive_header_key: b64(state.nextReceiveHeaderKey),
    retired_receive_header_keys: state.retiredReceiveHeaderKeys.map(r => ({
      chain_id: r.chainId,
      header_key: b64(r.headerKey),
      mix_epoch: r.mixEpoch,
    })),
    skipped: state.skipped.map(k => ({
      chain_id: k.chainId,
      message_number: k.messageNumber,
      message_key: b64(k.messageKey),
      stored_at_ms: k.storedAtMs,
    })),
    pending_previous_chain_length: state.pendingPreviousChainLength,
    total_sent: state.totalSent,
    send_highwater: state.sendHighwater,
    install_salt: b64(state.installSalt),
    sender_device_id: state.senderDeviceId,
    session_id: state.sessionId,
    braid: {
      role: br.role,
      session_id: b64(br.sessionId),
      epoch: br.epoch,
      last_mixed: br.lastMixed,
      owner: br.owner
        ? {
            seed: b64OrNull(br.owner.seed),
            key_data: b64OrNull(br.owner.keyData),
            key_next: br.owner.keyNext,
            c2_seen: br.owner.c2Seen,
            c1_words: words(br.owner.c1Words),
            c1: b64OrNull(br.owner.c1),
            c2_block: b64OrNull(br.owner.c2Block),
          }
        : null,
      encapsulator: br.encapsulator
        ? {
            key_words: words(br.encapsulator.keyWords),
            header: b64OrNull(br.encapsulator.header),
            m: b64OrNull(br.encapsulator.m),
            c1: b64OrNull(br.encapsulator.c1),
            c2_block: b64OrNull(br.encapsulator.c2Block),
            c1_next: br.encapsulator.c1Next,
            c2_next: br.encapsulator.c2Next,
            last_was_c2: br.encapsulator.lastWasC2,
          }
        : null,
      unmixed: br.unmixed
        ? {
            epoch: br.unmixed.epoch,
            secret: b64(br.unmixed.secret),
            peer_holds: br.unmixed.peerHolds,
          }
        : null,
      round_trips_in_epoch: br.roundTripsInEpoch,
      send_chain_epoch: br.sendChainEpoch,
      failed: br.failed,
    },
    confirmation_seal: b64OrNull(state.confirmationSeal),
    send_confirmation: b64OrNull(state.sendConfirmation),
    expect_confirmation: b64OrNull(state.expectConfirmation),
    handshake_id: state.handshakeId,
    pending_handshake: state.pendingHandshake
      ? {
          header: b64(state.pendingHandshake.headerBytes),
          recipient_x25519: b64(state.pendingHandshake.recipientX25519),
          recipient_mlkem: b64(state.pendingHandshake.recipientMlkem),
          spk_id: state.pendingHandshake.spkId,
          started_at_ms: state.pendingHandshake.startedAtMs,
          spk_checked_at_ms: state.pendingHandshake.spkCheckedAtMs,
        }
      : null,
  };
  return JSON.stringify(wire);
}

/** A refusal of a version-6 blob, by what is wrong with it. */
export class SessionStateError extends Error {
  constructor(message: string) {
    super(`parseSessionS2: ${message}`);
    this.name = "SessionStateError";
  }
}

const refuse = (message: string): never => {
  throw new SessionStateError(message);
};

/** A field that must be PRESENT: absent is refused, never defaulted (V11). */
function present(obj: Record<string, unknown>, key: string, what: string): unknown {
  if (!Object.prototype.hasOwnProperty.call(obj, key)) refuse(`${what}.${key} is missing`);
  return obj[key];
}

function object(v: unknown, what: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) refuse(`${what} must be an object`);
  return v as Record<string, unknown>;
}

function u32(v: unknown, what: string): number {
  if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 0xffffffff)
    refuse(`${what} must be a u32`);
  return v as number;
}

function safeInt(v: unknown, what: string): number {
  if (!Number.isSafeInteger(v) || (v as number) < 0)
    refuse(`${what} must be a non-negative integer`);
  return v as number;
}

function bool(v: unknown, what: string): boolean {
  if (typeof v !== "boolean") refuse(`${what} must be a boolean`);
  return v as boolean;
}

function str(v: unknown, what: string): string {
  if (typeof v !== "string" || v === "") refuse(`${what} must be a non-empty string`);
  return v as string;
}

function bytes(v: unknown, what: string, length?: number): Uint8Array {
  let out: Uint8Array;
  try {
    out = fromBase64(str(v, what));
  } catch (err) {
    if (err instanceof SessionStateError) throw err;
    return refuse(`${what} is not base64`);
  }
  if (length !== undefined && out.length !== length)
    refuse(`${what} must be ${length} bytes, got ${out.length}`);
  return out;
}

function bytesOrNull(v: unknown, what: string, length?: number): Uint8Array | null {
  return v === null ? null : bytes(v, what, length);
}

function role(v: unknown, what: string): SessionRole {
  if (v !== "initiator" && v !== "responder") refuse(`${what} must be "initiator" or "responder"`);
  return v as SessionRole;
}

function codewords(v: unknown, what: string, max: number) {
  if (!Array.isArray(v)) refuse(`${what} must be an array`);
  const list = (v as unknown[]).map((raw, i) => {
    const c = object(raw, `${what}[${i}]`);
    return {
      index: (() => {
        const n = u32(present(c, "index", `${what}[${i}]`), `${what}[${i}].index`);
        if (n > 0xffff) refuse(`${what}[${i}].index must be a u16`);
        return n;
      })(),
      chunk: bytes(present(c, "chunk", `${what}[${i}]`), `${what}[${i}].chunk`, PQ_CHUNK_BYTES),
    };
  });
  if (list.length > max) refuse(`${what} holds ${list.length} codewords, at most ${max}`);
  if (new Set(list.map(c => c.index)).size !== list.length) refuse(`${what} repeats an index`);
  return list;
}

const BRAID_FAILURES = new Set<BraidFailure>([
  "pq-ek-mismatch",
  "pq-ek-invalid",
  "pq-c1-mismatch",
  "pq-epoch-confirmation-failed",
  "pq-chunk-malformed",
]);

/** The braid, every field present, and every invariant the module assumes held. */
function braidOf(raw: unknown, sessionRole: SessionRole, sessionId: string): BraidState {
  const w = object(raw, "braid");
  const f = (k: string) => present(w, k, "braid");
  const brRole = role(f("role"), "braid.role");
  if (brRole !== sessionRole) refuse("braid.role is not the session's role");
  const brSessionId = bytes(f("session_id"), "braid.session_id", SESSION_ID_BYTES);
  if (toHex(brSessionId) !== sessionId) refuse("braid.session_id is not the session id's 8 bytes");
  const epoch = u32(f("epoch"), "braid.epoch");
  if (epoch < 1) refuse("braid.epoch must be at least 1");
  const lastMixed = u32(f("last_mixed"), "braid.last_mixed");
  if (lastMixed > epoch || lastMixed < epoch - 2)
    refuse("braid.last_mixed must lie in epoch − 2 … epoch");
  // The stall rule's two fields (D5 rule R): never defaulted. The epoch our send
  // chain began in is never past the braid's (`mixForTurn` writes the current one), the
  // initiator's first chain is epoch 1's, and a round trip is counted only while our
  // current chain began in this epoch (`acceptTurn`; `enterEpoch` resets the count).
  const roundTripsInEpoch = safeInt(f("round_trips_in_epoch"), "braid.round_trips_in_epoch");
  const sendChainEpoch = safeInt(f("send_chain_epoch"), "braid.send_chain_epoch");
  if (sendChainEpoch > epoch) refuse("braid.send_chain_epoch is past the braid's epoch");
  if (brRole === "initiator" && sendChainEpoch < 1)
    refuse("braid.send_chain_epoch of an initiator is at least 1 (its first chain is epoch 1's)");
  if (roundTripsInEpoch > 0 && sendChainEpoch !== epoch)
    refuse("braid.round_trips_in_epoch counted while the send chain began before this epoch");
  const failedRaw = f("failed");
  let failed: BraidFailure | null = null;
  if (failedRaw !== null) {
    if (!BRAID_FAILURES.has(failedRaw as BraidFailure))
      refuse(`braid.failed ${String(failedRaw)} is not a failure`);
    failed = failedRaw as BraidFailure;
  }
  const unmixedRaw = f("unmixed");
  let unmixed: BraidState["unmixed"] = null;
  if (unmixedRaw !== null) {
    const u = object(unmixedRaw, "braid.unmixed");
    unmixed = {
      epoch: u32(present(u, "epoch", "braid.unmixed"), "braid.unmixed.epoch"),
      secret: bytes(present(u, "secret", "braid.unmixed"), "braid.unmixed.secret", 32),
      peerHolds: bool(present(u, "peer_holds", "braid.unmixed"), "braid.unmixed.peer_holds"),
    };
    if (unmixed.epoch !== lastMixed + 1) refuse("braid.unmixed.epoch must be last_mixed + 1");
    if (unmixed.epoch > epoch) refuse("braid.unmixed.epoch is past the braid's epoch");
  }
  const ownerRaw = f("owner");
  const encRaw = f("encapsulator");
  let owner: OwnerPart | null = null;
  let encapsulator: EncapsulatorPart | null = null;
  if (ownerRaw !== null) {
    const o = object(ownerRaw, "braid.owner");
    const g = (k: string) => present(o, k, "braid.owner");
    owner = {
      seed: bytesOrNull(g("seed"), "braid.owner.seed", 64),
      keyData: bytesOrNull(g("key_data"), "braid.owner.key_data", 1344),
      keyNext: safeInt(g("key_next"), "braid.owner.key_next"),
      c2Seen: bool(g("c2_seen"), "braid.owner.c2_seen"),
      // Fewer than k: the module decodes on the codeword that reaches k.
      c1Words: codewords(g("c1_words"), "braid.owner.c1_words", 4),
      c1: bytesOrNull(g("c1"), "braid.owner.c1", 960),
      c2Block: bytesOrNull(g("c2_block"), "braid.owner.c2_block", PQ_CHUNK_BYTES),
    };
    if ((owner.seed === null) !== (owner.keyData === null))
      refuse("braid.owner holds a seed without its key, or a key without its seed");
    if (
      owner.keyData === null &&
      (owner.keyNext !== 0 || owner.c2Seen || owner.c1Words.length || owner.c1 || owner.c2Block)
    ) {
      refuse("braid.owner has exchange state before its key was sampled");
    }
    if (owner.c1 && owner.c1Words.length)
      refuse("braid.owner holds C1 codewords past a decoded C1");
    if (owner.c2Block && !owner.c2Seen) refuse("braid.owner holds a C2 it has not seen");
  }
  if (encRaw !== null) {
    const e = object(encRaw, "braid.encapsulator");
    const g = (k: string) => present(e, k, "braid.encapsulator");
    encapsulator = {
      keyWords: codewords(g("key_words"), "braid.encapsulator.key_words", 6),
      header: bytesOrNull(g("header"), "braid.encapsulator.header", 64),
      m: bytesOrNull(g("m"), "braid.encapsulator.m", 32),
      c1: bytesOrNull(g("c1"), "braid.encapsulator.c1", 960),
      c2Block: bytesOrNull(g("c2_block"), "braid.encapsulator.c2_block", PQ_CHUNK_BYTES),
      c1Next: safeInt(g("c1_next"), "braid.encapsulator.c1_next"),
      c2Next: safeInt(g("c2_next"), "braid.encapsulator.c2_next"),
      lastWasC2: bool(g("last_was_c2"), "braid.encapsulator.last_was_c2"),
    };
    if (encapsulator.header === null) {
      if (
        encapsulator.c1 ||
        encapsulator.m ||
        encapsulator.c2Block ||
        encapsulator.c1Next ||
        encapsulator.c2Next
      ) {
        refuse("braid.encapsulator has exchange state before the header");
      }
    } else {
      if (!encapsulator.c1) refuse("braid.encapsulator holds a header without c1");
      if ((encapsulator.m === null) === (encapsulator.c2Block === null)) {
        refuse("braid.encapsulator holds exactly one of m and C2 once it has the header");
      }
    }
    if (encapsulator.c2Block) {
      if (encapsulator.keyWords.length)
        refuse("braid.encapsulator holds KEY codewords past a decoded KEY");
      const held = unmixed !== null && unmixed.epoch === epoch;
      if (!held && lastMixed !== epoch)
        refuse("braid.encapsulator made C2 without holding the epoch's secret");
    }
    if (encapsulator.c2Next === 0 && encapsulator.lastWasC2)
      refuse("braid.encapsulator sent no C2 yet says its last was one");
  }
  if (failed !== null) {
    if (owner || encapsulator || unmixed) refuse("a failed braid holds no part and no secret");
  } else {
    if ((owner === null) === (encapsulator === null))
      refuse("a running braid holds exactly one part");
    if ((owner !== null) !== ownsKeyOf(brRole, epoch))
      refuse("braid's part is not its role in this epoch");
    if (owner?.keyData && unmixed) refuse("a sampled key owner holds an unmixed secret (the gate)");
    // The relations the module keeps between the epochs and the one unmixed slot:
    // each a state only a writer's bug makes, named here.
    if (unmixed?.epoch === epoch) {
      if (!encapsulator?.c2Block) {
        refuse("braid.unmixed of this epoch is held only by an encapsulator that made C2");
      }
      if (unmixed.peerHolds) refuse("braid.unmixed of this epoch cannot be known to the peer yet");
    }
    if (unmixed?.epoch === epoch - 1 && !unmixed.peerHolds) {
      refuse("braid.unmixed of the previous epoch is one the peer is known to hold");
    }
    const started =
      owner?.keyData != null ||
      encapsulator?.header != null ||
      (encapsulator?.keyWords.length ?? 0) > 0;
    if (started && lastMixed < epoch - 1) {
      refuse("braid's exchange started before epoch − 1 was mixed (the gate)");
    }
    if (lastMixed === epoch - 2 && unmixed?.epoch !== epoch - 1) {
      refuse("braid.last_mixed is epoch − 2 without epoch − 1's secret held");
    }
  }
  return {
    role: brRole,
    sessionId: brSessionId,
    epoch,
    lastMixed,
    owner,
    encapsulator,
    unmixed,
    roundTripsInEpoch,
    sendChainEpoch,
    failed,
  };
}

/** A version-6 blob, strictly: every field present, every invariant held, else refused by name. */
export function parseSessionS2(blob: string): RatchetSessionStateS2 {
  let raw: unknown;
  try {
    raw = JSON.parse(blob);
  } catch {
    return refuse("state is not valid JSON");
  }
  const w = object(raw, "state");
  const f = (k: string) => present(w, k, "state");
  if (f("version") === STATE_VERSION) {
    // Version 5 is suite 1's state (`parseSession`).
    throw new SuiteMismatchError("ratchet session state version 5", 1, 2);
  }
  if (f("version") !== STATE_VERSION_S2) refuse(`unsupported state version ${String(w.version)}`);
  const suite = requireSessionSuite(f("suite"), "ratchet session");
  if (suite !== 2) throw new SuiteMismatchError("ratchet session state version 6", suite, 2);
  const sessionRole = role(f("role"), "role");
  const sessionId = str(f("session_id"), "session_id");
  if (!/^[0-9a-f]{16}$/.test(sessionId)) refuse("session_id must be 16 lowercase hex characters");
  const braid = braidOf(f("braid"), sessionRole, sessionId);
  const chain = (v: unknown, what: string, receive: boolean) => {
    if (v === null) return null;
    const c = object(v, what);
    const g = (k: string) => present(c, k, what);
    const common = {
      chainKey: bytes(g("chain_key"), `${what}.chain_key`, 32),
      headerKey: bytes(g("header_key"), `${what}.header_key`, 32),
      messageNumber: u32(g("message_number"), `${what}.message_number`),
      mixEpoch: u32(g("mix_epoch"), `${what}.mix_epoch`),
    };
    if (common.mixEpoch > braid.lastMixed)
      refuse(`${what}.mix_epoch names an epoch the braid has not mixed`);
    return receive
      ? { ...common, chainId: str(g("chain_id"), `${what}.chain_id`) }
      : {
          ...common,
          previousChainLength: u32(g("previous_chain_length"), `${what}.previous_chain_length`),
        };
  };
  const ourRaw = f("our_keys");
  let ourKeys: RatchetSessionStateS2["ourKeys"] = null;
  if (ourRaw !== null) {
    const k = object(ourRaw, "our_keys");
    ourKeys = {
      x25519Secret: bytes(present(k, "x25519_secret", "our_keys"), "our_keys.x25519_secret", 32),
      x25519Public: bytes(present(k, "x25519_public", "our_keys"), "our_keys.x25519_public", 32),
    };
  }
  const retiredRaw = f("retired_receive_header_keys");
  if (!Array.isArray(retiredRaw)) refuse("retired_receive_header_keys must be an array");
  if ((retiredRaw as unknown[]).length > RETIRED_CHAINS_S2) {
    refuse(`retired_receive_header_keys holds more than ${RETIRED_CHAINS_S2} chains`);
  }
  const skippedRaw = f("skipped");
  if (!Array.isArray(skippedRaw)) refuse("skipped must be an array");
  const peerRatchetPublic = bytesOrNull(f("peer_ratchet_public"), "peer_ratchet_public", 32);
  const send = chain(f("send"), "send", false) as RatchetSessionStateS2["send"];
  const receive = chain(f("receive"), "receive", true) as RatchetSessionStateS2["receive"];
  const nextReceiveHeaderKey = bytes(f("next_receive_header_key"), "next_receive_header_key", 32);
  // The relations between the chains.
  if (send && !ourKeys) refuse("send is set without our_keys");
  // A chain we send on began in some epoch: a responder's first is a turn.
  if (send && braid.sendChainEpoch < 1) refuse("send is set while braid.send_chain_epoch is 0");
  if (receive) {
    if (!peerRatchetPublic) refuse("receive is set without peer_ratchet_public");
    if (receive.chainId !== toHex(peerRatchetPublic!)) {
      refuse("receive.chain_id is not hex(peer_ratchet_public)");
    }
  }
  const retiredReceiveHeaderKeys = (retiredRaw as unknown[]).map((r, i) => {
    const o = object(r, `retired[${i}]`);
    const mixEpoch = u32(present(o, "mix_epoch", `retired[${i}]`), `retired[${i}].mix_epoch`);
    if (mixEpoch > braid.lastMixed)
      refuse(`retired[${i}].mix_epoch names an epoch the braid has not mixed`);
    return {
      chainId: str(present(o, "chain_id", `retired[${i}]`), `retired[${i}].chain_id`),
      headerKey: bytes(present(o, "header_key", `retired[${i}]`), `retired[${i}].header_key`, 32),
      mixEpoch,
    };
  });
  const receiveKeys = [
    ...(receive ? [receive.headerKey] : []),
    nextReceiveHeaderKey,
    ...retiredReceiveHeaderKeys.map(r => r.headerKey),
  ].map(k => toHex(k));
  if (new Set(receiveKeys).size !== receiveKeys.length) {
    refuse("the receive header keys (current, next, retired) repeat one another");
  }
  return {
    suite: 2,
    role: sessionRole,
    rootKey: bytes(f("root_key"), "root_key", 32),
    ourKeys,
    peerRatchetPublic,
    send,
    receive,
    nextSendHeaderKey: bytes(f("next_send_header_key"), "next_send_header_key", 32),
    nextReceiveHeaderKey,
    retiredReceiveHeaderKeys,
    skipped: (skippedRaw as unknown[]).map((r, i) => {
      const o = object(r, `skipped[${i}]`);
      return {
        chainId: str(present(o, "chain_id", `skipped[${i}]`), `skipped[${i}].chain_id`),
        messageNumber: u32(
          present(o, "message_number", `skipped[${i}]`),
          `skipped[${i}].message_number`,
        ),
        messageKey: bytes(
          present(o, "message_key", `skipped[${i}]`),
          `skipped[${i}].message_key`,
          32,
        ),
        storedAtMs: safeInt(
          present(o, "stored_at_ms", `skipped[${i}]`),
          `skipped[${i}].stored_at_ms`,
        ),
      };
    }),
    pendingPreviousChainLength: u32(
      f("pending_previous_chain_length"),
      "pending_previous_chain_length",
    ),
    totalSent: safeInt(f("total_sent"), "total_sent"),
    sendHighwater: safeInt(f("send_highwater"), "send_highwater"),
    installSalt: bytes(f("install_salt"), "install_salt"),
    senderDeviceId: str(f("sender_device_id"), "sender_device_id"),
    sessionId,
    braid,
    confirmationSeal: bytesOrNull(f("confirmation_seal"), "confirmation_seal"),
    sendConfirmation: bytesOrNull(f("send_confirmation"), "send_confirmation"),
    expectConfirmation: bytesOrNull(f("expect_confirmation"), "expect_confirmation"),
    handshakeId: (() => {
      const v = f("handshake_id");
      return v === null ? null : str(v, "handshake_id");
    })(),
    pendingHandshake: (() => {
      // Suite 1's reader names its own refusal; here it is version 6's.
      try {
        return pendingHandshake(f("pending_handshake") as WireState["pending_handshake"]);
      } catch (err) {
        return refuse(
          err instanceof Error ? err.message.replace(/^parseSession: /, "") : String(err),
        );
      }
    })(),
  };
}

/** The chains moved past that a suite-2 state keeps, as `ratchetSessionS2` does. */
const RETIRED_CHAINS_S2 = 5;

// ---------------------------------------------------------------------------
// Either suite's state, by its version.

/** A stored session of either suite: version 5 is suite 1's, version 6 suite 2's. */
export type AnySessionState = RatchetSessionState | RatchetSessionStateS2;

/** Is this a suite-2 session? The one test every caller of the union narrows by. */
export function isSessionS2(state: AnySessionState): state is RatchetSessionStateS2 {
  return state.suite === 2;
}

/**
 * Read a stored session of either suite: the version decides which reader runs,
 * and each reader holds its own shape strictly. A version neither knows is a
 * session written by a newer build, refused by its number ("unsupported state
 * version"), never read with a shape guessed for it.
 *
 * The dispatch is what keeps a version-6 row a SESSION: read by suite 1's
 * reader alone it is "unreadable", and the next send replaces it with a suite-1
 * handshake.
 */
export function parseAnySession(blob: string): AnySessionState {
  let raw: unknown;
  try {
    raw = JSON.parse(blob);
  } catch {
    throw new Error("parseAnySession: state is not valid JSON");
  }
  if (typeof raw !== "object" || raw === null) {
    throw new Error("parseAnySession: state is not an object");
  }
  const version = (raw as { version?: unknown }).version;
  // MUTATION: version 6 sent to `parseSession` — a suite-2 row is unreadable.
  if (version === STATE_VERSION_S2) return parseSessionS2(blob);
  if (version === STATE_VERSION) return parseSession(blob);
  throw new Error(`parseAnySession: unsupported state version ${String(version)}`);
}

/** Write a session of either suite, by the suite it runs under. */
export function serializeAnySession(state: AnySessionState): string {
  return isSessionS2(state) ? serializeSessionS2(state) : serializeSession(state);
}
