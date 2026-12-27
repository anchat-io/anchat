/**
 * What a tap on a listed account does when the phone store holds no wallet data for it, decided
 * by its seed and nothing else. No answer erases anything: an account leaves this phone only by
 * its Forget, which the person confirms (`forgetUnsignedAccount`).
 *
 * The accounts are listed beside their keys (`deviceRoots.ts`), so a phone store made again (its
 * reset, a store lost) leaves them listed with their seeds. The tapped account's seed is read:
 *   - `words`: a fact that trying again will not change. Its 12 words open it over what the phone
 *     still holds, and the reason says which fact:
 *       - `seed_kept`: the seed is here, opens, and is this account's (the key is kept; the
 *         wallet its words make is what is gone);
 *       - `seed_gone`: no seed item is here;
 *       - `seed_unopenable`: the item is here and will never open (its history key is gone, the
 *         blob does not authenticate, it is not 64 bytes, a layout this build refuses);
 *       - `seed_not_root`: it opens to the seed of another account.
 *     Whatever the reason, the prompt also offers to forget the account: a person without its
 *     words must be able to remove it from this phone. For every reason but `seed_kept` the
 *     prompt also says the phone no longer holds its key (`keyGone`).
 *   - `unknown`: the seed could not be read (a locked phone, a refused read): "could not tell",
 *     never "gone"; nothing is offered and the tap can be tried again.
 */
import { KeychainLockedError } from "@/shared/keychain/keychainLock";
import { SeedLayoutUnsupportedError } from "@/data/crypto/mnemonic/SeedStorage";
import { SealedSecretError } from "@/data/crypto/v2/secretStore";
import { MissingSuiteError, SuiteMismatchError } from "@/data/crypto/v2/cipherSuite";

export type StaleTapWordsReason = "seed_kept" | "seed_gone" | "seed_unopenable" | "seed_not_root";

export type StaleTapDecision = { kind: "words"; reason: StaleTapWordsReason } | { kind: "unknown" };

export interface StaleTapReads {
  /** Whether the seed item is here; THROWS when it cannot be read (`seedPresentStrict`). */
  seedPresent: (rootId: string) => Promise<boolean>;
  /** The seed, opened (`loadSeed`): null when it could not be read, throws when it does not open. */
  openSeed: (rootId: string) => Promise<Uint8Array | null>;
  /** The root id a seed belongs to (the derivation sign-up and import use). */
  rootIdOf: (seed: Uint8Array) => string;
}

/** Whether the account's key is gone from this phone: the prompt says so only then. */
export function keyGone(reason: StaleTapWordsReason): boolean {
  // MUTATION: said for a seed that is here and this account's — the prompt says what is false.
  return reason !== "seed_kept";
}

/** A seed that opening will never open, whatever the phone's lock state. */
function unopenableForGood(err: unknown): boolean {
  if (
    err instanceof SeedLayoutUnsupportedError ||
    err instanceof SealedSecretError ||
    err instanceof MissingSuiteError ||
    err instanceof SuiteMismatchError
  ) {
    return true;
  }
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "atrest.history_key_lost") return true;
  const message = err instanceof Error ? err.message : "";
  // SeedStorage's own words for a history key that is gone and a seed of the wrong length.
  return (
    message.startsWith("atrest.history_key_lost") ||
    /the sealed seed opened to \d+ bytes, expected 64/.test(message)
  );
}

export async function decideStaleTap(
  rootId: string,
  reads: StaleTapReads,
): Promise<StaleTapDecision> {
  let present: boolean;
  try {
    present = await reads.seedPresent(rootId);
  } catch {
    // MUTATION: a failed read taken as "no seed" — Forget offered for an account a locked phone
    //   could not read.
    return { kind: "unknown" };
  }
  if (!present) return { kind: "words", reason: "seed_gone" };
  let seed: Uint8Array | null;
  try {
    seed = await reads.openSeed(rootId);
  } catch (err) {
    if (err instanceof KeychainLockedError) return { kind: "unknown" };
    // MUTATION: every failure taken as for good — a read that may pass offers the Forget.
    return unopenableForGood(err)
      ? { kind: "words", reason: "seed_unopenable" }
      : { kind: "unknown" };
  }
  // The item was here a moment ago: a null now is a read that failed, not a seed that is gone.
  if (!seed) return { kind: "unknown" };
  try {
    // MUTATION: the identity not checked — the seed of another account taken as this one's.
    return reads.rootIdOf(seed) === rootId
      ? { kind: "words", reason: "seed_kept" }
      : { kind: "words", reason: "seed_not_root" };
  } finally {
    seed.fill(0);
  }
}
