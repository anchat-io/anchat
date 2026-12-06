/**
 * The sender certificate: who wrote a deposit,
 * proved to its recipient and to nobody else.
 *
 * WHERE IT RIDES
 *
 * Sealed-layer extension type 1 (`sealedLayer.ts`), with extension type 2 —
 * `sealed_at`, the unix milliseconds at which the sealer sealed — beside it, in
 * the body of the ratchet message of every pairwise envelope a deposit carries.
 * Inside two seals: the network never reads it. The outer hint a deposit carries
 * (`deposit.ts`) says which session to try; it is believed only once the
 * envelope opened under that session and this certificate agrees.
 *
 * WHAT IT IS
 *
 *   cert_body = canonical("anchat-sender-cert-v1", suite, sender_user_id,
 *                         sender_device_id, roster_version, epoch, not_before,
 *                         not_after, recipient_binding)
 *   recipient_binding = SHA-256(canonical("anchat-sender-cert-binding-v1",
 *                         recipient_user_id, recipient_device_id, epoch))
 *   ext1 = canonical(cert_body, Ed25519(I_dev, cert_body))
 *
 * Signed by the sender DEVICE's identity key, which `I_acct` bound in the
 * credential: `I_acct` stays cold. Times in unix seconds (the mint floored to
 * the minute), the lifetime exactly one day, `epoch = floor(not_before / 86400)`.
 * The binding names one recipient device and one epoch, so a certificate cannot
 * be reused toward another device or another day.
 *
 * WHY sealed_at AND NOT THE MESSAGE'S sent_at: a queued send is sealed by
 * the flusher when it is sent — hours after the tap the message's
 * `sent_at` names — and control plaintexts carry no `sent_at` at all.
 *
 * TWELVE CHECKS, IN ORDER, EACH REFUSED BY NAME (`verifySenderCert`). A message
 * never shows before all twelve hold. "The sender's roster is behind the
 * certificate" (`SENDER_CERT_ROSTER_AHEAD`) is the one that is not final: the
 * roster may catch up, and two facts get two names.
 */

import { canonicalBytes, parseCanonical } from "./canonical";
import { requireKnownSuite, suiteRefusalVerdict, unhandledSuiteRefusal } from "./cipherSuite";
import { verifyEd25519Strict } from "./ed25519Strict";
import { isDeviceId } from "./rosterWire";
import { ed25519SignDetached, sha256 } from "@/data/crypto/core";

const LABEL_SENDER_CERT = "anchat-sender-cert-v1";
const LABEL_SENDER_CERT_BINDING = "anchat-sender-cert-binding-v1";

/** One epoch of certificates: a UTC day in seconds. */
export const CERT_EPOCH_S = 86400;
/** How long a certificate is valid from its `not_before`. */
export const CERT_LIFETIME_S = 86400;
/** How many epochs a certificate may lie from the deposit's minute. */
export const EPOCH_SKEW = 1;
/** How far `sealed_at` may lie from the minute the server accepted the deposit. */
export const ACCEPT_WINDOW_MS = 900_000;

const BINDING_BYTES = 32;
const SIGNATURE_BYTES = 64;
const CERT_BODY_FIELDS = 9;

/** Lowercase UUIDv4: the form every user id takes (`user-create`). */
const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Whether `v` is a user id in the one form the server mints. */
export function isUserId(v: string): boolean {
  return USER_ID.test(v);
}

export type SenderCertRefusal =
  | "SENDER_CERT_MISSING"
  | "SENDER_CERT_MALFORMED"
  // Check 3: a certificate naming no suite, or a session suite.
  | "SENDER_CERT_NO_SUITE"
  | "SENDER_CERT_WRONG_SCOPE"
  | "SENDER_HINT_MISMATCH"
  | "SENDER_SESSION_MISMATCH"
  | "SENDER_CERT_ROSTER_AHEAD"
  | "SENDER_CERT_DEVICE_NOT_STANDING"
  | "SENDER_CERT_BAD_SIGNATURE"
  | "SENDER_CERT_MISBOUND"
  | "SENDER_CERT_EPOCH_SKEW"
  | "SENDER_CERT_EXPIRED"
  | "DEPOSIT_STALE";

