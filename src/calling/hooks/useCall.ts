/**
 * useCall Hook
 * Main hook for interacting with the calling system
 * Provides call actions and reactive state updates
 */

import { useEffect, useCallback, useMemo } from "react";
import {
  useCallStore,
  selectFormattedDuration,
  selectQualityColor,
  type CallStore,
} from "../state/callStore";
import type { CallManager } from "../managers/CallManager";
import { useCallManager } from "./useCallManager";
import type { CallType, CallEndReason, Call, CallState } from "../types/CallTypes";

// =============================================================================
// Types
// =============================================================================

interface UseCallOptions {
  /** User ID for the current user */
  userId: string;
  /** Conversation ID for the call context */
  conversationId?: string;
  /** Auto-initialize on mount */
  autoInitialize?: boolean;
}

interface UseCallReturn {
  // State
  callState: CallState;
  currentCall: Call | null;
  isAudioMuted: boolean;
  isVideoEnabled: boolean;
  isSpeakerOn: boolean;
  isFrontCamera: boolean;
  localStream: MediaStream | null;
  remoteStreams: Map<string, MediaStream>;
  callDuration: string;
  qualityColor: string;
  error: Error | null;

  // Derived state
  hasActiveCall: boolean;
  isConnected: boolean;
  isRinging: boolean;
  isCalling: boolean;
  isConnecting: boolean;

  // Actions
  initiateCall: (calleeId: string, callType: CallType) => Promise<Call | null>;
  /** Start a Space in this conversation (the server checks role and tier). */
  initiateGroupCall: () => Promise<Call | null>;
  acceptCall: (callId: string) => Promise<void>;
  rejectCall: (callId: string, reason?: CallEndReason) => Promise<void>;
  endCall: () => Promise<void>;
  toggleMute: () => boolean;
  toggleVideo: () => boolean;
  toggleSpeaker: () => void;
  switchCamera: () => Promise<void>;

  // Manager access (for advanced use)
  manager: CallManager | null;
}

// =============================================================================
// Hook
// =============================================================================

