/**
 * Whether the device's keyguard is locked, as the native fact (`KeyguardState.kt`, Android):
 * asked of the system at mount and again on every change it reports (the screen going off or
 * on, the keyguard dismissed, the app coming to the front or leaving it).
 *
 * The App Lock's gate rests on it (BiometricAuthGate): while the keyguard is locked the app draws
 * only the call surface or the neutral cover, whatever the App Lock's setting, a method that
 * cannot gate included. The over-keyguard grant is a call's (KeyguardCallGrant.kt); this makes
 * sure nothing else of the app can ever be drawn there, whatever put the activity over it.
 *
 * iOS: always false by platform. The app is never drawn over the iPhone's lock screen (CallKit
 * draws the call natively). Android without the native module: the read throws
 * (`NtfyNativeModuleMissingError`), never a default of "unlocked".
 */
import { useEffect, useState } from "react";
import { addNtfyKeyguardListener, getNtfyKeyguardLocked } from "anchat-ntfy";

export function useKeyguardLocked(): boolean {
  const [locked, setLocked] = useState<boolean>(getNtfyKeyguardLocked);

  useEffect(() => {
    const dispose = addNtfyKeyguardListener(setLocked);
    // A change between the first render and the subscription is not missed.
    setLocked(getNtfyKeyguardLocked());
    return dispose;
  }, []);

  return locked;
}