/**
 * The sender device's standing by the rule, when it does not stand. `lapsed`,
 * `removed` and `credential-mismatch` are verdicts of the roster held (at or after the
 * certificate's version, check 6). `credential-unheld` is not: that roster lists the device,
 * unrevoked and in its window, and this device holds no credential of it to verify the
 * certificate by (no door served one, no handshake of it opened here) — a fact a door read or
 * the device's handshake changes.
 */
export type SenderNotStanding = "lapsed" | "removed" | "credential-mismatch" | "credential-unheld";

/**
 * A certificate refused, by name. `final: false` only for what may still change: a roster that
 * may catch up, or a listed device whose credential is not held yet.
 */
export class SenderCertError extends Error {
  readonly code: SenderCertRefusal;
  readonly final: boolean;
  /** For `SENDER_CERT_DEVICE_NOT_STANDING`: the standing rule's own name. */
  readonly standing?: SenderNotStanding;
  constructor(code: SenderCertRefusal, message: string, standing?: SenderNotStanding) {
    super(`sender certificate: ${message} [${code}]`);
    this.name = "SenderCertError";
    this.code = code;
    this.final = code !== "SENDER_CERT_ROSTER_AHEAD" && standing !== "credential-unheld";
    this.standing = standing;
  }
}

const utf8 = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

/** The binding of a certificate to one recipient device in one epoch. */
export function recipientBinding(
  recipientUserId: string,
  recipientDeviceId: string,
  epoch: number,
): Uint8Array {
  return sha256(
    canonicalBytes([LABEL_SENDER_CERT_BINDING, recipientUserId, recipientDeviceId, epoch]),
  );
}

export interface SenderCertFields {
  suite: number;
  senderUserId: string;
  senderDeviceId: string;
  rosterVersion: number;
  epoch: number;
  notBefore: number;
  notAfter: number;
  recipientBinding: Uint8Array;
}

/** The exact bytes the sender device signs. */
export function certBody(f: SenderCertFields): Uint8Array {
  return canonicalBytes([
    LABEL_SENDER_CERT,
    f.suite,
    f.senderUserId,
    f.senderDeviceId,
    f.rosterVersion,
    f.epoch,
    f.notBefore,
    f.notAfter,
    f.recipientBinding,
  ]);
}

export interface MintSenderCertInput {
  /** The suite of the SENDER's credential. */
  suite: number;
  senderUserId: string;
  senderDeviceId: string;
  /** The sender's verified roster head when it mints. */
  rosterVersion: number;
  recipientUserId: string;
  recipientDeviceId: string;
  /** Server time, never the raw device clock. */
  nowMs: number;
  /** The sender device's Ed25519 identity key, `seed ‖ public` (64 bytes). */
  deviceSecretKey: Uint8Array;
}

/** The fields a certificate minted at `nowMs` carries: the minute, its epoch, one day of life. */
export function senderCertFields(
  input: Omit<MintSenderCertInput, "deviceSecretKey">,
): SenderCertFields {
  if (!Number.isSafeInteger(input.nowMs) || input.nowMs < 0) {
    throw new Error(`mintSenderCert: ${input.nowMs} is not a time`);
  }
  const notBefore = Math.floor(input.nowMs / 60_000) * 60;
  const epoch = Math.floor(notBefore / CERT_EPOCH_S);
  return {
    suite: requireKnownSuite(input.suite, "sender certificate"),
    senderUserId: input.senderUserId,
    senderDeviceId: input.senderDeviceId,
    rosterVersion: input.rosterVersion,
    epoch,
    notBefore,
    notAfter: notBefore + CERT_LIFETIME_S,
    recipientBinding: recipientBinding(input.recipientUserId, input.recipientDeviceId, epoch),
  };
}

