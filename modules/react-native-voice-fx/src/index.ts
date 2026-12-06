/**
 * react-native-voice-fx — JS entry.
 *
 * The Expo native module is registered under the name "VoiceFx". This file
 * resolves it via `requireNativeModule` and re-exports it as the default
 * export so `require("react-native-voice-fx")` returns the binding.
 *
 * The high-level facade (event-to-callback translation, runtime probe) lives
 * in `src/features/voiceModulation/voiceFx.ts` so that the surface area for
 * consumers stays decoupled from Expo specifics.
 */

import { requireNativeModule } from "expo";

const VoiceFx = requireNativeModule("VoiceFx");

export default VoiceFx;
export { VoiceFx };
