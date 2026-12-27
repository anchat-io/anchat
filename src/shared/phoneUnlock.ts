/**
 * The phone's unlock, as something that ends a wait (`NapWake`, `foregroundNap`): a read that
 * failed because the phone was not unlocked since it started passes now, whether or not the app is
 * in front (a call or a push may have woken it).
 *
 * Heard two ways, whichever comes first:
 *   - a registered history vault opening (`onHistoryVaultUnlocked`): its key became readable;
 *   - on the iPhone, protected data becoming available (`whenProtectedDataAvailable`), listened
 *     for only while it is not available: one listener for every wait, until the unlock.
 *
 * A trigger, never the fact: whoever waits reads again and decides.
 */
import { Platform } from "react-native";
import { isProtectedDataAvailableNow, whenProtectedDataAvailable } from "anchat-quick-look";

import { onHistoryVaultUnlocked } from "@/data/crypto/v2/historyUnlockSignal";

/** The iPhone's next unlock, shared by every wait while the phone is locked. */
let iosUnlock: Promise<void> | null = null;

/** Runs `wake` at the phone's next unlock; answers its removal. */
export function onPhoneUnlock(wake: () => void): () => void {
  let live = true;
  const fire = () => {
    if (live) wake();
  };
  const offVault = onHistoryVaultUnlocked(fire);
  if (Platform.OS === "ios") {
    isProtectedDataAvailableNow().then(
      available => {
        // MUTATION: listened for while available — it resolves at once, and the wait never waits.
        if (available || !live) return;
        iosUnlock ??= whenProtectedDataAvailable().finally(() => {
          iosUnlock = null;
        });
        iosUnlock.then(fire, () => undefined);
      },
      () => undefined,
    );
  }
  return () => {
    live = false;
    offVault();
  };
}
