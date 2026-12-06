/**
 * The bound on tier 2's wallet signature.
 */

/**
 * How long tier 2 waits for the wallet to sign. Every other leg of a
 * refresh is a request the SDK bounds at its own 15 s timeout; the sign is the
 * one leg that is not a request, so a sign that never returns would hold a
 * logout, a Forget or a duress wipe waiting on the refresh for ever.
 */
const TIER2_SIGN_BUDGET_MS = 15_000;

/**
 * Wait for the wallet's signature for at most TIER2_SIGN_BUDGET_MS, then fail
 * the refresh with an error of its own — not a missing signature. The sign is
 * not cancelled and its late answer is dropped, so a refresh abandoned by a
 * teardown can never write a session back after the logout cleared it.
 */
export function signWithinBudget<T>(signing: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(new Error(`JWT refresh: the wallet did not sign within ${TIER2_SIGN_BUDGET_MS}ms`)),
      TIER2_SIGN_BUDGET_MS,
    );
  });
  return Promise.race([signing, deadline]).finally(() => clearTimeout(timer));
}
