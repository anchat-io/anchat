/**
 * Where the wallet SDK takes its heavy cryptography from the native core
 * (the signup that hung at `[Auth] Creating wallet...`).
 *
 * `@rootwallet-io/root-core` seals the wallet vault with scrypt at N = 2^18, r = 8, p = 1
 * (256 MiB): create and every unlock derive the key again. It uses a native scrypt
 * only if one is INJECTED (`setNativeScrypt`, async path only) or if
 * `globalThis.crypto.scryptSync` exists, which was react-native-quick-crypto's
 * and is not the core's: a synchronous scrypt on the JS thread would be a pretended
 * Node API, and it would freeze the app for the length of the derivation. Without
 * either, the SDK runs @noble's scrypt in JavaScript, which on Hermes takes minutes.
 *
 * So the core's scrypt is injected through the SDK's own seam: asynchronous, on the
 * core's worker thread, the JS thread only awaiting. `@rootwallet-io/root-core` is a direct
 * dependency at the SAME version `@rootwallet-io/root` pins, so this is the module instance
 * the wallet runs on (`tests/specs/sdk-scrypt-seam.test.ts` holds that, and that the
 * SDK's own `deriveKeyScryptAsync` and `createKeystore` call ours).
 *
 * The SDK checks a vault's parameters itself before it derives (N 2^12..2^20, r<=32,
 * p<=16, 128*N*r<=1 GiB); the core refuses past the same bound on its own account.
 */

import { setNativeScrypt } from "@rootwallet-io/root-core/crypto";

import { scrypt } from "./index";

setNativeScrypt((password, salt, opts) =>
  scrypt(password, salt, { n: opts.N, r: opts.r, p: opts.p, length: opts.dkLen }),
);
