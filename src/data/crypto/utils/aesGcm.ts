/**
 * Random bytes for callers that await them.
 *
 * From the native crypto core's CSPRNG, as every other random byte of
 * the app. It used to be expo-crypto's, a second source the RNG health check did not
 * see. The name stays: the file once held an AES-GCM wrapper too, long gone.
 */

import { randomBytes as coreRandomBytes } from "../core";

/**
 * Generate random bytes
 */
export async function randomBytes(length: number): Promise<Uint8Array> {
  return coreRandomBytes(length);
}
