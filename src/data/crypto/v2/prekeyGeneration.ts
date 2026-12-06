/**
 * Drawing prekeys. No storage, no network.
 *
 * Split out from the use case so the crypto can be tested on its own, and so
 * there is one place that decides what a prekey IS. The use case decides when
 * to draw them and where they go.
 *
 * THE DRAW IS IN THE NATIVE CORE. A prekey is X25519 plus ML-KEM-768
 * keygen plus a seal; ninety of them in a synchronous JS loop held the Hermes
 * thread for ~5 s (Hermes has no JIT) and with it every RPC reply and the screen
 * that waits for an approval. The core draws the whole batch on a worker thread,
 * seals each one's private halves under the wrap key where they were made, and
 * returns only the public halves and the sealed blobs: no private X25519 key and
 * no ML-KEM seed ever exists in JS. What is awaited here is a promise.
 *
 * WHAT THE CORE SEALS IS secretStore's FORMAT, byte for byte: the
 * suite twice, outside and inside the box. The suite is named HERE, from the
 * registry (`suiteByte`), and handed to the core, which knows the layout and that
 * zero is no suite but not which suites exist. `tests/specs/prekey-generation.test.ts`
 * opens every blob with `openPrekeySecret`.
 */

import { canonicalSignedPrekey } from "./canonical";
import { ACCEPTED_SESSION_SUITE_BITS, CURRENT_SUITE, suiteByte } from "./cipherSuite";
import { ed25519Sign, generateSealedPrekeys } from "../core";
import { toBase64 } from "../utils/encoding";
import pools from "./prekeyPools.json";

/**
 * Pool depths.
 *
 * Asymmetric because an ML-KEM-768 public key is 1184 bytes — roughly 40x a
 * classical prekey — so a symmetric split costs ~240 KB per device before
 * multi-device multiplies it, while call setup happens far less often than
 * first contact. The depth is sized against DRAINAGE, not traffic: anyone
 * who can call `prekeys.fetch` consumes one, so the
 * pool is a time buffer before the alarmed low-water mark is crossed.
 *
 * The numbers live in `prekeyPools.json`, once: the server wakes a device when a
 * fetch leaves a pool below the SAME low-water mark, and
 * `scripts/prekey-pools-codegen.mjs` writes it into the Go side from that file.
 */
export const POOL_TARGETS = { msg: pools.msg.target, call: pools.call.target } as const;
export const POOL_LOW_WATER = { msg: pools.msg.lowWater, call: pools.call.lowWater } as const;

/**
 * Most one-time prekeys the server accepts in a single publish.
 *
 * The host caps a batch at 100 statements and going over is DETERMINISTIC
 * (TOO_MANY_STATEMENTS) — a retry burns attempts and never succeeds. 90 leaves
 * room for the signed-prekey statements in the same request. Filling the msg
 * pool from empty therefore takes two publishes — the caller loops until the
 * target is reached — which is cheaper than a batch that fails at the
 * boundary.
 */
const MAX_OPKS_PER_PUBLISH = 90;

export type PrekeyPool = keyof typeof POOL_TARGETS;

/**
 * A drawn prekey, ready to publish and to store. `sealedSecret` is the base64 of
 * `suite ‖ nonce ‖ secretbox(suite ‖ x25519_priv(32) ‖ mlkem_seed(64))` under the
 * wrap key — the exact string `sealPrekeySecret` makes, so `openPrekeySecret`
 * opens it (the ML-KEM half is the 64-byte seed, not the expanded key).
 */
export interface DrawnPrekey {
  keyId: string;
  x25519Pub: Uint8Array;
  mlkemPub: Uint8Array;
  sealedSecret: string;
}

export interface DrawnSignedPrekey extends DrawnPrekey {
  /** The suite the device signed it under: published beside it, and signed with it. */
  suite: number;
  /**
   * The session suites this build accepts (`ACCEPTED_SESSION_SUITES`): the
   * advertisement, published beside the pair and signed with it (`anchat-prekey-v5`).
   */
  sessionSuites: number;
  /** `I_dev` over the canonical tuple. */
  deviceSig: Uint8Array;
}