/** Extension 1's bytes: the certificate body and the device's signature over it. */
export function mintSenderCert(input: MintSenderCertInput): Uint8Array {
  if (!isUserId(input.senderUserId) || !isDeviceId(input.senderDeviceId)) {
    throw new Error("mintSenderCert: the sender is not a user id and a device id");
  }
  if (!Number.isSafeInteger(input.rosterVersion) || input.rosterVersion < 1) {
    throw new Error(`mintSenderCert: roster version ${input.rosterVersion} is not a version`);
  }
  const body = certBody(senderCertFields(input));
  return canonicalBytes([body, ed25519SignDetached(body, input.deviceSecretKey)]);
}

/** A decimal in the one spelling canonical bytes write: no sign, no leading zero, safe. */
function canonicalNumber(bytes: Uint8Array, what: string): number {
  let text: string;
  try {
    text = dec.decode(bytes);
  } catch {
    throw new SenderCertError("SENDER_CERT_MALFORMED", `${what} is not text`);
  }
  if (!/^(0|[1-9][0-9]*)$/.test(text) || !Number.isSafeInteger(Number(text))) {
    throw new SenderCertError("SENDER_CERT_MALFORMED", `${what} is not a canonical decimal`);
  }
  return Number(text);
}

function text(bytes: Uint8Array, what: string): string {
  try {
    return dec.decode(bytes);
  } catch {
    throw new SenderCertError("SENDER_CERT_MALFORMED", `${what} is not text`);
  }
}

/** A certificate read exactly: check 2, before anything is believed. */
export interface ParsedSenderCert extends SenderCertFields {
  body: Uint8Array;
  signature: Uint8Array;
}

export function parseSenderCert(ext1: Uint8Array): ParsedSenderCert {
  let outer: Uint8Array[];
  let fields: Uint8Array[];
  try {
    outer = parseCanonical(ext1);
    if (outer.length !== 2) throw new Error(`${outer.length} fields, not body and signature`);
    fields = parseCanonical(outer[0]);
  } catch (err) {
    throw new SenderCertError(
      "SENDER_CERT_MALFORMED",
      err instanceof SenderCertError ? err.message : String((err as Error).message ?? err),
    );
  }
  if (fields.length !== CERT_BODY_FIELDS) {
    throw new SenderCertError("SENDER_CERT_MALFORMED", `body holds ${fields.length} fields`);
  }
  if (text(fields[0], "label") !== LABEL_SENDER_CERT) {
    throw new SenderCertError("SENDER_CERT_MALFORMED", "not a sender certificate");
  }
  const suite = canonicalNumber(fields[1], "suite");
  const senderUserId = text(fields[2], "sender_user_id");
  const senderDeviceId = text(fields[3], "sender_device_id");
  if (!isUserId(senderUserId) || !isDeviceId(senderDeviceId)) {
    throw new SenderCertError(
      "SENDER_CERT_MALFORMED",
      "the sender is not a user id and a device id",
    );
  }
  const rosterVersion = canonicalNumber(fields[4], "roster_version");
  const epoch = canonicalNumber(fields[5], "epoch");
  const notBefore = canonicalNumber(fields[6], "not_before");
  const notAfter = canonicalNumber(fields[7], "not_after");
  const binding = fields[8];
  const signature = outer[1];
  if (rosterVersion < 1) {
    throw new SenderCertError("SENDER_CERT_MALFORMED", "roster_version is not a version");
  }
  if (binding.length !== BINDING_BYTES || signature.length !== SIGNATURE_BYTES) {
    throw new SenderCertError("SENDER_CERT_MALFORMED", "binding or signature of the wrong length");
  }
  if (notAfter !== notBefore + CERT_LIFETIME_S || epoch !== Math.floor(notBefore / CERT_EPOCH_S)) {
    throw new SenderCertError("SENDER_CERT_MALFORMED", "the window is not one epoch's day");
  }
  return {
    suite,
    senderUserId,
    senderDeviceId,
    rosterVersion,
    epoch,
    notBefore,
    notAfter,
    recipientBinding: binding,
    body: outer[0],
    signature,
  };
}

