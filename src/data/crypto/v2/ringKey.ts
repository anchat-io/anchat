/**
 * The ring key `K_ring`.
 *
 * An incoming call's push carries a small seal `r` (`ringSeal.ts`) that the callee's phone opens in
 * its PushKit / Android handler, before any JS runs, to show the caller's name at once. The key it is
 * sealed under is the CALLEE's, made for one caller and handed to that caller with the doors
 * (`door.handover`, `ring_key`):
 *
 *   R_ring          = HKDF-SHA-256(ikm = R_rec, salt = "", info = "anchat-ring-root-v1", 32)
 *   K_ring(B→peer)  = HKDF-SHA-256(ikm = R_ring, salt = "",
 *                                  info = canonicalBytes(["anchat-ring-key-v1", peer_user_id, generation]), 32)
 *
 * `R_rec` is the account-records root (`accountRecord.ts`, derived from the seed), so every device of
 * B derives every key B handed, and a full recovery restores them. `generation` is B's contact record's
 * for the peer: a new relation is a new key, and the old one stops opening rings once it leaves the
 * directory (`RING_KEY_PREVIOUS_KEEP_MS` after the relation moved on). `peer_user_id = B's own id,
 * generation = 0` is the OWN ring key: the end of a ring sent between B's own devices.
 *
 * WHO MAY RING. A key is handed only to a contact in state `active` (never a co-member, never a
 * request): a co-member cannot ring, as the friend rule always said. The phone's directory holds the
 * keys of the `active` contacts and the own key (`ringKeyDirectoryEntries`), and an opened ring must
 * name as its caller the peer the key was made for (`ringSeal.ts`), so one contact's key never rings
 * as another person.
 */
import { hkdfSha256 } from "@/data/crypto/core";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { canonicalBytes } from "./canonical";

/** The info of the ring root's derivation from the records root. Protocol, not configuration. */
export const LABEL_RING_ROOT = "anchat-ring-root-v1";
/** The first frame of a ring key's info. */
export const LABEL_RING_KEY = "anchat-ring-key-v1";
export const RING_KEY_BYTES = 32;
/** The generation of the own ring key (the account's own devices end each other's rings). */
export const OWN_RING_KEY_GENERATION = 0;
/** How long the previous generation's key still opens a ring after the relation moved on: 7 days. */
export const RING_KEY_PREVIOUS_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

export class RingKeyError extends Error {
  constructor(message: string) {
    super(`ring key: ${message}`);
    this.name = "RingKeyError";
  }
}

function requireGeneration(generation: number): void {
  if (!Number.isInteger(generation) || generation < 0) {
    throw new RingKeyError("the generation must be a non-negative integer");
  }
}

/** `R_ring` from the records root. The caller wipes it after use. */
export function deriveRingRoot(recordsRoot: Uint8Array): Uint8Array {
  if (!(recordsRoot instanceof Uint8Array) || recordsRoot.length !== 32) {
    throw new RingKeyError("the records root must be 32 bytes");
  }
  return hkdfSha256(recordsRoot, "", LABEL_RING_ROOT, RING_KEY_BYTES);
}

/** `K_ring(self→peer)` for `generation`, from `R_ring`. */
export function deriveRingKey(
  ringRoot: Uint8Array,
  peerUserId: string,
  generation: number,
): Uint8Array {
  if (!(ringRoot instanceof Uint8Array) || ringRoot.length !== RING_KEY_BYTES) {
    throw new RingKeyError("the ring root must be 32 bytes");
  }
  if (typeof peerUserId !== "string" || peerUserId === "") {
    throw new RingKeyError("a peer user id is required");
  }
  requireGeneration(generation);
  return hkdfSha256(
    ringRoot,
    new Uint8Array(0),
    canonicalBytes([LABEL_RING_KEY, peerUserId, generation]),
    RING_KEY_BYTES,
  );
}

/** The `ring_key` a `door.handover` carries to `peerUserId` (standard base64 of 32 bytes). */
export function handedRingKey(
  recordsRoot: Uint8Array,
  peerUserId: string,
  generation: number,
): { key: string; generation: number } {
  const root = deriveRingRoot(recordsRoot);
  try {
    const key = deriveRingKey(root, peerUserId, generation);
    const out = { key: toBase64(key), generation };
    key.fill(0);
    return out;
  } finally {
    root.fill(0);
  }
}

/** One key the phone opens rings with: the peer it was made for, the key, its generation. */
export interface RingKeyEntry {
  peer_user_id: string;
  /** Standard base64 of 32 bytes. */
  key: string;
  generation: number;
}

/** A relation as the directory needs it: the peer, the record's generation and state, and when. */
export interface RingKeyContact {
  peerUserId: string;
  generation: number;
  state: string;
  /** ms: when the record took its state (`ContactBody.state_at`). */
  stateAt: number;
}

/**
 * Every key this account's phone opens rings with: the current key of every `active`
 * contact, the previous generation's while the relation's state is younger than 7 days (a caller
 * that has not read the new hand-over yet still seals to it), and the own key. Sorted by peer, then
 * generation, so the same keys are the same directory bytes. A contact in any other state is never
 * listed: only a contact may ring.
 */
export function ringKeyDirectoryEntries(input: {
  recordsRoot: Uint8Array;
  selfUserId: string;
  contacts: readonly RingKeyContact[];
  nowMs: number;
}): RingKeyEntry[] {
  if (typeof input.selfUserId !== "string" || input.selfUserId === "") {
    throw new RingKeyError("the account's own user id is required");
  }
  const root = deriveRingRoot(input.recordsRoot);
  try {
    const wanted = new Map<string, { peer: string; generation: number }>();
    const want = (peer: string, generation: number) =>
      wanted.set(`${peer}\u0000${generation}`, { peer, generation });
    want(input.selfUserId, OWN_RING_KEY_GENERATION);
    for (const c of input.contacts) {
      if (c.state !== "active" || c.peerUserId === input.selfUserId) continue;
      requireGeneration(c.generation);
      want(c.peerUserId, c.generation);
      if (c.generation > 0 && input.nowMs - c.stateAt < RING_KEY_PREVIOUS_KEEP_MS) {
        want(c.peerUserId, c.generation - 1);
      }
    }
    return [...wanted.values()]
      .sort((a, b) => (a.peer === b.peer ? a.generation - b.generation : a.peer < b.peer ? -1 : 1))
      .map(({ peer, generation }) => {
        const key = deriveRingKey(root, peer, generation);
        const entry = { peer_user_id: peer, key: toBase64(key), generation };
        key.fill(0);
        return entry;
      });
  } finally {
    root.fill(0);
  }
}
