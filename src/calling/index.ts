/**
 * Calling Module
 * Voice and Video calling for AnChat
 *
 * Privacy-first implementation:
 * - Self-hosted STUN/TURN via Orama Gateway (no Google)
 * - E2E encrypted signaling via PubSub
 * - Pion WebRTC SFU for group calls
 */

// =============================================================================
// Types
// =============================================================================

export * from "./types/CallTypes";

// =============================================================================
// Managers
// =============================================================================

export { getCallManager } from "./managers/CallManager";

// =============================================================================
// Hooks
// =============================================================================

export { useCall } from "./hooks/useCall";

// =============================================================================
// Native Services (CallKit / VoIP Push)
// NOTE: These require native modules that don't work in Expo Go.
// Import directly when using a development build:
//   import { getCallKeepService } from "@/calling/native/CallKeepService";
// =============================================================================
