/**
 * What a build's QR scanner offers the rest of the app (the rule of
 * The APK holds no Google code, ML Kit's barcode scanner included).
 *
 * Two implementations: expo-camera's (`appstore` with Apple's Vision, `play` with
 * ML Kit) and the APK's own, a CameraX preview decoded by ZXing
 * (modules/anchat-qr). Exactly one is in a bundle; the app reaches it only through
 * `@/channels/qr`, which Metro resolves per channel. Nothing at run time chooses.
 */
import type { ComponentType } from "react";
import type { StyleProp, ViewStyle } from "react-native";

export interface QrViewProps {
  style?: StyleProp<ViewStyle>;
  /**
   * A QR code's text, again and again while the code stays in frame. The
   * owner of the scan latches the first (SafetyNumberScanner).
   */
  onScanned: (text: string) => void;
}

export interface QrChannel {
  /** A string no other implementation holds: `scripts/channel-check.mjs` finds it in this build's bundle and refuses the other's. */
  readonly sentinel: string;
  /** The back camera's live preview that reads QR codes. The camera permission is the caller's: mount it once granted. */
  readonly QrView: ComponentType<QrViewProps>;
}
