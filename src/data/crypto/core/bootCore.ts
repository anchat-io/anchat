/**
 * The first half of the boot: the core loaded, its RNG health check run,
 * and its `crypto` the global one. See `boot.ts`, which follows it with the SDK's
 * seams; split from it because the seams load `@rootwallet-io/root-core`, and a library
 * that captures `globalThis.crypto` when it loads (@noble does, at module
 * evaluation) must find the core's already there. Import order is evaluation order,
 * so this module finishes before the next one starts.
 *
 * A build without the core, or with a stale one, stops here with
 * `CryptoCoreUnavailableError` and its instructions; a source that fails the health
 * check stops here as `RngHealthCheckError`: keys from a broken source are worse than
 * no keys.
 */

import { rngHealthCheck } from "./index";
import { installCoreGlobalCrypto } from "./globalCrypto";

rngHealthCheck();
installCoreGlobalCrypto();
