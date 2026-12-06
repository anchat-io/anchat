/**
 * Which signed prekey does a held handshake name?
 *
 * A first message waiting on the server for its sender to be judged opens only
 * under the signed prekey its handshake names. That name is inside the
 * handshake's outer seal, sealed to this device's credential keys, so it is read
 * here the way the open reads it — and nowhere else is it known.
 *
 * (The scan of stored message rows for the same name went with the DM fan-out
 * payload those rows held: a DM is deposits now.)
 */

import { MlKem } from "@/data/crypto/pqc/MlKem";
import {
  decodeHandshakeEnvelope,
  envelopeKind,
  ENVELOPE_HANDSHAKE,
} from "@/data/crypto/v2/directEnvelope";
import { openHandshake } from "@/data/crypto/v2/bootstrapEnvelope";
import { parseHandshakeOffer } from "@/data/crypto/v2/pqxdhWire";

interface IdentityKeys {
  x25519Secret: Uint8Array;
  mlkemSeed: Uint8Array;
}

/**
 * The signed prekey ONE pairwise envelope addressed to this device names (a held handshake
 * deposit: its bytes are on the server, so the name is read at its filing and kept on
 * the wait). Null when the envelope is not a handshake, or is one these identity keys cannot open
 * (its outer seal is to this device's credential keys, which never change under its id: it will
 * never open here, and names no pair that could).
 */
export function signedPrekeyNamedByEnvelope(
  envelope: Uint8Array,
  identity: IdentityKeys,
): string | null {
  let sealedHandshake: Uint8Array;
  try {
    if (envelopeKind(envelope) !== ENVELOPE_HANDSHAKE) return null;
    sealedHandshake = decodeHandshakeEnvelope(envelope).sealedHandshake;
  } catch {
    return null;
  }
  const recipient = {
    x25519SecretKey: identity.x25519Secret,
    mlkemSecretKey: MlKem.keygenFromSeed(identity.mlkemSeed).secretKey,
  };
  try {
    return parseHandshakeOffer(openHandshake(sealedHandshake, recipient).headerBytes).spkId;
  } catch {
    return null;
  }
}