export function useCall(options: UseCallOptions): UseCallReturn {
  const { userId, conversationId, autoInitialize = true } = options;

  // Store state
  const callState = useCallStore((state: CallStore) => state.callState);
  const currentCall = useCallStore((state: CallStore) => state.currentCall);
  const isAudioMuted = useCallStore((state: CallStore) => state.isAudioMuted);
  const isVideoEnabled = useCallStore((state: CallStore) => state.isVideoEnabled);
  const isSpeakerOn = useCallStore((state: CallStore) => state.isSpeakerOn);
  const isFrontCamera = useCallStore((state: CallStore) => state.isFrontCamera);
  const localStream = useCallStore((state: CallStore) => state.localStream);
  const remoteStreams = useCallStore((state: CallStore) => state.remoteStreams);
  const error = useCallStore((state: CallStore) => state.error);
  const callDuration = useCallStore(selectFormattedDuration);
  const qualityColor = useCallStore(selectQualityColor);

  // Store actions
  const setError = useCallStore((state: CallStore) => state.setError);
  const setSpeakerOn = useCallStore((state: CallStore) => state.setSpeakerOn);
  const setAudioMuted = useCallStore((state: CallStore) => state.setAudioMuted);
  const setVideoEnabled = useCallStore((state: CallStore) => state.setVideoEnabled);
  const setFrontCamera = useCallStore((state: CallStore) => state.setFrontCamera);

  // Get manager instance
  const manager = useCallManager(userId);

  // =========================================================================
  // Initialization
  // =========================================================================

  useEffect(() => {
    if (!autoInitialize || !manager) return;

    const initialize = async () => {
      try {
        // Only initialize if not already initialized
        // GlobalCallOverlay is the primary manager of CallManager lifecycle
        if (!manager.isReady()) {
          await manager.initialize();
        }
      } catch (err) {
        console.error("[useCall] Failed to initialize:", err);
        setError(err instanceof Error ? err : new Error("Failed to initialize call manager"));
      }
    };

    initialize();

    // NOTE: Do NOT cleanup CallManager here!
    // GlobalCallOverlay manages the CallManager lifecycle.
    // Cleaning up here would remove event listeners needed for incoming calls.
  }, [manager, autoInitialize, setError]);

  // =========================================================================
  // Derived State
  // =========================================================================

  const hasActiveCall = useMemo(() => {
    return callState !== "IDLE" && callState !== "ENDED";
  }, [callState]);

  const isConnected = useMemo(() => {
    return callState === "CONNECTED";
  }, [callState]);

  const isRinging = useMemo(() => {
    return callState === "RINGING";
  }, [callState]);

  const isCalling = useMemo(() => {
    return callState === "CALLING";
  }, [callState]);

  const isConnecting = useMemo(() => {
    return callState === "CONNECTING";
  }, [callState]);

  // =========================================================================
  // Actions
  // =========================================================================

  const initiateCall = useCallback(
    async (calleeId: string, callType: CallType): Promise<Call | null> => {
      if (!manager || !manager.isReady()) {
        setError(new Error("Call manager not initialized"));
        return null;
      }

      if (!conversationId) {
        setError(new Error("Conversation ID required to initiate call"));
        return null;
      }

      try {
        const call = await manager.initiateCall(conversationId, calleeId, callType);
        return call;
      } catch (err) {
        console.error("[useCall] Failed to initiate call:", err);
        setError(err instanceof Error ? err : new Error("Failed to initiate call"));
        return null;
      }
    },
    [manager, conversationId, setError],
  );

  const initiateGroupCall = useCallback(async (): Promise<Call | null> => {
    if (!manager || !manager.isReady()) {
      setError(new Error("Call manager not initialized"));
      console.error("[useCall] initiateGroupCall: manager not ready. isReady:", manager?.isReady());
      return null;
    }

    if (!conversationId) {
      setError(new Error("Conversation ID required to initiate group call"));
      return null;
    }

    // No client-side quota: a Space's limits are the server's, set by the
    // host's tier and enforced by space-start / space-join.
    try {
      return await manager.initiateGroupCall(conversationId);
    } catch (err) {
      console.error("[useCall] Failed to start a Space:", err);
      setError(err instanceof Error ? err : new Error("Failed to start a Space"));
      return null;
    }
  }, [manager, conversationId, setError]);

  const acceptCall = useCallback(
    async (callId: string): Promise<void> => {
      if (!manager) {
        setError(new Error("Call manager not initialized"));
        return;
      }

      try {
        await manager.acceptCall(callId);
      } catch (err) {
        console.error("[useCall] Failed to accept call:", err);
        setError(err instanceof Error ? err : new Error("Failed to accept call"));
      }
    },
    [manager, setError],
  );

  const rejectCall = useCallback(
    async (callId: string, reason?: CallEndReason): Promise<void> => {
      if (!manager) {
        setError(new Error("Call manager not initialized"));
        return;
      }

      try {
        await manager.rejectCall(callId, reason);
      } catch (err) {
        console.error("[useCall] Failed to reject call:", err);
        setError(err instanceof Error ? err : new Error("Failed to reject call"));
      }
    },
    [manager, setError],
  );

  const endCall = useCallback(async (): Promise<void> => {
    if (!manager) {
      setError(new Error("Call manager not initialized"));
      return;
    }

    try {
      await manager.endCall();
    } catch (err) {
      console.error("[useCall] Failed to end call:", err);
      setError(err instanceof Error ? err : new Error("Failed to end call"));
    }
  }, [manager, setError]);

  const toggleMute = useCallback((): boolean => {
    if (!manager) {
      return false;
    }
    const newMutedState = manager.toggleMute();
    // Sync to zustand store so UI updates
    setAudioMuted(newMutedState);
    return newMutedState;
  }, [manager, setAudioMuted]);

  const toggleVideo = useCallback((): boolean => {
    if (!manager) {
      return false;
    }
    const newVideoState = manager.toggleVideo();
    // Sync to zustand store so UI updates
    setVideoEnabled(newVideoState);
    return newVideoState;
  }, [manager, setVideoEnabled]);

  const toggleSpeaker = useCallback((): void => {
    const newSpeakerState = !isSpeakerOn;
    // Native output routing is owned by CallAudioController (single audio owner);
    // delegate, then mirror the UI store state.
    manager?.getAudioController()?.setSpeaker(newSpeakerState);
    setSpeakerOn(newSpeakerState);
  }, [manager, isSpeakerOn, setSpeakerOn]);

  const switchCamera = useCallback(async (): Promise<void> => {
    if (!manager) {
      setError(new Error("Call manager not initialized"));
      return;
    }

    try {
      // The facing the track reports after the native switch, never a guess.
      const facing = await manager.switchCamera();
      setFrontCamera(facing === "user");
    } catch (err) {
      console.error("[useCall] Failed to switch camera:", err);
      setError(err instanceof Error ? err : new Error("Failed to switch camera"));
    }
  }, [manager, setError, setFrontCamera]);

  // =========================================================================
  // Return
  // =========================================================================

  return {
    // State
    callState,
    currentCall,
    isAudioMuted,
    isVideoEnabled,
    isSpeakerOn,
    isFrontCamera,
    localStream,
    remoteStreams,
    callDuration,
    qualityColor,
    error,

    // Derived state
    hasActiveCall,
    isConnected,
    isRinging,
    isCalling,
    isConnecting,

    // Actions
    initiateCall,
    initiateGroupCall,
    acceptCall,
    rejectCall,
    endCall,
    toggleMute,
    toggleVideo,
    toggleSpeaker,
    switchCamera,

    // Manager
    manager,
  };
}

