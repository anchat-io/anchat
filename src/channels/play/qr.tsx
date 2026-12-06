/**
 * The Google Play build's QR scanner: expo-camera's, as it always was
 * (src/channels/store/CameraQrView.tsx, shared with the other store build).
 */
import type { QrChannel } from "../qrTypes";
import { CameraQrView } from "../store/CameraQrView";

export const qrChannel = {
  sentinel: "ANCHAT_QR_SENTINEL_CAMERA",
  QrView: CameraQrView,
} satisfies QrChannel;
