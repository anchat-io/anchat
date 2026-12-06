/**
 * Ghost Trail Exceptions Route — Expo Router entry point.
 * Thin wrapper that delegates to the shared PrivacyExceptionsScreen.
 */

import { PrivacyExceptionsScreen } from "@/features/settings/screens/PrivacyExceptionsScreen";

export default function GhostTrailExceptionsRoute() {
  return <PrivacyExceptionsScreen feature="ghostTrail" />;
}
