/**
 * The store builds' QR scanner: expo-camera's CameraView (Apple's Vision on iOS,
 * Google's ML Kit on Android). Shared by `appstore` and `play`; the APK never
 * reaches this directory (scripts/metro-channels.cjs), which is what keeps
 * expo-camera, and its ML Kit, out of its bundle.
 */
import React from "react";
import { CameraView } from "expo-camera";

import type { QrViewProps } from "../qrTypes";

export function CameraQrView({ style, onScanned }: QrViewProps) {
  return (
    <CameraView
      style={style}
      facing="back"
      barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
      onBarcodeScanned={({ data }) => onScanned(data)}
    />
  );
}