// =============================================================================
// Additional Hooks
// =============================================================================

/**
 * Hook for call controls only (lighter weight)
 */
export function useCallControls() {
  const isAudioMuted = useCallStore((state: CallStore) => state.isAudioMuted);
  const isVideoEnabled = useCallStore((state: CallStore) => state.isVideoEnabled);
  const isSpeakerOn = useCallStore((state: CallStore) => state.isSpeakerOn);
  const isFrontCamera = useCallStore((state: CallStore) => state.isFrontCamera);
  const callState = useCallStore((state: CallStore) => state.callState);

  const setAudioMuted = useCallStore((state: CallStore) => state.setAudioMuted);
  const setVideoEnabled = useCallStore((state: CallStore) => state.setVideoEnabled);
  const setSpeakerOn = useCallStore((state: CallStore) => state.setSpeakerOn);
  const setFrontCamera = useCallStore((state: CallStore) => state.setFrontCamera);

  const isConnected = callState === "CONNECTED";

  return {
    isAudioMuted,
    isVideoEnabled,
    isSpeakerOn,
    isFrontCamera,
    isConnected,
    setAudioMuted,
    setVideoEnabled,
    setSpeakerOn,
    setFrontCamera,
  };
}

/**
 * Hook for call timer
 */
export function useCallTimer() {
  const callDuration = useCallStore(selectFormattedDuration);
  const callStartTime = useCallStore((state: CallStore) => state.callStartTime);
  const callState = useCallStore((state: CallStore) => state.callState);

  const isRunning = callState === "CONNECTED" && callStartTime !== null;

  return {
    duration: callDuration,
    isRunning,
    startTime: callStartTime,
  };
}

/**
 * Hook for call quality
 */
export function useCallQuality() {
  const quality = useCallStore((state: CallStore) => state.quality);
  const qualityColor = useCallStore(selectQualityColor);

  return {
    quality,
    color: qualityColor,
    level: quality?.level ?? "good",
    rtt: quality?.rtt ?? 0,
    packetLoss: quality?.packetLoss ?? 0,
    jitter: quality?.jitter ?? 0,
    bitrate: quality?.bitrate ?? 0,
  };
}

/**
 * Hook for video streams
 */
export function useCallStreams() {
  const localStream = useCallStore((state: CallStore) => state.localStream);
  // The local camera's track as the store last saw it: a camera added to the
  // same stream later (deferred, or turned on) changes this, not the stream.
  const localVideoTrackId = useCallStore((state: CallStore) => state.localVideoTrackId);
  const remoteStreams = useCallStore((state: CallStore) => state.remoteStreams);

  const remoteStreamArray = useMemo(() => {
    return Array.from(remoteStreams.entries()).map(([peerId, stream]: [string, MediaStream]) => ({
      peerId,
      stream,
    }));
  }, [remoteStreams]);

  return {
    localStream,
    localVideoTrackId,
    remoteStreams: remoteStreamArray,
    hasLocalStream: !!localStream,
    hasRemoteStreams: remoteStreams.size > 0,
    remoteStreamCount: remoteStreams.size,
  };
}
