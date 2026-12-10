/**
 * Call Screen
 * Main call UI for active voice/video calls
 * Supports 1:1 and group calls with video grid layout
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BackHandler,
  Pressable,
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Dimensions,
  Platform,
  useWindowDimensions,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { showAlert } from "@/shared/alert";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { RTCView, stopIOSPIP, type MediaStream } from "react-native-webrtc";
import { addNtfyPipModeListener } from "anchat-ntfy";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { BlurView } from "expo-blur";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import { IconSymbol, UserAvatar } from "@/ui";
import { useTheme } from "@/ui/theme";
import { getCallee, getCaller } from "../types/CallTypes";
import {
  useCall,
  useCallTimer,
  useCallQuality,
  useCallStreams,
  useCallControls,
} from "../hooks/useCall";
import { useCallStore, type CallStore } from "../state/callStore";
import { type VideoParticipant } from "./VideoGrid";
import { MeshCallView } from "./MeshCallView";
import { RemoteFullScreen } from "./RemoteFullScreen";
import { meshGridFrame, meshLayout } from "../mesh/meshLayout";
import { meshCallTitle } from "../mesh/meshParticipants";
import { AddToCallSheet } from "./AddToCallSheet";
import { offerRemoveFromCall, pressMeshTile, type PressedTile } from "../mesh/removeFromCall";
import { removeDialogs } from "./removeDialogs";
import { useCallScreenshotState } from "@/features/screenshotBlock/hooks/useCallScreenshotState";
import {
  blockFailedNotice,
  pipAllowed,
  pipOffNotice,
  pipNoticeOpen,
} from "@/features/screenshotBlock/callScreenshotGuard";
import { useCallManager } from "../hooks/useCallManager";
import { slotsLeft, ADD_FAILURE_TEXT } from "../mesh/addPicker";
import { subscriptionService } from "@/features/subscription";
import { canAddToCall } from "@/features/subscription/gates";
import { logger } from "@/infrastructure/logger";
import { CallType } from "../types/CallTypes";
import { SWITCH_CAMERA_LABEL } from "../media/cameraFacing";
import { callScreenView } from "../mesh/addingLine";

// =============================================================================
// Types
// =============================================================================

interface CallScreenProps {
  userId: string;
  conversationId: string;
  calleeId?: string;
  calleeName: string;
  calleeAvatar?: string;
  callType: CallType;
  isIncoming?: boolean;
  onClose: () => void;
}

// =============================================================================
// Constants
// =============================================================================

const { width: SCREEN_WIDTH, height: SCREEN_HEIGHT } = Dimensions.get("window");
const CONTROLS_FADE_TIMEOUT = 5000;

// The controls bar holds up to six round buttons (mic, camera, speaker, switch
// camera, add people, end call) on one row. The bar sits 16 in from each screen
// edge and pads 16 inside, so the row has the window width less 64. Buttons keep
// at least CONTROL_GAP between them and shrink below their full size only when
// six would not fit with that gap; the size does not change with how many are
// shown, so the bar does not jump when one appears or goes.
// The top bar's own top padding; the title overlay is placed on the same row.
const TOP_BAR_PADDING_TOP = Platform.OS === "ios" ? 0 : 8;
const TOP_BAR_SIDE_PADDING = 16;

const CONTROL_MAX_BUTTONS = 6;
const CONTROL_GAP = 8;
const CONTROL_BUTTON_SIZE = 56;
const CONTROL_BAR_INSET = 64;

function controlButtonSize(windowWidth: number): number {
  const row = windowWidth - CONTROL_BAR_INSET;
  const fit = Math.floor((row - (CONTROL_MAX_BUTTONS - 1) * CONTROL_GAP) / CONTROL_MAX_BUTTONS);
  return Math.min(CONTROL_BUTTON_SIZE, fit);
}

// =============================================================================
// Component
// =============================================================================

export function CallScreen({
  userId,
  conversationId,
  calleeId,
  calleeName,
  calleeAvatar,
  callType,
  isIncoming = false,
  onClose,
}: CallScreenProps) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const hasLiquidGlass = isLiquidGlassAvailable();
  // The title sits centred between the top bar's two sides, as far in from each edge
  // as the wider side reaches: the minimize button on the left, the quality (and
  // participant count) pills on the right, which grow with their words.
  const [topBarRightWidth, setTopBarRightWidth] = useState(0);
  const titleInset = TOP_BAR_SIDE_PADDING + Math.max(44, topBarRightWidth) + 8;
  const { width: windowWidth } = useWindowDimensions();
  const buttonSize = controlButtonSize(windowWidth);
  const buttonSizeStyle = useMemo(
    () => ({ width: buttonSize, height: buttonSize, borderRadius: buttonSize / 2 }),
    [buttonSize],
  );

  // Call hooks
  const call = useCall({ userId, conversationId });
  const { duration, isRunning } = useCallTimer();
  const { color: qualityColor, level: qualityLevel } = useCallQuality();
  const { localStream, localVideoTrackId, remoteStreams, hasRemoteStreams } = useCallStreams();
  const { isAudioMuted, isVideoEnabled, isSpeakerOn, isFrontCamera } = useCallControls();

  // Minimize state from zustand store
  const setMinimized = useCallStore((state: CallStore) => state.setMinimized);

  // Remote participant video state from zustand (updated via signaling)
  const remoteVideoEnabled = useCallStore((state: CallStore) => state.remoteVideoEnabled);

  // UI state
  const [showControls, setShowControls] = useState(true);
  // What the mesh grid is placed from (meshGridFrame): the screen's height,
  // where the header ends and where the controls begin, as laid out. Null until
  // measured: an unmeasured value is not a zero.
  const [screenHeight, setScreenHeight] = useState<number | null>(null);
  const [headerBottom, setHeaderBottom] = useState<number | null>(null);
  const [controlsTop, setControlsTop] = useState<number | null>(null);
  const controlsOpacity = useSharedValue(1);
  const pulseScale = useSharedValue(1);

  // Android PiP is rendered NATIVELY (avatar + native timer overlay in
  // AnchatNtfyModule/PipOverlay), because React doesn't re-render/composite while
  // the Activity is paused in PiP (the JS timer froze + white). So this screen
  // does NOT draw anything PiP-specific; it only listens for the user DISMISSING
  // the PiP window → end the call. iOS PiP is the native iosPIP prop on the
  // remote RTCView (no event fires on iOS).
  // Latest end-call handler, read by the PiP listener below (which has [] deps to
  // subscribe once). Assigned after handleEndCall is defined, lower in render.
  const handleEndCallRef = useRef<() => void>(() => {});
  useEffect(() => {
    const off = addNtfyPipModeListener(({ dismissed }) => {
      // User closed the PiP window (X/swipe, not expand) → end the call. The
      // common convention: dismissing the floating call window hangs up.
      if (dismissed) handleEndCallRef.current();
    });
    return off;
  }, []);

  // iOS: stop the native PiP when the call screen unmounts (the call ended —
  // remote hung up or local end). react-native-webrtc's PIPController.dealloc
  // detaches the renderer but does NOT call stopPictureInPicture, so without
  // this the floating window can linger after the peer ends. No-op on Android
  // (Android PiP is the system Activity window, dismissed via native exitPip).
  const remoteRtcRef = useRef<React.ComponentRef<typeof RTCView>>(null);
  useEffect(() => {
    if (Platform.OS !== "ios") return;
    return () => {
      try {
        stopIOSPIP(remoteRtcRef);
      } catch {
        // best-effort — view may already be torn down
      }
    };
  }, []);

  // Screenshot Block during the call: no picture-in-picture while it protects the call (the
  // system draws that window, outside the protected one), and what the user is told.
  const { decision: screenshotDecision, capture: captureState } = useCallScreenshotState();
  const shownCallId = useCallStore((state: CallStore) => state.currentCall?.callId ?? null);
  const pipOk = shownCallId !== null && pipAllowed(shownCallId, screenshotDecision);
  useEffect(() => {
    // A window already up when the block came on is closed: the view drops its controller
    // without stopping it.
    if (Platform.OS !== "ios" || pipOk) return;
    try {
      stopIOSPIP(remoteRtcRef);
    } catch {
      // best-effort — no PiP running
    }
  }, [pipOk]);
  // Why there is no PiP: behind a "!" in the top bar, shown only while it is tapped open.
  const pipNotice =
    shownCallId === null ? null : pipOffNotice(Platform.OS, shownCallId, screenshotDecision);
  const [pipInfoOpenFor, setPipInfoOpenFor] = useState<string | null>(null);
  const pipInfoOpen = pipNoticeOpen(pipNotice, shownCallId, pipInfoOpenFor);
  const failedNotice =
    shownCallId === null ? null : blockFailedNotice(shownCallId, screenshotDecision, captureState);

  // Callee avatar encryption settings derived from the unified participants
  // The avatar/name shown in the call UI is ALWAYS the REMOTE party. On an
  // OUTGOING call that's the callee; on an INCOMING call it's the CALLER —
  // getCallee() would return SELF there (whose row lacks the peer's avatar
  // encryption key), so the peer's encrypted custom avatar can't decrypt and
  // renders blank while a plain NFT URL still shows. Resolve by direction,
  // mirroring GlobalCallOverlay's remoteUserId (= INCOMING ? callerId : calleeId).
  // CallManager.resolveUserProfile populates the key on both participants at
  // construction — no N+1 lookup, no per-screen DB read.
  const remoteFromCall = useCallStore((state: CallStore) => {
    const call = state.currentCall;
    if (!call) return undefined;
    return call.direction === "INCOMING" ? getCaller(call) : getCallee(call);
  });
  const calleeAvatarSettings = useMemo(
    () => ({
      encryptionKey: remoteFromCall?.avatarEncryptionKey,
      isUserAvatar: remoteFromCall?.isUserAvatar ?? false,
    }),
    [remoteFromCall],
  );

  // Auto-hide controls
  useEffect(() => {
    if (!call.isConnected) return;

    const timeout = setTimeout(() => {
      controlsOpacity.value = withTiming(0, { duration: 300 });
      setShowControls(false);
    }, CONTROLS_FADE_TIMEOUT);

    return () => clearTimeout(timeout);
  }, [call.isConnected, showControls, controlsOpacity]);

  // Call avatar is intentionally STATIC. A pulsing scale animation (withRepeat)
  // here used to stutter on the call-setup path (heavy JS during connect), so the
  // avatar no longer animates — pulseScale stays 1 and pulseAnimatedStyle is a
  // fixed no-op (kept so the avatar's Animated.View wrappers don't need changing).

  // Animated styles
  const controlsAnimatedStyle = useAnimatedStyle(() => ({
    opacity: controlsOpacity.value,
  }));

  const pulseAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ scale: pulseScale.value }],
  }));

  // Handle screen tap to show/hide controls
  const handleScreenTap = useCallback(() => {
    if (!call.isConnected) return;

    setShowControls(prev => !prev);
    controlsOpacity.value = withTiming(showControls ? 0 : 1, { duration: 300 });
  }, [call.isConnected, showControls, controlsOpacity]);

  // Note: Call initiation is handled by UserProfileScreen BEFORE navigating here.
  // CallScreen only displays and controls an already-initiated call.
  // For deep links or other entry points, initiation should happen at that level,
  // not here, to avoid race conditions with zustand state propagation.

  // Handle minimize - set minimized state so mini-player shows, then navigate away
  const handleMinimize = useCallback(() => {
    setMinimized(true);
    onClose();
  }, [setMinimized, onClose]);

  // Android hardware back must MINIMISE, not abandon (bug: call lost on back).
  //
  // The call screen is a route, so the system back popped it — and the call
  // itself lives outside the route, in CallManager, so it carried on with no
  // UI, no way back to it and no way to hang it up. Only force-killing the app
  // ended it.
  //
  // The mini player was already there. It renders on `isMinimized`, and the one
  // place that ever set that flag was the minimise BUTTON. So the screen had two
  // exits and only one of them raised the flag the way back is supposed to
  // depend on; the other left the call running and unreachable.
  //
  // Back is routed through the same handler as the button rather than blocked.
  // Blocking would trap the user on a full-screen call with one way out, which
  // is worse than what it replaces; every other calling app treats back as
  // minimise. `true` stops the default pop because handleMinimize's onClose
  // already navigates. No-op on iOS, which has no hardware back.
  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      handleMinimize();
      return true;
    });
    return () => sub.remove();
  }, [handleMinimize]);

  // Handle call end
  const handleEndCall = useCallback(async () => {
    await call.endCall();
    onClose();
  }, [call, onClose]);
  // Keep the PiP-dismiss listener pointed at the current end handler.
  handleEndCallRef.current = handleEndCall;

  // Get status text
  const getStatusText = (): string => {
    switch (call.callState) {
      case "CALLING":
        return "Calling...";
      case "RINGING":
        return "Ringing...";
      case "CONNECTING":
        return "Connecting...";
      case "CONNECTED":
        return duration;
      case "RECONNECTING":
        return "Reconnecting...";
      case "ON_HOLD":
        return "On Hold";
      case "ENDED":
        return "Call Ended";
      default:
        return "";
    }
  };

  // Group call detection
  const isGroupCall = callType === "GROUP_AUDIO" || callType === "GROUP_VIDEO";
  const groupParticipants = useCallStore((state: CallStore) => state.groupParticipants);
  const currentCall = useCallStore((state: CallStore) => state.currentCall);

  // A mesh call of up to 4: its own grid, and Add on any live 1:1
  // or mesh call — never on a Space.
  // An add already on its way: Add is off until it is over (one add at a time). On a call that
  // is not a group call yet, the 1:1 layout stays and a line under the name says so: no invitee
  // is drawn before the call is a group call (`callScreenView`).
  const addInProgress = useCallStore((state: CallStore) => state.addInProgress);
  const screenView = callScreenView({ mesh: !!currentCall?.mesh, addInProgress });
  const isMesh = screenView.grid;
  const meshTiles = useCallStore((state: CallStore) => state.meshTiles);
  // One other person left in a mesh call: drawn like a 1:1 call, this phone's
  // own picture in the small window (MeshCallView).
  const meshOneToOne = isMesh && meshLayout(meshTiles.length) === "one-to-one";
  const manager = useCallManager(userId);
  // The host's "Remove from call" on another person's tile: offered only where this phone
  // may remove them (`MeshCalls.removable`), confirmed, then sent.
  const onMeshTilePress = useCallback(
    (tile: PressedTile) => {
      pressMeshTile(tile, {
        canRemove: id => !!manager && manager.canRemoveFromCall(id),
        screenTap: handleScreenTap,
        offer: (tileUserId, name) => {
          if (!manager) return;
          offerRemoveFromCall({
            userId: tileUserId,
            name,
            canRemove: id => manager.canRemoveFromCall(id),
            remove: id => {
              manager
                .removeFromCall(id)
                .catch((err: unknown) =>
                  logger.warn("call.mesh.remove_failed", { error: String(err) }),
                );
            },
            dialogs: removeDialogs,
          });
        },
      });
    },
    [manager, handleScreenTap],
  );
  const [addOpen, setAddOpen] = useState(false);
  const addSlots = slotsLeft(meshTiles, isMesh);
  const canOfferAdd = !isGroupCall && call.callState === "CONNECTED" && manager !== null;
  const handleAdd = useCallback(async () => {
    if (addInProgress) return;
    if (addSlots === 0) {
      showAlert(ADD_FAILURE_TEXT.full.title, ADD_FAILURE_TEXT.full.body);
      return;
    }
    // Adding needs Premium or VIP: the Premium sheet, before
    // the picker. The server's TIER_GATE says the same should this be stale.
    try {
      const { tier } = await subscriptionService.resolveTier(userId);
      if (!canAddToCall(tier)) {
        showAlert(ADD_FAILURE_TEXT.premium.title, ADD_FAILURE_TEXT.premium.body);
        return;
      }
    } catch (err) {
      logger.warn("call.mesh.tier_unread", { error: String(err) });
      showAlert(ADD_FAILURE_TEXT.unreachable.title, ADD_FAILURE_TEXT.unreachable.body);
      return;
    }
    setAddOpen(true);
  }, [addInProgress, addSlots, userId]);

  // For group calls as a participant (not host), find the host's stream
  // The host is the caller (callerId) for incoming group calls
  const hostStream = useMemo(() => {
    if (!isGroupCall || !currentCall) return null;
    const hostId = currentCall.callerId;
    const hostRemote = remoteStreams.find((rs: any) => rs.peerId === hostId);
    return hostRemote?.stream || null;
  }, [isGroupCall, currentCall, remoteStreams]);

  const hostInfo = useMemo(() => {
    if (!isGroupCall || !currentCall) return null;
    const hostId = currentCall.callerId;
    // Get host info from currentCall.participants (which includes the host from signaling)
    // Note: groupParticipants filters out the host, so we prioritize currentCall.participants
    const hostParticipant = currentCall.participants.get(hostId);
    const gp = groupParticipants.get(hostId);
    return {
      userId: hostId,
      displayName: hostParticipant?.displayName || gp?.displayName || calleeName || "Host",
      avatarUrl: hostParticipant?.avatarUrl || gp?.avatarUrl || calleeAvatar,
      isVideoEnabled: hostParticipant?.isVideoEnabled ?? gp?.isVideoEnabled ?? true,
      // Include encryption settings from groupParticipants
      encryptionKey: gp?.encryptionKey,
      isUserAvatar: gp?.isUserAvatar,
    };
  }, [isGroupCall, currentCall, groupParticipants, calleeName, calleeAvatar]);

  // Build VideoParticipant list for group calls (excluding host - we show them separately)
  const videoParticipants = useMemo((): VideoParticipant[] => {
    if (!isGroupCall || !currentCall) return [];

    return remoteStreams
      .filter((rs: any) => rs.peerId !== currentCall.callerId) // Exclude host
      .map((rs: any) => {
        const gp = groupParticipants.get(rs.peerId);
        return {
          peerId: rs.peerId,
          userId: rs.peerId,
          displayName: gp?.displayName || "Unknown",
          stream: rs.stream,
          isAudioMuted: gp?.isAudioMuted ?? false,
          isVideoEnabled: gp?.isVideoEnabled ?? true,
          isSpeaking: false,
          isLocal: false,
        };
      });
  }, [isGroupCall, currentCall, remoteStreams, groupParticipants]);

  const localVideoParticipant = useMemo((): VideoParticipant | undefined => {
    if (!isGroupCall || !localStream) return undefined;
    return {
      peerId: "local",
      userId: userId,
      displayName: "You",
      stream: localStream,
      isAudioMuted: isAudioMuted,
      isVideoEnabled: isVideoEnabled,
      isSpeaking: false,
      isLocal: true,
    };
  }, [isGroupCall, localStream, userId, isAudioMuted, isVideoEnabled]);

  // Determine if we should show video. DYNAMIC, not static: an audio call
  // upgraded mid-call (enableVideo / remote's renegotiated track) must render
  // video UI even though callType stays AUDIO — the static-callType gate made
  // the whole upgrade feature invisible (no camera button on voice calls, no
  // remote video render).
  const callTypeIsVideo = callType === "VIDEO" || callType === "GROUP_VIDEO";
  const isVideoCall = callTypeIsVideo || isVideoEnabled || remoteVideoEnabled;
  const showVideo = isVideoCall && isVideoEnabled;

  // Debug log for video state
  useEffect(() => {
    console.log("[CallScreen] Video state:", {
      isVideoCall,
      isVideoEnabled,
      showVideo,
      hasLocalStream: !!localStream,
      hasRemoteStreams,
      remoteStreamsCount: remoteStreams.length,
      remoteVideoEnabled, // Track remote participant's camera state
    });
  }, [
    isVideoCall,
    isVideoEnabled,
    showVideo,
    localStream,
    hasRemoteStreams,
    remoteStreams.length,
    remoteVideoEnabled,
  ]);

  // Render avatar placeholder (with actual image if available)
  const renderAvatar = () => (
    <Animated.View style={[styles.avatarContainer, pulseAnimatedStyle]}>
      <UserAvatar
        displayName={calleeName}
        avatarUrl={calleeAvatar}
        userId={calleeId}
        size="xlarge"
        encryptionKey={calleeAvatarSettings.encryptionKey}
        isUserAvatar={calleeAvatarSettings.isUserAvatar}
      />
      <Text style={styles.calleeName} numberOfLines={1} ellipsizeMode="tail">
        {calleeName}
      </Text>
      <Text style={styles.statusText}>{getStatusText()}</Text>
      {screenView.addingLine !== null && (
        <Text style={styles.statusText}>{screenView.addingLine}</Text>
      )}
    </Animated.View>
  );

  // Render local video (small PiP) - shows avatar when camera is off
  const renderLocalVideo = () => {
    // For video calls, always show the PiP (with video or avatar)
    if (!isVideoCall) return null;

    // If camera is off, show icon in PiP
    if (!isVideoEnabled || !localStream) {
      return (
        <View
          style={[styles.localVideoContainer, styles.localVideoCameraOff, { top: insets.top + 72 }]}
        >
          <IconSymbol name="video.slash.fill" size={24} color="rgba(255,255,255,0.7)" />
        </View>
      );
    }

    // Key on (a) remote-stream presence — Android loses the local view when a
    // remote RTCView joins the hierarchy — AND (b) the VIDEO TRACK IDENTITY:
    // the native RTCView resolves a stream's video track ONCE at streamURL-set
    // time, so a track added later (audio→video upgrade) never renders without
    // a re-mount. stream.toURL() is stable across track changes; the track id
    // is the correct re-bind signal. It is the store's (subscribed above), not
    // read off the stream at render: a camera added to the same stream redraws
    // this view only through the store.
    const rtcViewKey = `local-video-${hasRemoteStreams ? "connected" : "waiting"}-${localVideoTrackId ?? "none"}`;

    return (
      <View style={[styles.localVideoContainer, { top: insets.top + 72 }]}>
        <RTCView
          key={rtcViewKey}
          streamURL={(localStream as any).toURL()}
          style={styles.localVideo}
          objectFit="cover"
          mirror={isFrontCamera}
          zOrder={1}
        />
      </View>
    );
  };

  // Render remote video (full screen) - shows avatar when remote camera is off.
  // The same view a mesh call of two draws (RemoteFullScreen).
  const renderRemoteVideo = () => {
    // If no remote streams yet, don't render
    if (!hasRemoteStreams) return null;
    // Use signaling-based remoteVideoEnabled state (more reliable than checking track)
    // This is set when remote participant sends video_toggle message
    // IMPORTANT: Do NOT use local isVideoEnabled here - local camera state
    // should not affect whether we can see the remote participant
    return (
      <RemoteFullScreen
        stream={(remoteStreams[0]?.stream as unknown as MediaStream | undefined) ?? null}
        videoOn={remoteVideoEnabled && isVideoCall}
        displayName={calleeName}
        avatarUrl={calleeAvatar}
        userId={calleeId}
        encryptionKey={calleeAvatarSettings.encryptionKey}
        isUserAvatar={calleeAvatarSettings.isUserAvatar}
        pipAllowed={pipOk}
        rtcRef={remoteRtcRef}
      />
    );
  };

  // Render quality indicator
  // The top bar's round material, as the minimize button draws it: liquid glass where
  // iOS has it, a blur on older iOS, a dark disc on Android.
  const renderPill = (content: React.ReactNode, style: object) => {
    if (hasLiquidGlass) {
      return (
        <GlassView glassEffectStyle="regular" style={style}>
          {content}
        </GlassView>
      );
    }
    if (Platform.OS === "android") {
      return <View style={[style, styles.minimizeButtonAndroid]}>{content}</View>;
    }
    return (
      <BlurView intensity={80} tint="dark" style={[style, styles.minimizeButtonBlur]}>
        {content}
      </BlurView>
    );
  };

  const renderQualityIndicator = () => {
    if (!call.isConnected) return null;

    const content = (
      <>
        <View style={[styles.qualityDot, { backgroundColor: qualityColor }]} />
        <Text style={styles.qualityText}>{qualityLevel}</Text>
      </>
    );
    return renderPill(content, styles.qualityContainer);
  };

  // Render control button
  const renderControlButton = (
    icon: string,
    onPress: () => void,
    isActive: boolean = false,
    isDestructive: boolean = false,
    accessibilityLabel?: string,
    disabled: boolean = false,
  ) => (
    <TouchableOpacity
      disabled={disabled}
      accessibilityState={{ disabled }}
      style={[
        styles.controlButton,
        buttonSizeStyle,
        isActive && styles.controlButtonActive,
        isDestructive && styles.controlButtonDestructive,
      ]}
      onPress={onPress}
      activeOpacity={0.7}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
    >
      <IconSymbol
        name={icon as any}
        size={Math.round(buttonSize / 2)}
        color={isDestructive ? "#FFFFFF" : isActive ? "#000000" : "#FFFFFF"}
      />
    </TouchableOpacity>
  );

  // Render controls
  const renderControls = () => (
    <Animated.View
      onLayout={e => setControlsTop(e.nativeEvent.layout.y)}
      style={[
        styles.controlsContainer,
        // Clear the Android 3-button navigation bar. iOS keeps its known
        // -good 34 (== home-indicator inset; also safe on home-button SE where
        // insets.bottom is 0). Android uses the REAL bottom inset (~48 on 3-button,
        // ~0 on gesture) + a 12 gap, floored at 24 so gesture nav is unchanged.
        { paddingBottom: Platform.OS === "ios" ? 34 : Math.max(24, insets.bottom + 12) },
        controlsAnimatedStyle,
      ]}
    >
      <BlurView intensity={80} tint="dark" style={styles.controlsBlur}>
        <View style={styles.controlsRow}>
          {/* Mute button */}
          {renderControlButton(
            isAudioMuted ? "mic.slash.fill" : "mic.fill",
            call.toggleMute,
            isAudioMuted,
          )}

          {/* Video toggle (only for video calls) */}
          {/* Camera toggle — rendered on ALL 1:1 calls: on a voice call this IS
              the audio→video upgrade entry point (CallManager.enableVideo via
              toggleVideo). Group calls keep the static gate (consent flow). */}
          {(!isGroupCall || isVideoCall) &&
            renderControlButton(
              isVideoEnabled ? "video.fill" : "video.slash.fill",
              call.toggleVideo,
              !isVideoEnabled,
            )}

          {/* Speaker button - highlight when deviating from default (video=speaker, voice=earpiece) */}
          {renderControlButton(
            isSpeakerOn ? "speaker.wave.3.fill" : "speaker.slash.fill",
            call.toggleSpeaker,
            isVideoCall ? !isSpeakerOn : isSpeakerOn,
          )}

          {/* Camera switch (only for video calls) */}
          {isVideoCall &&
            isVideoEnabled &&
            renderControlButton(
              "arrow.triangle.2.circlepath.camera.fill",
              call.switchCamera,
              false,
              false,
              SWITCH_CAMERA_LABEL,
            )}

          {/* Add people: greyed when the call holds 4, off while an add is on its way */}
          {canOfferAdd &&
            renderControlButton(
              "person.badge.plus",
              () => void handleAdd(),
              addSlots === 0 || addInProgress,
              false,
              "Add people to the call",
              addInProgress,
            )}

          {/* End call button */}
          {renderControlButton("phone.down.fill", handleEndCall, false, true)}
        </View>
      </BlurView>
    </Animated.View>
  );

  // Render group call participant count
  const renderParticipantCount = () => {
    if (!isGroupCall) return null;
    const count = videoParticipants.length + (localVideoParticipant ? 1 : 0);
    return (
      <View style={styles.participantCountContainer}>
        <IconSymbol name="person.2.fill" size={14} color="#FFFFFF" />
        <Text style={styles.participantCountText}>{count}</Text>
      </View>
    );
  };

  return (
    <View style={styles.container} onLayout={e => setScreenHeight(e.nativeEvent.layout.height)}>
      {/* Background */}
      {isMesh ? (
        <MeshCallView
          remoteRtcRef={remoteRtcRef}
          userId={userId}
          onTilePress={onMeshTilePress}
          onScreenTap={handleScreenTap}
          pipAllowed={pipOk}
          localStream={localStream}
          isAudioMuted={isAudioMuted}
          isVideoEnabled={isVideoEnabled}
          isFrontCamera={isFrontCamera}
          gridFrame={
            screenHeight !== null && headerBottom !== null && controlsTop !== null
              ? meshGridFrame({
                  screenHeight,
                  topInset: insets.top,
                  bottomInset: insets.bottom,
                  headerBottom,
                  controlsTop: showControls ? controlsTop : null,
                })
              : null
          }
        />
      ) : isGroupCall ? (
        // Group call as participant: show host video in full screen, local in PiP
        // (Host sees AdminCallScreen instead)
        <View style={StyleSheet.absoluteFill}>
          <View style={styles.backgroundGradient} />
          {/* Show host's video if available */}
          {hostStream && hostInfo?.isVideoEnabled ? (
            <RTCView
              streamURL={(hostStream as any).toURL()}
              style={styles.remoteVideo}
              objectFit="cover"
            />
          ) : hostInfo ? (
            // Host has camera off - show avatar
            <View style={styles.remoteVideoAvatarContainer}>
              <UserAvatar
                displayName={hostInfo.displayName}
                avatarUrl={hostInfo.avatarUrl}
                userId={hostInfo.userId}
                size="xlarge"
                encryptionKey={hostInfo.encryptionKey}
                isUserAvatar={hostInfo.isUserAvatar}
              />
              <Text style={styles.remoteVideoCameraOffText} numberOfLines={1} ellipsizeMode="tail">
                {hostInfo.displayName}
              </Text>
              <Text style={styles.remoteVideoCameraOffSubtext}>Camera Off</Text>
            </View>
          ) : null}
        </View>
      ) : isVideoCall ? (
        // 1:1 video: render remote video or avatar
        hasRemoteStreams ? (
          renderRemoteVideo()
        ) : (
          <View style={styles.backgroundGradient} />
        )
      ) : (
        // Audio call: gradient background
        <View style={styles.backgroundGradient} />
      )}

      {/* Touch handler for showing/hiding controls. Over a mesh call the layer lets touches
          through to the people beneath (their tiles' taps, and the screen's tap around them,
          MeshCallView); only its own controls take touches. */}
      <ScreenTapLayer isMesh={isMesh} onPress={handleScreenTap} style={styles.touchHandler}>
        <View
          style={[styles.safeArea, { paddingTop: insets.top }]}
          pointerEvents={isMesh ? "box-none" : "auto"}
        >
          {/* Top bar */}
          <View style={styles.topBar}>
            {/* The phone's own round button, as the back button is drawn elsewhere:
                liquid glass where iOS has it, a blur on older iOS, a dark disc on Android. */}
            <TouchableOpacity
              style={styles.minimizeTouch}
              onPress={handleMinimize}
              accessibilityRole="button"
              accessibilityLabel="Minimize call"
            >
              {hasLiquidGlass ? (
                <GlassView glassEffectStyle="regular" style={styles.minimizeButton}>
                  <IconSymbol name="chevron.down" size={22} color="#FFFFFF" />
                </GlassView>
              ) : Platform.OS === "android" ? (
                <View style={[styles.minimizeButton, styles.minimizeButtonAndroid]}>
                  <IconSymbol name="chevron.down" size={22} color="#FFFFFF" />
                </View>
              ) : (
                <BlurView
                  intensity={80}
                  tint="dark"
                  style={[styles.minimizeButton, styles.minimizeButtonBlur]}
                >
                  <IconSymbol name="chevron.down" size={22} color="#FFFFFF" />
                </BlurView>
              )}
            </TouchableOpacity>
            <View
              style={styles.topBarRight}
              onLayout={e => setTopBarRightWidth(e.nativeEvent.layout.width)}
            >
              {renderParticipantCount()}
              {pipNotice !== null && (
                <TouchableOpacity
                  onPress={() => setPipInfoOpenFor(pipInfoOpen ? null : shownCallId)}
                  accessibilityRole="button"
                  accessibilityLabel="Why picture-in-picture is off"
                  accessibilityState={{ expanded: pipInfoOpen }}
                  testID="call-pip-info"
                >
                  {renderPill(
                    <IconSymbol name="exclamationmark" size={18} color="#FFFFFF" />,
                    styles.infoButton,
                  )}
                </TouchableOpacity>
              )}
              {renderQualityIndicator()}
            </View>
          </View>

          {/* Center content - show avatar for audio calls or when not showing video */}
          {!isGroupCall && (
            <View style={styles.centerContent} pointerEvents={isMesh ? "none" : "auto"}>
              {!isMesh && (!isVideoCall || !hasRemoteStreams) && renderAvatar()}
            </View>
          )}

          {/* For group audio calls, show host info in center */}
          {isGroupCall && callType === "GROUP_AUDIO" && (
            <View style={styles.centerContent}>
              <Animated.View style={[styles.avatarContainer, pulseAnimatedStyle]}>
                <UserAvatar
                  displayName={hostInfo?.displayName || calleeName}
                  avatarUrl={hostInfo?.avatarUrl}
                  userId={hostInfo?.userId}
                  size="xlarge"
                  encryptionKey={hostInfo?.encryptionKey}
                  isUserAvatar={hostInfo?.isUserAvatar}
                />
                <Text style={styles.calleeName} numberOfLines={1} ellipsizeMode="tail">
                  {hostInfo?.displayName || calleeName}
                </Text>
                <Text style={styles.statusText}>{getStatusText()}</Text>
              </Animated.View>
            </View>
          )}

          {/* Spacer for group video calls so controls stay at bottom */}
          {isGroupCall && callType === "GROUP_VIDEO" && <View style={styles.centerContent} />}

          {/* Call info overlay for video calls (name + timer); a mesh call
              always shows it, its title the people this phone is in it with
              (the time was gone once the call grew). */}
          {((isVideoCall && hasRemoteStreams) || isMesh) &&
            (() => {
              const fullName =
                isMesh && currentCall
                  ? meshCallTitle(currentCall, userId, "Friend")
                  : isGroupCall
                    ? hostInfo?.displayName || calleeName
                    : calleeName;
              const VIDEO_OVERLAY_NAME_MAX = isMesh ? 28 : 10;
              const displayName =
                fullName.length > VIDEO_OVERLAY_NAME_MAX
                  ? `${fullName.slice(0, VIDEO_OVERLAY_NAME_MAX)}…`
                  : fullName;
              return (
                <View
                  style={[
                    styles.callInfoOverlay,
                    // An absolute child is placed from the parent's top edge, not below
                    // its padding: add the status-bar inset the safe area pads by.
                    // and the top bar's own padding, centring on the same height its
                    // buttons are centred in.
                    {
                      top: insets.top + TOP_BAR_PADDING_TOP,
                      height: 60 - TOP_BAR_PADDING_TOP,
                      left: titleInset,
                      right: titleInset,
                    },
                  ]}
                  onLayout={e =>
                    setHeaderBottom(e.nativeEvent.layout.y + e.nativeEvent.layout.height)
                  }
                >
                  {renderPill(
                    <>
                      <Text style={styles.callInfoName} numberOfLines={1}>
                        {displayName}
                      </Text>
                      <Text style={styles.callInfoDuration}>{getStatusText()}</Text>
                      {screenView.addingLine !== null && (
                        <Text style={styles.callInfoDuration}>{screenView.addingLine}</Text>
                      )}
                    </>,
                    styles.callInfoPill,
                  )}
                </View>
              );
            })()}

          {/* Local video PiP (for 1:1 video calls and group video calls as participant) */}
          {isVideoCall && (!isMesh || meshOneToOne) && renderLocalVideo()}

          {/* Screenshot Block during the call: why there is no PiP (iPhone), or that the
              block did not turn on — in the screen's secondary text. */}
          {(pipInfoOpen || failedNotice !== null) && (
            <View
              pointerEvents="box-none"
              style={[
                styles.screenshotNotices,
                { top: insets.top + 64 },
                // Beside the self-view, never under it.
                isVideoCall && (!isMesh || meshOneToOne) && styles.screenshotNoticesBesideSelf,
              ]}
              testID="call-screenshot-notices"
            >
              {pipInfoOpen && (
                <Pressable
                  style={styles.noticePill}
                  onPress={() => setPipInfoOpenFor(null)}
                  accessibilityRole="button"
                  testID="call-pip-notice"
                >
                  <Text style={styles.noticeText}>{pipNotice}</Text>
                </Pressable>
              )}
              {failedNotice !== null && (
                <View style={styles.noticePill}>
                  <Text style={styles.noticeText}>{failedNotice}</Text>
                </View>
              )}
            </View>
          )}

          {/* Controls */}
          {renderControls()}
          {manager && addOpen && (
            <AddToCallSheet
              visible={addOpen}
              userId={userId}
              manager={manager}
              slots={addSlots}
              onClose={() => setAddOpen(false)}
            />
          )}
        </View>
      </ScreenTapLayer>
    </View>
  );
}