/** What a verified certificate says: the sender, proved. */
export interface VerifiedSender {
  senderUserId: string;
  senderDeviceId: string;
  rosterVersion: number;
  sealedAtMs: number;
}

/** What the standing rule says of the sender device at open. */
export type SenderStanding =
  | { standing: true; ed25519Pub: Uint8Array }
  | { standing: false; reason: SenderNotStanding };

export interface VerifySenderCertInput {
  /** The opened layer's extensions (`openLayerWithExtensions`). */
  extensions: { senderCert?: Uint8Array; sealedAtMs?: number };
  /** The deposit's outer hint (`openDeposit`). */
  hint: { senderUserId: string; senderDeviceId: string };
  /**
   * The session the envelope opened under. Null for a group deposit (kind 0x20): no pairwise session carried it, so check 5 has nothing to compare and
   * the caller compares the certificate's sender with the sender the group
   * payload names instead (`GROUP_SENDER_MISMATCH`).
   */
  session: { peerUserId: string; peerDeviceId: string } | null;
  /** This device. */
  self: { userId: string; deviceId: string };
  /** The minute the server accepted the deposit (`mailbox.pull`). */
  depositedMin: number;
  /** The sender's verified roster as this device holds it. */
  senderRoster: {
    /** The version held, or null when none is. */
    heldVersion: () => Promise<number | null>;
    /** Fetch and verify it afresh, once. */
    refresh: () => Promise<void>;
  };
  /**
   * The device listed under the keys the session was made with, and standing
   * at open: its credential's Ed25519 key, or why not.
   */
  senderStanding: () => Promise<SenderStanding>;
}

/**
 * The twelve checks of a sender certificate, in order. Throws `SenderCertError`
 * (or the suite's own error at check 3); answers the proved sender.
 */
