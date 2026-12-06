/**
 * Loads the native crypto core at bundle start and makes it the app's only source
 * of randomness.
 *
 * Imported FIRST by the app's entry file, so a build without the core, or with a
 * stale one, stops at launch with `CryptoCoreUnavailableError` and its
 * instructions: not on the first signup, minutes into a session, as an
 * unrelated-looking "undefined is not a function". There is nothing to fall back
 * to; a phone without the core cannot make a key.
 *
 * Then, in this order (`bootCore.ts`, before any other module can draw a byte):
 *
 *  1. the boot-time RNG health check, run by the core on its own
 *     source. A source that fails it stops the app here, loudly, as
 *     `RngHealthCheckError` — keys from a broken source are worse than no keys;
 *  2. `crypto.getRandomValues`, `crypto.randomUUID` and `crypto.subtle.digest` are
 *     installed on the global, backed by that source, so `@solana/web3.js`, `ethers`
 *     and the SDK draw from it too;
 *
 * and only then (`sdkSeams.ts`) the wallet SDK is loaded and handed the core's scrypt,
 * which it would otherwise run in JavaScript for minutes.
 */

// Buffer first: the libraries below find Node's global at evaluation,
// in the app and in every headless task alike.
import "@/shared/installBuffer";
import "./bootCore";
import "./sdkSeams";
