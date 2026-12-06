/**
 * The deposit kinds a call's frames travel as, and the relay's size bound. Kept apart from `CallOverDoors` so the inbox and its tests read them
 * without the ring seal's native module.
 */

import { DEPOSIT_KIND } from "@/data/crypto/v2/deposit";
import { DEPOSIT_CLASS_BYTES } from "@/data/crypto/v2/wireSizes.gen";
import {
  ENVELOPE_CONFIRM,
  ENVELOPE_HANDSHAKE,
  ENVELOPE_RATCHET,
  envelopeKind,
} from "@/data/crypto/v2/directEnvelope";

/** The deposit kind of a call-domain envelope. */
export function callDepositKind(envelope: Uint8Array): number {
  const kind = envelopeKind(envelope);
  if (kind === ENVELOPE_HANDSHAKE) return DEPOSIT_KIND.CALL_HANDSHAKE;
  if (kind === ENVELOPE_RATCHET) return DEPOSIT_KIND.CALL_RATCHET;
  if (kind === ENVELOPE_CONFIRM) return DEPOSIT_KIND.CALL_CONFIRM;
  throw new Error(`call: envelope kind ${String(kind)} is no call envelope`);
}

/** Whether a deposit kind carries a call frame (the pipeline hands these to `CallInbox`). */
export function isCallDepositKind(kind: number): boolean {
  return (
    kind === DEPOSIT_KIND.CALL_HANDSHAKE ||
    kind === DEPOSIT_KIND.CALL_RATCHET ||
    kind === DEPOSIT_KIND.CALL_CONFIRM
  );
}

/** A relayed blob is one size class. */
export const RELAY_MAX_BYTES = DEPOSIT_CLASS_BYTES;
