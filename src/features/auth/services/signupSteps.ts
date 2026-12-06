/**
 * How long each step of a signup or an import takes.
 *
 * Signup is slow on a phone and nothing said where the time went. Each step is
 * timed and said as `signup.step { step, ms }`; one that throws is said as
 * `signup.step { step, ms, failed: true }` and the error goes on unchanged — a
 * step that failed after 9 s and one that finished in 9 s are two facts.
 *
 * The steps, in the order a new account meets them:
 *   - `wallet_create` / `wallet_import`: the Root Wallet SDK's `create` /
 *     `import` (its vault scrypt and its own BIP-39 seed);
 *   - `seed`: this app's BIP-39 seed of the phrase, in the native core (once per flow);
 *   - `sign_in_message`: the gateway's sign-in message;
 *   - `sign_in_signature`: the SDK's `signMessage` — it re-derives the vault key
 *     (scrypt) and the seed on every call, so the wallet's unlock is inside it;
 *   - `sign_in_verify`: the gateway's verify of the signature and the device key;
 *   - `attest`: the device attestation of the new session;
 *   - `account_lookup`: the account behind the address;
 *   - `user_create`: `user.create`;
 *   - `keys`: the signup's own transaction (the local row, the profile key, the
 *     first profile publish queued);
 *   - `words`: the recovery words confirmed (`user.finalize` and what follows).
 */

import { logger } from "@/infrastructure/logger";

export type SignupStep =
  | "wallet_create"
  | "wallet_import"
  | "seed"
  | "sign_in_message"
  | "sign_in_signature"
  | "sign_in_verify"
  | "attest"
  | "account_lookup"
  | "user_create"
  | "keys"
  | "words";

/** Run `step`, say how long it took, and hand back what it returned (or threw). */
export async function signupStep<T>(step: SignupStep, run: () => Promise<T>): Promise<T> {
  const started = Date.now();
  try {
    const result = await run();
    logger.info("signup.step", { step, ms: Date.now() - started });
    return result;
  } catch (err) {
    logger.warn("signup.step", { step, ms: Date.now() - started, failed: true });
    throw err;
  }
}

/** A step runner that only runs: for a caller outside a signup (a silent re-sign). */
export async function untimedStep<T>(_step: SignupStep, run: () => Promise<T>): Promise<T> {
  return run();
}

/**
 * What the screen says while `step` runs: the step that is
 * running now, never a line on a timer that cycles whatever is happening.
 */
export const SIGNUP_STEP_LABEL: Record<SignupStep, string> = {
  // Said for a person, not an engineer: what the step does for them,
  // with "account" where it used to say "wallet".
  wallet_create: "Preparing your account...",
  wallet_import: "Restoring your account...",
  seed: "Securing your keys...",
  sign_in_message: "Connecting securely...",
  sign_in_signature: "Proving it's you...",
  sign_in_verify: "Confirming it's you...",
  attest: "Checking this phone...",
  account_lookup: "Almost there...",
  user_create: "Creating your account...",
  keys: "Setting up encryption...",
  words: "Saving your recovery words...",
};

/** `signupStep` that first says which step starts (`onStart`), for the screen. */
export function reportingStep(onStart: (step: SignupStep) => void): typeof signupStep {
  return <T>(step: SignupStep, run: () => Promise<T>): Promise<T> => {
    onStart(step);
    return signupStep(step, run);
  };
}
