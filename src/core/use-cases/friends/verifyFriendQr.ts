/**
 * A friend made in person is a VERIFIED contact. The
 * friend QR carries `f`, the fingerprint of the showing account's
 * identity (`accountFingerprint`: its account key and the root of its
 * roster chain, bound to its id) — read off the other phone's screen,
 * never from the server. The scanner reads the code's door (`door.keys`
 * through the QR door, judged and pinned by the one roster judge) and
 * compares the identity it pinned with `f`:
 *
 *   equal        → the request goes, and the contact is verified (`verifyPeer`,
 *                  exactly as a matched safety-number scan);
 *   different    → REFUSED by name, nothing sent: the door answered another
 *                  identity than the phone in front of the person shows — the
 *                  attack signal;
 *   closed       → the door answered that it is closed (the code was used,
 *                  withdrawn or ran out), or it could not be read and the code's
 *                  own end (`x`) is past on the server's clock: nothing is sent
 *                  through it, said at once;
 *   not compared → the door could not be read now (offline, refused): the request
 *                  goes, unverified, and that is said. Never read as a match.
 *
 * This restores what the in-person flow verified before DMs left the server.
 */

import { logger } from "@/infrastructure/logger";
import {
  constantTimeEqual,
  fromBase64,
  fromBase64UrlExact,
  toBase64Url,
} from "@/data/crypto/utils/encoding";
import {
  ACCOUNT_FINGERPRINT_BYTES,
  accountFingerprint,
  type AccountIdentityRef,
} from "@/data/crypto/v2/safetyNumber";
import type { Tx } from "@/infrastructure/db";
import { RpcError } from "@/infrastructure/sync/types";
import type { PeerTrustRepository } from "@/data/repositories/PeerTrustRepository";
import { ServedRosterRefusedError } from "@/infrastructure/delivery/servedRosterVerifier";
import type { FriendQr } from "./friendQr";

/** What the showing phone puts in its code: its own fingerprint, base64url. */
export function friendQrFingerprint(self: AccountIdentityRef): string {
  return toBase64Url(accountFingerprint(self.accountPublicKey, self.rootHash, self.userId));
}

/** A code's `f`, decoded, or null when it is not one fingerprint. */
export function readFriendQrFingerprint(f: string): Uint8Array | null {
  return fromBase64UrlExact(f, ACCOUNT_FINGERPRINT_BYTES);
}

export type FriendQrCheck =
  | { kind: "matched" }
  /** The identity the door proved is not the one the code shows: refused. */
  | { kind: "fingerprint-mismatch" }
  /** The code's door is closed: a request through it could only be refused. */
  | { kind: "closed" }
  /** Nothing to compare now: the request may go, and it is not verified. */
  | { kind: "unavailable"; reason: "door-read-failed" | "no-identity" | "roster-not-current" };

export interface FriendQrCheckDeps {
  /** `door.keys` through the code's door by its token: judged, pinned, and whose it is. */
  readQrDoor(token: string): Promise<{ userId: string; rosterCurrent: boolean }>;
  peerTrust: Pick<PeerTrustRepository, "findAccountIdentity">;
  /** The server's clock as this phone reads it: a code's end is judged by it, never the phone's. */
  serverNowMs(): number;
  /** Whether that clock was measured this launch: unmeasured, a code's end is not judged here. */
  serverTimeMeasured(): boolean;
}

