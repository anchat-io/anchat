/**
 * anchat-qr: the APK's QR scanner view (the `direct` channel). A CameraX preview
 * whose frames ZXing decodes on the phone: no Google Play Services, no ML Kit.
 *
 * Only `src/channels/direct/qr.tsx` imports this, and Metro blocks that
 * directory for the Google Play and App Store builds, which scan with
 * expo-camera (tests/specs/qr-channel-seam.test.ts). Android only: a build made
 * before this module was added throws at the first scan, by the native view
 * manager's own "view manager not found" error.
 */
import { requireNativeView } from "expo";
import type { ComponentType } from "react";
import type { StyleProp, ViewStyle } from "react-native";

/** The view's event: one QR code's text. */
export interface AnchatQrCodeEvent {
  nativeEvent: { data: string };
}

export interface AnchatQrViewProps {
  style?: StyleProp<ViewStyle>;
  /** Every read, repeatedly while a code stays in frame: the owner of the scan latches the first. */
  onCode: (event: AnchatQrCodeEvent) => void;
}

export const AnchatQrView: ComponentType<AnchatQrViewProps> = requireNativeView("AnchatQr");
