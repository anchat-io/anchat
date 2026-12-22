/**
 * The screen at full brightness while a friend code is on show (`useCodeOnScreen` decides when),
 * through our own small native module (`modules/anchat-screen-light`): on Android the activity's
 * own window, so the system level comes back by itself when the app is left or killed; on iPhone
 * the one device level, remembered and put back. A build made before the module has none: the code
 * is then shown at the level the person set, and nothing else changes.
 */
import { requireOptionalNativeModule } from "expo";

import { logger } from "@/infrastructure/logger";

interface NativeScreenLight {
  raise(): Promise<void>;
  restore(): Promise<void>;
}

const native = requireOptionalNativeModule<NativeScreenLight>("AnchatScreenLight");

/** Raise the brightness, or give it back as the person set it. */
export function screenLight(raised: boolean): void {
  if (!native) return;
  (raised ? native.raise() : native.restore()).catch((err: unknown) =>
    logger.warn("code_light.brightness_failed", { raised, err: String(err) }),
  );
}