/** Compare the identity the code's door proves with the fingerprint the code shows. */
export async function checkFriendQr(qr: FriendQr, deps: FriendQrCheckDeps): Promise<FriendQrCheck> {
  const expected = readFriendQrFingerprint(qr.fingerprint);
  // Parsed before it reached here: a fingerprint that does not decode now is a
  // fault of the caller, never the contact's.
  if (!expected) throw new Error("checkFriendQr: the code's fingerprint does not decode");
  let read: { userId: string; rosterCurrent: boolean };
  try {
    read = await deps.readQrDoor(qr.door.token);
  } catch (err) {
    // A chain the judge refused (a key other than the one pinned for the
    // account) is the same signal as a different fingerprint.
    if (err instanceof ServedRosterRefusedError) return mismatch("roster-refused");
    // MUTATION: folded into "could not compare" — a request is queued through a closed door and
    //   fails minutes later.
    if (err instanceof RpcError && err.code === "DOOR_CLOSED") return { kind: "closed" };
    // The door could not be asked: the code's own end decides whether a request could still go.
    // MUTATION: the end not read — a request is queued through a code already dead.
    // MUTATION: judged on the phone's clock — a phone ahead refuses every live code.
    // MUTATION: judged unmeasured — a phone clock ahead refuses a live code it could not read.
    if (
      deps.serverTimeMeasured() &&
      qr.door.expires_min <= Math.floor(deps.serverNowMs() / 60_000)
    ) {
      return { kind: "closed" };
    }
    logger.warn("friend_qr.verify_unavailable", {
      reason: "door-read-failed",
      error: err instanceof Error ? err.message : String(err),
    });
    return { kind: "unavailable", reason: "door-read-failed" };
  }
  // MUTATION: the door's account not held to the code's — a code naming one
  // account with a door of another verifies the other.
  if (read.userId !== qr.userId) return mismatch("other-account");
  // The door's chain was not judged current (refused, rolled back, a second history): nothing
  // vouched for, the request goes unverified, as when the door cannot be read.
  // MUTATION: compared anyway — a stale or refused chain is recorded verified.
  if (!read.rosterCurrent) {
    logger.warn("friend_qr.verify_unavailable", { reason: "roster-not-current" });
    return { kind: "unavailable", reason: "roster-not-current" };
  }
  const anchor = await deps.peerTrust.findAccountIdentity(qr.userId, "fresh");
  if (!anchor?.root_hash) {
    logger.warn("friend_qr.verify_unavailable", { reason: "no-identity" });
    return { kind: "unavailable", reason: "no-identity" };
  }
  // MUTATION: the comparison skipped — any identity the door answers is verified.
  if (!pinnedIdentityHas(anchor, qr.userId, expected)) return mismatch("fingerprint");
  return { kind: "matched" };
}

/** Whether the identity pinned for `userId` has the fingerprint `expected`. */
function pinnedIdentityHas(
  anchor: { account_public_key: string; root_hash: string | null },
  userId: string,
  expected: Uint8Array,
): boolean {
  if (!anchor.root_hash) return false;
  const held = accountFingerprint(
    fromBase64(anchor.account_public_key),
    fromBase64(anchor.root_hash),
    userId,
  );
  return constantTimeEqual(held, expected);
}

/**
 * The scanner's own fingerprint, put in its sealed request: the other half of
 * the verification (the showing side compares it with the identity it pinned for
 * the sender, `checkScannerFingerprint`). The request is sealed to the code's
 * door and carries the code's secret, so only a phone that read the code can
 * make it — the same proof the main branch's relayed fingerprint had.
 */
export type ScannerFingerprintCheck =
  | { kind: "matched" }
  /** The identity pinned for the sender is not the one its request vouches for. */
  | { kind: "fingerprint-mismatch" }
  /** No identity is pinned for the sender yet: nothing to compare. */
  | { kind: "no-identity" };

export async function checkScannerFingerprint(
  input: { peerUserId: string; friendFp: string },
  deps: Pick<FriendQrCheckDeps, "peerTrust">,
  via: Tx,
): Promise<ScannerFingerprintCheck> {
  const expected = readFriendQrFingerprint(input.friendFp);
  // Parsed before it reached here (`parseRequest`): a fingerprint that does not
  // decode now is a fault of the caller, never the contact's.
  if (!expected) throw new Error("checkScannerFingerprint: the fingerprint does not decode");
  const anchor = await deps.peerTrust.findAccountIdentity(input.peerUserId, via);
  if (!anchor?.root_hash) {
    logger.warn("friend_qr.verify_unavailable", { side: "shown", reason: "no-identity" });
    return { kind: "no-identity" };
  }
  // MUTATION: the comparison skipped — any scanner that sends a fingerprint is verified.
  if (!pinnedIdentityHas(anchor, input.peerUserId, expected)) {
    logger.error(
      "friend_qr.fingerprint_mismatch",
      new Error("friend QR scanner fingerprint mismatch"),
      { side: "shown", why: "fingerprint" },
    );
    return { kind: "fingerprint-mismatch" };
  }
  return { kind: "matched" };
}

function mismatch(why: "fingerprint" | "other-account" | "roster-refused"): FriendQrCheck {
  logger.error("friend_qr.fingerprint_mismatch", new Error("friend QR fingerprint mismatch"), {
    why,
  });
  return { kind: "fingerprint-mismatch" };
}