/**
 * RANDOM, never derived from the account seed. The reasoning: with
 * a stolen seed, three of PQXDH's four DH legs are already recoverable, and
 * `DH(EK_a, OPK_b)` resists ONLY because the private half was random and then
 * destroyed. A derivable prekey would make every recorded handshake readable
 * from the backup phrase.
 */
async function draw(wrapKey: Uint8Array, keyIds: string[]): Promise<DrawnPrekey[]> {
  const drawn = await generateSealedPrekeys(wrapKey, keyIds, suiteByte(CURRENT_SUITE.id));
  return drawn.map(p => ({
    keyId: p.keyId,
    x25519Pub: p.x25519Public,
    mlkemPub: p.mlkemPublic,
    sealedSecret: toBase64(p.sealedSecret),
  }));
}

/**
 * Draw and sign a signed prekey.
 *
 * `ed25519Seed` is the device's own signing seed, read back from the sealed
 * identity row. It is passed in rather than fetched here so this module stays
 * free of storage — and so the caller has to be explicit about holding
 * signing material. The bytes signed are `canonicalSignedPrekey`'s, built here
 * (one definition of "what did we sign") and signed by the core.
 */
export async function generateSignedPrekey(
  deviceId: string,
  spkId: string,
  spkSeq: number,
  createdAt: string,
  ed25519Seed: Uint8Array,
  wrapKey: Uint8Array,
): Promise<DrawnSignedPrekey> {
  const [pk] = await draw(wrapKey, [spkId]);
  const message = canonicalSignedPrekey({
    suite: CURRENT_SUITE.id,
    sessionSuites: ACCEPTED_SESSION_SUITE_BITS,
    deviceId,
    spkId,
    spkSeq,
    x25519SpkPub: pk.x25519Pub,
    mlkemSpkPub: pk.mlkemPub,
    createdAt,
  });
  return {
    ...pk,
    suite: CURRENT_SUITE.id,
    sessionSuites: ACCEPTED_SESSION_SUITE_BITS,
    deviceSig: ed25519Sign(ed25519Seed, message),
  };
}

/**
 * Draw one-time prekeys, one per id in `keyIds`.
 *
 * The ids must come from a MONOTONIC source, never a random one: a repeated id
 * would collide with an existing row, the server's `INSERT OR IGNORE` would drop
 * the new key silently, and the device would hold a private half whose public
 * half was never published — a prekey that exists on one side only. The core
 * refuses a batch that names the same id twice.
 */
export async function generateOneTimePrekeys(
  wrapKey: Uint8Array,
  keyIds: string[],
): Promise<DrawnPrekey[]> {
  return draw(wrapKey, keyIds);
}

/**
 * Is this pool low enough to start topping up?
 *
 * The TRIGGER, kept separate from the batch size below, because the two answer
 * different questions and folding them together loses the target. A single
 * function that returned 0 above the low-water mark stops the moment the pool
 * is merely no longer low: filling from empty drew one 90-key batch and then
 * refused to continue, because 90 is above 20. The pool settled at 90 and
 * never reached the 100 it is meant to hold.
 *
 * Depth is a time buffer against adversary-induced drainage, so the
 * transport ceiling that caps ONE request must not decide it.
 */
export function needsReplenish(pool: PrekeyPool, remaining: number): boolean {
  return remaining < POOL_LOW_WATER[pool];
}

/**
 * How many keys ONE publish should draw to move a pool toward its target.
 *
 * Unconditional: the caller decides whether to top up at all (`needsReplenish`)
 * and keeps calling until the target is reached. This only answers "how many
 * fit in the next request".
 */
export function replenishCount(pool: PrekeyPool, remaining: number): number {
  if (remaining >= POOL_TARGETS[pool]) return 0;
  return Math.min(POOL_TARGETS[pool] - remaining, MAX_OPKS_PER_PUBLISH);
}