export async function verifySenderCert(input: VerifySenderCertInput): Promise<VerifiedSender> {
  const { senderCert, sealedAtMs } = input.extensions;
  // 1. Both present: a layer with neither carries no certificate; one alone is a
  //    certificate nobody could check.
  if (senderCert === undefined && sealedAtMs === undefined) {
    throw new SenderCertError("SENDER_CERT_MISSING", "the layer carries none");
  }
  if (senderCert === undefined || sealedAtMs === undefined) {
    throw new SenderCertError(
      "SENDER_CERT_MALFORMED",
      "a certificate without sealed_at, or the reverse",
    );
  }
  // 2. Parsed exactly (sealed_at was read as a canonical decimal by the layer).
  if (!Number.isSafeInteger(sealedAtMs) || sealedAtMs < 0) {
    throw new SenderCertError("SENDER_CERT_MALFORMED", "sealed_at is not a time");
  }
  const cert = parseSenderCert(senderCert);
  // 3. A suite this build reads on a certificate. A certificate is never a
  // session's object: one naming no suite, or a session suite,
  // is a certificate no build makes, refused by name and final, so the pipeline
  // goes on past it. One naming a suite this build does not know is the reader's
  // own fact (`UnsupportedSuiteError`), which the pipeline keeps for the update.
  try {
    requireKnownSuite(cert.suite, "sender certificate");
  } catch (err) {
    const refusal = suiteRefusalVerdict(err);
    if (refusal === null) throw err;
    switch (refusal.kind) {
      case "unsupported":
        throw refusal.error;
      case "missing":
        throw new SenderCertError("SENDER_CERT_NO_SUITE", refusal.error.message);
      case "mismatch":
        throw new SenderCertError("SENDER_CERT_MALFORMED", refusal.error.message);
      case "wrong-scope":
        throw new SenderCertError("SENDER_CERT_WRONG_SCOPE", refusal.error.message);
      default:
        return unhandledSuiteRefusal(refusal);
    }
  }
  // 4. The certificate's sender is the deposit's hint.
  if (
    cert.senderUserId !== input.hint.senderUserId ||
    cert.senderDeviceId !== input.hint.senderDeviceId
  ) {
    throw new SenderCertError(
      "SENDER_HINT_MISMATCH",
      "the certificate names another sender than the deposit",
    );
  }
  // 5. And the session's peer: the envelope opened under that session.
  if (
    input.session !== null &&
    (cert.senderUserId !== input.session.peerUserId ||
      cert.senderDeviceId !== input.session.peerDeviceId)
  ) {
    throw new SenderCertError(
      "SENDER_SESSION_MISMATCH",
      "the certificate names another sender than the session",
    );
  }
  // 6. The sender's roster held here is at the certificate's version or later;
  //    behind it, refreshed once and asked again. Still behind is waiting, not
  //    a refusal of the message.
  let held = await input.senderRoster.heldVersion();
  if (held === null || held < cert.rosterVersion) {
    await input.senderRoster.refresh();
    held = await input.senderRoster.heldVersion();
    if (held === null || held < cert.rosterVersion) {
      throw new SenderCertError(
        "SENDER_CERT_ROSTER_AHEAD",
        `minted at roster v${cert.rosterVersion}, this device holds ${held === null ? "none" : `v${held}`}`,
      );
    }
  }
  // 7. The device stands, by the rule every opened message is judged by.
  const standing = await input.senderStanding();
  if (!standing.standing) {
    throw new SenderCertError(
      "SENDER_CERT_DEVICE_NOT_STANDING",
      `the sender device does not stand (${standing.reason})`,
      standing.reason,
    );
  }
  // 8. Its credential's device key signed the body.
  if (!verifyEd25519Strict(cert.signature, cert.body, standing.ed25519Pub)) {
    throw new SenderCertError("SENDER_CERT_BAD_SIGNATURE", "the signature does not verify");
  }
  // 9. Bound to THIS device in the certificate's epoch.
  const binding = recipientBinding(input.self.userId, input.self.deviceId, cert.epoch);
  if (!sameBytes(binding, cert.recipientBinding)) {
    throw new SenderCertError("SENDER_CERT_MISBOUND", "bound to another device or epoch");
  }
  // 10. The epoch lies within one of the deposit's minute.
  if (!Number.isSafeInteger(input.depositedMin) || input.depositedMin < 0) {
    throw new Error(`verifySenderCert: deposited minute ${input.depositedMin} is not a minute`);
  }
  const depositEpoch = Math.floor((input.depositedMin * 60) / CERT_EPOCH_S);
  if (Math.abs(cert.epoch - depositEpoch) > EPOCH_SKEW) {
    throw new SenderCertError(
      "SENDER_CERT_EPOCH_SKEW",
      `epoch ${cert.epoch}, deposited in ${depositEpoch}`,
    );
  }
  // 11. Sealed inside the certificate's window.
  if (sealedAtMs < cert.notBefore * 1000 || sealedAtMs > cert.notAfter * 1000) {
    throw new SenderCertError("SENDER_CERT_EXPIRED", "sealed outside the certificate's window");
  }
  // 12. Accepted by the server within the window of its sealing.
  if (Math.abs(input.depositedMin * 60_000 - sealedAtMs) > ACCEPT_WINDOW_MS) {
    throw new SenderCertError("DEPOSIT_STALE", "accepted too far from when it was sealed");
  }
  return {
    senderUserId: cert.senderUserId,
    senderDeviceId: cert.senderDeviceId,
    rosterVersion: cert.rosterVersion,
    sealedAtMs,
  };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** Extension 2's bytes: `sealed_at` as its canonical decimal. */
export function sealedAtBytes(sealedAtMs: number): Uint8Array {
  if (!Number.isSafeInteger(sealedAtMs) || sealedAtMs < 0) {
    throw new Error(`sealed_at ${sealedAtMs} is not a time`);
  }
  return utf8.encode(String(sealedAtMs));
}

/** Extension 2 read back: a canonical decimal, or `SENDER_CERT_MALFORMED`. */
export function readSealedAt(bytes: Uint8Array): number {
  return canonicalNumber(bytes, "sealed_at");
}
