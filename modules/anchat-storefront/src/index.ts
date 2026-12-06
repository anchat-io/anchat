import { Platform } from "react-native";

interface NativeAnchatStorefront {
  getStorefrontCountry(): Promise<string | null>;
}

let nativeModule: NativeAnchatStorefront | null = null;

if (Platform.OS === "ios") {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { requireNativeModule } = require("expo");
    nativeModule = requireNativeModule("AnchatStorefront") as NativeAnchatStorefront;
  } catch {
    // Native module not present yet (pre-rebuild) — callers fail closed.
    nativeModule = null;
  }
}

/**
 * The App Store storefront country (ISO-3, e.g. "USA") of the signed-in Apple
 * Account, or `null` on non-iOS, when the native module isn't built in yet, or
 * when the storefront can't be read. This is the StoreKit storefront — NOT device
 * locale / region / IP. Callers MUST treat null as "not the US storefront" (fail
 * closed) per App Store compliance.
 */
export async function getStorefrontCountry(): Promise<string | null> {
  if (!nativeModule) return null;
  try {
    return await nativeModule.getStorefrontCountry();
  } catch {
    return null;
  }
}
