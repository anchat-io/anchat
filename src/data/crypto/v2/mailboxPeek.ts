/**
 * The mailbox peek credential (iPhone notification extension; server side
 * `serverless/oramahost/mailboxpeek.go`, function `mailbox-peek`).
 *
 * The extension signs `mailbox.peek { mailbox_id, after_seq, at_min, sig }` in
 * Swift (CryptoKit); this app never signs one. This file is the TypeScript
 * reference of the signed bytes, so that the three implementations (Go, TS,
 * Swift) are held to ONE vector (`tests/vectors/mailbox-peek.json`):
 *
 *   sig = Ed25519(peek_seed, canonical("anchat-mailbox-peek-v1", mailbox_id, after_seq, at_min))
 *
 * `canonical` is the app's own framing (`canonicalBytes`): each field is
 * `len(4, big-endian) ‖ bytes`, a string in UTF-8, a number as its DECIMAL
 * string. The peek key is minted on the device and its public half is sent with
 * `mailbox.register` (`PeekKeyKeeper`).
 */

import { ed25519PublicKey, ed25519Sign } from "@/data/crypto/core";
import { canonicalBytes } from "./canonical";

/** The first field of the bytes a peek signs (`oh.LabelMailboxPeek`). */
export const MAILBOX_PEEK_LABEL = "anchat-mailbox-peek-v1";

/** `oh.CanonicalMailboxPeek`. */
export function canonicalMailboxPeek(
  mailboxId: string,
  afterSeq: number,
  atMin: number,
): Uint8Array {
  return canonicalBytes([MAILBOX_PEEK_LABEL, mailboxId, afterSeq, atMin]);
}

/** The signature of the peek key over a request's bytes. */
export function signMailboxPeek(
  peekSeed: Uint8Array,
  mailboxId: string,
  afterSeq: number,
  atMin: number,
): Uint8Array {
  return ed25519Sign(peekSeed, canonicalMailboxPeek(mailboxId, afterSeq, atMin));
}

/** The public half `mailbox.register` is given (the one standard base64 spelling of 32 bytes). */
export function peekPublicKey(peekSeed: Uint8Array): Uint8Array {
  return ed25519PublicKey(peekSeed);
}
