/**
 * Two real suite-2 sessions (`ratchetSessionS2`), for the specs that
 * hold a version-6 row. Nothing in the app makes one yet: these
 * are made the way a suite-2 handshake will make them, straight from a shared root.
 *
 * The braid runs on the core's own primitives (`braidCoreCrypto`, through `sessionOps`),
 * so the sessions are not reproducible byte for byte: the specs that use them assert
 * behaviour, never bytes (V5/V6 pin the bytes, `ratchet-session-s2`).
 */
import nacl from "tweetnacl";

import { initialHeaderKeys } from "@/data/crypto/v2/ratchetHeader";
import {
  sessionFromHandshakeS2,
  type RatchetSessionStateS2,
  type X25519RatchetPair,
} from "@/data/crypto/v2/ratchetSessionS2";
import {
  decryptSession,
  encryptSession,
  isSessionS2,
  type AnySessionState,
  type RatchetKeyDraw,
} from "@/data/crypto/v2/sessionOps";

export function x25519RatchetPair(): X25519RatchetPair {
  const pair = nacl.box.keyPair();
  return { x25519Secret: pair.secretKey, x25519Public: pair.publicKey };
}

/** A send on a suite-2 session draws X25519 alone; a suite-1 draw here is a wrong turn. */
export const suite2Draw: RatchetKeyDraw = {
  suite1: () => {
    throw new Error("a suite-2 session drew suite 1's ratchet keys");
  },
  suite2: x25519RatchetPair,
};

/** The initiator ("alice-device") and the responder ("bob-device") of one suite-2 session. */
export function suite2Pair(): { alice: RatchetSessionStateS2; bob: RatchetSessionStateS2 } {
  const rootKey = nacl.randomBytes(32);
  const hk = initialHeaderKeys(rootKey);
  // The responder's handshake ratchet key: the initiator's first chain turns on it.
  const spk = x25519RatchetPair();
  const alice = sessionFromHandshakeS2({
    suite: 2,
    role: "initiator",
    rootKey,
    ourKeys: x25519RatchetPair(),
    peerRatchetPublic: spk.x25519Public,
    sendHeaderKey: hk.initiatorToResponder,
    receiveHeaderKey: hk.responderToInitiator,
    senderDeviceId: "alice-device",
    installSalt: nacl.randomBytes(16),
  });
  const bob = sessionFromHandshakeS2({
    suite: 2,
    role: "responder",
    rootKey,
    ourKeys: spk,
    peerRatchetPublic: null,
    sendHeaderKey: hk.responderToInitiator,
    receiveHeaderKey: hk.initiatorToResponder,
    senderDeviceId: "bob-device",
    installSalt: nacl.randomBytes(16),
  });
  return { alice, bob };
}

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Seal `text` on a suite-2 session (`sessionOps`). */
export function sayS2(state: AnySessionState, text: string, nowMs: number) {
  const sent = encryptSession(state, enc.encode(text), suite2Draw, nowMs);
  return { state: asSuite2(sent.state), message: sent.message };
}

/** Open a message on a suite-2 session (`sessionOps`), or throw with the refusal. */
export function readS2(
  state: AnySessionState,
  message: { header: Uint8Array; body: Uint8Array },
  nowMs: number,
) {
  const opened = decryptSession(state, message, nowMs);
  if (!opened.ok) throw new Error(`decrypt refused: ${opened.reason}`);
  return { state: asSuite2(opened.state), text: dec.decode(opened.plaintext) };
}

export function asSuite2(state: AnySessionState | null | undefined): RatchetSessionStateS2 {
  if (!state || !isSessionS2(state)) throw new Error("expected a suite-2 session");
  return state;
}
