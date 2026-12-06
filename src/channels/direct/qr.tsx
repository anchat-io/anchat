/**
 * The APK's QR scanner (`direct`: GrapheneOS and direct download): a CameraX
 * preview decoded by ZXing (modules/anchat-qr). This build holds no Google code,
 * and expo-camera's scanner is ML Kit, which is Google Play Services: nothing
 * here, and nothing this file can reach, names expo-camera
 * (`tests/specs/qr-channel-seam.test.ts`).
 */
import React from "react";
import { AnchatQrView, type AnchatQrCodeEvent } from "anchat-qr";

import type { QrChannel, QrViewProps } from "../qrTypes";

function ZxingQrView({ style, onScanned }: QrViewProps) {
  return (
    <AnchatQrView
      style={style}
      onCode={(event: AnchatQrCodeEvent) => onScanned(event.nativeEvent.data)}
    />
  );
}

export const qrChannel = {
  sentinel: "ANCHAT_QR_SENTINEL_ZXING",
  QrView: ZxingQrView,
} satisfies QrChannel;
