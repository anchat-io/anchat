/**
 * The OS-level half of a mute.
 *
 * Freeing the track (`MicrophoneGate`) is not enough to put the OS privacy
 * indicator out: libwebrtc's audio device module keeps recording while the
 * factory may record and a send stream exists, so Android's green dot stayed
 * lit after a mute. `setMicrophoneCaptureEnabled` is the one native method our
 * react-native-webrtc patch adds (`patches/react-native-webrtc.patch`), on
 * Android only: `PeerConnection.setAudioRecording(enabled)` on every open
 * connection. It flips the FACTORY-wide `recording_enabled_`, stops the device
 * module and releases the AudioRecord (true starts it again). The choice is kept
 * by the module and applied to a connection created later, so a connection
 * never starts with a state nobody asked for. `applied` is false when no
 * connection was open: nothing was recording and nothing was stopped.
 *
 * iOS has no such method: the WebRTC build has no setAudioRecording, and Apple's
 * app-level input mute (AVAudioApplication.setInputMuted) left the orange
 * indicator on under WebRTC's voice-processing unit. The
 * iOS half is an audio device of our own; until then the gate does not call
 * this on iOS (`MicrophoneHost.stopsDeviceModule`).
 *
 * ONE place reaches the native module; the gate is the only caller.
 */

import { NativeModules, Platform } from "react-native";

export interface MicrophoneCaptureResult {
  /** At least one open connection was told. */
  applied: boolean;
  platform: "android";
}

interface WebRTCMicrophoneModule {
  setMicrophoneCaptureEnabled(enabled: boolean): Promise<{ applied: boolean }>;
}

/** Throws the native rejection (or a build without the patched module) as it is. */
export async function setMicrophoneCaptureEnabled(
  enabled: boolean,
): Promise<MicrophoneCaptureResult> {
  const native = NativeModules.WebRTCModule as WebRTCMicrophoneModule | undefined;
  if (typeof native?.setMicrophoneCaptureEnabled !== "function") {
    throw new Error(
      "WebRTCModule.setMicrophoneCaptureEnabled is missing: this build lacks the react-native-webrtc patch",
    );
  }
  const platform = Platform.OS;
  if (platform !== "android") {
    throw new Error(`setMicrophoneCaptureEnabled: unsupported platform ${platform}`);
  }
  const { applied } = await native.setMicrophoneCaptureEnabled(enabled);
  return { applied, platform };
}
