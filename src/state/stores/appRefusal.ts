/**
 * The namespace refused THIS BUILD or THIS DEVICE: said
 * by the router on a call (DeviceRevocationWatch), or by the gateway refusing
 * the socket (WsRpcClient) or a call over HTTP (authRpc), and shown by
 * AppRefusalBanner. DEVICE_CANNOT_ATTEST is this phone's own fact, not a code
 * of the gateway: the namespace requires an attestation and this Android
 * phone's Keystore failed to make one too many times in a row.
 *
 * Held until the namespace takes this build and device again: a call that
 * succeeds clears it (a minimum lowered, an attestation made). In memory, so a
 * restart asks again — the next refusal says it again if it is still so.
 */

export type AppRefusal = "APP_UPDATE_REQUIRED" | "ATTESTATION_INVALID" | "DEVICE_CANNOT_ATTEST";

let refusal: AppRefusal | null = null;
const listeners = new Set<() => void>();

export const appRefusalStore = {
  get: (): AppRefusal | null => refusal,
  /** Record a refusal; an update required outranks a device not verified. */
  set: (next: AppRefusal): void => {
    if (refusal === next || refusal === "APP_UPDATE_REQUIRED") return;
    refusal = next;
    for (const listener of listeners) listener();
  },
  /** The namespace took a call from this build and device: nothing is refused. */
  clear: (): void => {
    if (refusal === null) return;
    refusal = null;
    for (const listener of listeners) listener();
  },
  subscribe: (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

/**
 * Where the banner sends the user for this refusal: the build's
 * store page (`ENV.STORE_PAGE`, decided by app.config.js from the build's own
 * variant and channel, never by the server) while an update is required, and
 * nothing for any other refusal — an update does not answer a device the
 * namespace cannot verify. `storePage` null (the APK, which Obtainium updates;
 * the development app, which has no store page) gives nothing. Pure.
 */
export function updatePageOf(refusal: AppRefusal | null, storePage: string | null): string | null {
  return refusal === "APP_UPDATE_REQUIRED" ? storePage : null;
}