/**
 * The layer the call screen's header and controls sit on. A tap on it shows or hides the
 * controls; over a mesh call it takes no touch of its own (`box-none`), as the people are
 * drawn beneath it and their tiles must get their taps.
 */
function ScreenTapLayer({
  isMesh,
  onPress,
  style,
  children,
}: {
  isMesh: boolean;
  onPress: () => void;
  style: StyleProp<ViewStyle>;
  children: React.ReactNode;
}) {
  if (isMesh) {
    return (
      <View style={style} pointerEvents="box-none" testID="call-screen-tap-layer">
        {children}
      </View>
    );
  }
  return (
    <TouchableOpacity style={style} onPress={onPress} activeOpacity={1}>
      {children}
    </TouchableOpacity>
  );
}

// =============================================================================
// Styles
// =============================================================================

function createStyles(theme: any) {
  return StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: "#000000",
    },
    backgroundGradient: {
      ...StyleSheet.absoluteFill,
      backgroundColor: "#1a1a2e",
    },
    touchHandler: {
      flex: 1,
    },
    safeArea: {
      flex: 1,
    },

    // Top bar
    topBar: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      paddingHorizontal: TOP_BAR_SIDE_PADDING,
      paddingTop: TOP_BAR_PADDING_TOP,
      height: 60,
    },
    minimizeTouch: {
      width: 44,
      height: 44,
    },
    minimizeButton: {
      width: 44,
      height: 44,
      borderRadius: 22,
      overflow: "hidden",
      justifyContent: "center",
      alignItems: "center",
    },
    minimizeButtonAndroid: {
      backgroundColor: "rgba(40, 40, 40, 0.95)",
    },
    minimizeButtonBlur: {
      backgroundColor: "rgba(255, 255, 255, 0.08)",
    },
    qualityContainer: {
      flexDirection: "row",
      alignItems: "center",
      height: 44,
      paddingHorizontal: 14,
      borderRadius: 22,
      overflow: "hidden",
    },
    qualityDot: {
      width: 8,
      height: 8,
      borderRadius: 4,
      marginRight: 6,
    },
    qualityText: {
      color: "#FFFFFF",
      fontSize: 12,
      textTransform: "capitalize",
    },
    topBarRight: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
    },
    participantCountContainer: {
      flexDirection: "row",
      alignItems: "center",
      backgroundColor: "rgba(0,0,0,0.5)",
      paddingHorizontal: 10,
      paddingVertical: 6,
      borderRadius: 16,
      gap: 4,
    },
    participantCountText: {
      color: "#FFFFFF",
      fontSize: 13,
      fontWeight: "600",
    },

    // Center content — biased toward the upper half so avatar + name + timer
    // sit clearly above the call controls (otherwise the visual weight is
    // bottom-heavy because of the large control bar).
    centerContent: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
      paddingBottom: 180,
    },
    avatarContainer: {
      alignItems: "center",
    },
    avatarCircle: {
      width: 120,
      height: 120,
      borderRadius: 60,
      backgroundColor: "rgba(255,255,255,0.2)",
      justifyContent: "center",
      alignItems: "center",
      marginBottom: 16,
    },
    avatarText: {
      fontSize: 48,
      fontWeight: "600",
      color: "#FFFFFF",
    },
    avatarImage: {
      width: 120,
      height: 120,
      borderRadius: 60,
    },
    calleeName: {
      fontSize: 28,
      fontWeight: "600",
      color: "#FFFFFF",
      marginBottom: 8,
      maxWidth: "85%",
      paddingHorizontal: 16,
      textAlign: "center",
    },
    statusText: {
      fontSize: 16,
      color: "rgba(255,255,255,0.7)",
    },
    screenshotNotices: {
      position: "absolute",
      left: 16,
      right: 16,
      alignItems: "center",
    },
    // The self-view is 120 wide at right 16: the notices end 8 before it.
    screenshotNoticesBesideSelf: {
      right: 16 + 120 + 8,
    },
    // A notice over the call's picture: white on a translucent dark pill, readable over a
    // light picture as over a dark one (the bare secondary text vanished on a bright video).
    noticePill: {
      backgroundColor: "rgba(0,0,0,0.6)",
      borderRadius: 14,
      paddingHorizontal: 12,
      paddingVertical: 6,
      marginTop: 6,
      maxWidth: "100%",
    },
    noticeText: {
      fontSize: 14,
      color: "#FFFFFF",
      textAlign: "center",
    },
    infoButton: {
      width: 44,
      height: 44,
      borderRadius: 22,
      overflow: "hidden",
      justifyContent: "center",
      alignItems: "center",
    },

    // Video views
    remoteVideo: {
      ...StyleSheet.absoluteFill,
    },
    localVideoContainer: {
      position: "absolute",
      // `top` is applied inline as `insets.top + 72` (status-bar inset + top-bar
      // height + margin). RN positions this absolute child from the parent's
      // BORDER edge (the safeArea's paddingTop does NOT offset it), i.e. screen
      // top — so we add insets.top ourselves to clear the status bar, then +72
      // to clear the 60px top bar that holds the signal-quality indicator. The
      // old hardcoded `top: 100` was inset-blind and overlapped the indicator
      // where the status-bar inset is taller (GrapheneOS/Android).
      right: 16,
      width: 120,
      height: 160,
      ...(Platform.OS === "ios" ? { borderRadius: 12, overflow: "hidden" as const } : {}),
      backgroundColor: "#000000",
      zIndex: 10,
      elevation: 10,
    },
    localVideo: {
      flex: 1,
    },
    localVideoCameraOff: {
      justifyContent: "center",
      alignItems: "center",
    },
    // Remote video avatar (when remote camera is off)
    remoteVideoAvatarContainer: {
      ...StyleSheet.absoluteFill,
      backgroundColor: "#1a1a2e",
      justifyContent: "center",
      alignItems: "center",
    },
    remoteVideoAvatar: {
      width: 120,
      height: 120,
      borderRadius: 60,
      backgroundColor: "rgba(255,255,255,0.2)",
      justifyContent: "center",
      alignItems: "center",
      marginBottom: 16,
    },
    remoteVideoAvatarText: {
      fontSize: 48,
      fontWeight: "600",
      color: "#FFFFFF",
    },
    remoteAvatarImage: {
      width: 120,
      height: 120,
      borderRadius: 60,
    },
    remoteVideoCameraOffText: {
      fontSize: 24,
      fontWeight: "600",
      color: "#FFFFFF",
      marginTop: 8,
      maxWidth: "85%",
      paddingHorizontal: 16,
      textAlign: "center",
    },
    remoteVideoCameraOffSubtext: {
      fontSize: 14,
      color: "rgba(255,255,255,0.6)",
      marginTop: 4,
    },

    // Call info overlay (for video calls)
    // Centred on the top bar's own row (same top and height), so the title sits on
    // one line with the minimize button and the quality pill on every platform.
    callInfoOverlay: {
      position: "absolute",
      height: 60,
      alignItems: "center",
      justifyContent: "center",
    },
    callInfoPill: {
      height: 44,
      maxWidth: "100%",
      paddingHorizontal: 16,
      borderRadius: 22,
      overflow: "hidden",
      alignItems: "center",
      justifyContent: "center",
    },
    // Two lines inside the 44-point pill, so a touch smaller than before.
    callInfoName: {
      fontSize: 15,
      fontWeight: "600",
      color: "#FFFFFF",
      textAlign: "center",
    },
    callInfoDuration: {
      fontSize: 11,
      color: "rgba(255,255,255,0.8)",
      // Every digit the same width, so the pill does not grow and shrink each second.
      fontVariant: ["tabular-nums"],
    },

    // Controls
    controlsContainer: {
      position: "absolute",
      bottom: 0,
      left: 0,
      right: 0,
      // paddingBottom applied inline (needs safe-area insets).
    },
    controlsBlur: {
      marginHorizontal: 16,
      borderRadius: 20,
      overflow: "hidden",
      padding: 16,
    },
    controlsRow: {
      flexDirection: "row",
      justifyContent: "space-evenly",
      alignItems: "center",
      gap: CONTROL_GAP,
    },
    // Width, height and radius come from controlButtonSize at render time.
    controlButton: {
      backgroundColor: "rgba(255,255,255,0.2)",
      justifyContent: "center",
      alignItems: "center",
    },
    controlButtonActive: {
      backgroundColor: "#FFFFFF",
    },
    controlButtonDestructive: {
      backgroundColor: "#FF3B30",
    },
  });
}
