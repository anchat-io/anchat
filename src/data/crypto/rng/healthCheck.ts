/**
 * Boot-time RNG health check.
 *
 * ONE SOURCE, ONE GATE. Every random byte the app draws comes from
 * the native crypto core's platform CSPRNG (`getrandom`: `SecRandomCopyBytes` on
 * Apple platforms, `getrandom(2)` on Android), including the global
 * `crypto.getRandomValues` that libraries use (`core/globalCrypto.ts`). The health check
 * runs INSIDE the core, beside that source (`native/crypto-core/src/rng.rs`), and
 * every draw in the core asks the gate first (`RngNotChecked` otherwise): a caller
 * that forgot the check cannot make a key, and no JS flag can claim it passed.
 *
 * `boot.ts` runs the check at launch, before any other module loads. A source that
 * fails it stops the app there. The functions below are the app's names for the
 * core's two questions, kept so every keygen site still reads `requireHealthyRng()`.
 *
 * It was two sources and a JS-side sample of one of them (quick-crypto's OpenSSL,
 * `react-native-get-random-values`, expo-crypto); that arrangement could not see a
 * defect in the others. The thresholds are the same ones, now in Rust.
 *
 * This is the single highest-impact failure point in the design — a defective
 * entropy source destroys forward secrecy, post-compromise security and
 * confidentiality at once, and does it SILENTLY. Keys still look like keys. The
 * tinygo wasm runtime shipped exactly this bug: `crypto/rand` returned the identical
 * byte sequence on every fresh instance, noticed only because a
 * human saw a repeated six-character string. So the protocol models entropy as a dependency
 * rather than assuming it, and the gate FAILS CLOSED.
 *
 * WHAT IT TESTS, AND WHAT IT DELIBERATELY DOES NOT: the failures that occur in the
 * wild (a constant source, a stuck buffer, an all-zero fill, a counter, a tiny
 * alphabet), not a statistical suite — a boot gate that sometimes bricks a healthy
 * phone teaches people to bypass it.
 */

import { RngHealthCheckError } from "../core/errors";
import { rngHealthCheck, rngRequireHealthy } from "../core";

export { RngHealthCheckError };

/** Run the check (in the core). Throws `RngHealthCheckError`; idempotent once passed. */
export function runRngHealthCheck(): void {
  rngHealthCheck();
}

/**
 * Gate for every keygen path. Call this immediately before generating key
 * material. Throws unless the core's check has passed. It does NOT run the check
 * implicitly: a gate that quietly does the work it is guarding lets a caller that
 * forgot to boot the check pass anyway.
 */
export function requireHealthyRng(): void {
  rngRequireHealthy();
}
