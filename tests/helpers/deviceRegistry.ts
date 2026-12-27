/**
 * The device's account registry as a spec starts it: no roots listed, no profile items.
 *
 * The registry's membership lives in the secure store beside the keys (`deviceRoots.ts`), so a
 * spec that clears the phone store between its cases no longer clears the accounts: it calls this
 * too. The list's copy this process holds goes with it.
 */
import * as SecureStore from "expo-secure-store";

import { DEVICE_ROOTS_ITEM, forgetDeviceRootsCopy } from "@/data/crypto/mnemonic/deviceRoots";

const PROFILE_PREFIX = "anchat-device-account-profile-";

export function forgetDeviceRegistry(): void {
  const store = (SecureStore as unknown as { __store?: Map<string, string> }).__store;
  if (store) {
    for (const key of [...store.keys()]) {
      if (key === DEVICE_ROOTS_ITEM || key.startsWith(PROFILE_PREFIX)) store.delete(key);
    }
  }
  forgetDeviceRootsCopy();
}

/** The roots the secure-store item lists, as stored (null when never written). */
export function storedDeviceRoots(): string[] | null {
  const store = (SecureStore as unknown as { __store: Map<string, string> }).__store;
  const raw = store.get(DEVICE_ROOTS_ITEM);
  return raw === undefined ? null : (JSON.parse(raw) as string[]);
}
