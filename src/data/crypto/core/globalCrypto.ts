/**
 * The app's one global `crypto`.
 *
 * Every random byte the app draws, its own and a library's (`@solana/web3.js`,
 * `ethers`, the Orama SDK), comes from the native core's CSPRNG behind its health
 * gate. There used to be three sources (OpenSSL through react-native-quick-crypto,
 * `react-native-get-random-values`, expo-crypto) and a JS-side check that sampled
 * only one of them. Now there is one, and the check runs inside it.
 *
 * WHAT IT HOLDS, AND NOTHING ELSE:
 *
 *  - `getRandomValues` and `randomUUID`: the core's;
 *  - `subtle.digest`, SHA-256 and SHA-512 only: the Orama SDK hashes a device's key
 *    and a binding through `crypto.subtle.digest` (`device id`, `attestation`), and
 *    the platform has no `subtle`. The core's SHA-2 answers it. Nothing else of
 *    `subtle` exists: a library asking for `importKey` finds it absent and says so,
 *    where the app brings its own verifier (`revocationSignature.ts`).
 *
 * Installed by `boot.ts` before anything else loads, and again by `polyfills.ts`
 * (idempotent). No JS crypto library is left to replace it.
 */

import { randomBytes, sha256, sha512 } from "./index";

/** The Web Crypto limit of one call. */
const MAX_BYTES = 65536;

function getRandomValues<T extends ArrayBufferView | null>(array: T): T {
  if (
    array === null ||
    !ArrayBuffer.isView(array) ||
    array instanceof Float32Array ||
    array instanceof Float64Array ||
    array instanceof DataView
  ) {
    throw new TypeError("crypto.getRandomValues: expected an integer typed array");
  }
  if (array.byteLength > MAX_BYTES) {
    const e = new Error(
      `crypto.getRandomValues: ${array.byteLength} bytes asked for, at most ${MAX_BYTES}`,
    );
    e.name = "QuotaExceededError";
    throw e;
  }
  if (array.byteLength === 0) return array;
  new Uint8Array(array.buffer, array.byteOffset, array.byteLength).set(
    randomBytes(array.byteLength),
  );
  return array;
}

function randomUUID(): `${string}-${string}-${string}-${string}-${string}` {
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}` as const;
}

async function digest(
  algorithm: string | { name: string },
  data: ArrayBuffer | ArrayBufferView,
): Promise<ArrayBuffer> {
  const name = (typeof algorithm === "string" ? algorithm : algorithm.name).toUpperCase();
  const bytes = ArrayBuffer.isView(data)
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : new Uint8Array(data);
  const out = name === "SHA-256" ? sha256(bytes) : name === "SHA-512" ? sha512(bytes) : null;
  if (!out) {
    const e = new Error(
      `crypto.subtle.digest: ${name} is not supported here (SHA-256 and SHA-512 are)`,
    );
    e.name = "NotSupportedError";
    throw e;
  }
  return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer;
}

/**
 * ONE object, however often it is installed: libraries capture `globalThis.crypto`
 * when THEY load (@noble/hashes does, at module evaluation), and a second object
 * would leave them holding the first.
 */
const CORE_CRYPTO = { getRandomValues, randomUUID, subtle: { digest } };

/** Make `globalThis.crypto` the core's. Idempotent. */
export function installCoreGlobalCrypto(): void {
  Object.defineProperty(globalThis, "crypto", {
    value: CORE_CRYPTO,
    configurable: true,
    writable: true,
    enumerable: false,
  });
}
