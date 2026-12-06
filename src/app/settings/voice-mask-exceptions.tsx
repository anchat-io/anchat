/**
 * Voice Mask Exceptions Route — Expo Router entry point.
 * Thin wrapper that delegates to the shared PrivacyExceptionsScreen.
 */

import { PrivacyExceptionsScreen } from "@/features/settings/screens/PrivacyExceptionsScreen";

export default function VoiceMaskExceptionsRoute() {
  return <PrivacyExceptionsScreen feature="voiceMask" />;
}
