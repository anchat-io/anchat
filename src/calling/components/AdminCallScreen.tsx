/**
 * Admin Call Screen
 * Shows the admin's own video feed and a participant list.
 * Admin can add/remove participants from the panel.
 * When added to panel, participants can control their own mic/video.
 */

import React, { useCallback, useEffect, useMemo, useState, useRef } from "react";
import { spaceMicrophoneHold } from "@/core/use-cases/spaces/microphoneHold";
import { formatCallDuration } from "@/shared/formatters";
import {
  BackHandler,
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Dimensions,
  ScrollView,
  FlatList,
  Keyboard,
  Platform,
} from "react-native";
import { Spinner } from "@/ui/motion";
import { PrivateTextInput } from "@/ui/PrivateTextInput";
import { showAlert } from "@/shared/alert";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { RTCView } from "react-native-webrtc";
import { BlurView } from "expo-blur";
import Animated, { useAnimatedStyle, withSpring } from "react-native-reanimated";
import { IconSymbol } from "@/ui/IconSymbol";
import { UserAvatar } from "@/ui";
import { useTheme } from "@/ui/theme";
import { useCall, useCallTimer, useCallStreams, useCallControls } from "../hooks/useCall";
import { useCallStore, type CallStore } from "../state/callStore";
import { getCallManager } from "../managers/CallManager";
import { useProfile } from "@/presentation/hooks/useProfile";
import { useConversation } from "@/presentation/hooks/useConversation";
import { useLiveSpace, useSpaceModerator } from "@/presentation/hooks/useSpaces";
import {
  setHand,
  muteInSpace,
  muteCameraInSpace,
  removeFromSpace,
  setStage,
} from "@/core/use-cases/spaces";
import { humanizeSpaceError, formatUserError } from "@/shared/errorMessages";
import type { CallType } from "../types/CallTypes";
import { VideoGrid, type VideoParticipant } from "./VideoGrid";
import { FloatingReactions } from "./FloatingReactions";
import { resolveUserAvatarInfo } from "@/shared/avatarContext";
import { knownPeerName } from "@/shared/formatters/userDisplay";
import { SWITCH_CAMERA_LABEL } from "../media/cameraFacing";

// =============================================================================
// Types
// =============================================================================

interface AdminCallScreenProps {
  userId: string;
  conversationId: string;
  callType: CallType;
  onClose: () => void;
  isHost?: boolean; // If false, permission controls are hidden (for participants viewing same screen)
}

// =============================================================================
// Constants
// =============================================================================

const { width: SCREEN_WIDTH } = Dimensions.get("window");

// =============================================================================
// Component
// =============================================================================

/** A profile's avatar settings for an encrypted custom avatar (the column, nowhere else). */
function avatarSettingsOf(profile: ReturnType<typeof useProfile>["profile"] | null | undefined): {
  encryptionKey: string | undefined;
  isCustomAvatar: boolean;
} {
  const info = resolveUserAvatarInfo(profile);
  return { encryptionKey: info.encryptionKey, isCustomAvatar: info.isCustom };
}

export function AdminCallScreen({
  userId,
  conversationId,
  callType,
  onClose,
  isHost = true,
}: AdminCallScreenProps) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const styles = useMemo(() => createStyles(theme), [theme]);

  // Call hooks
  const call = useCall({ userId, conversationId });
  const { duration } = useCallTimer();
  const { localStream } = useCallStreams();
  const { isAudioMuted, isVideoEnabled, isSpeakerOn, isFrontCamera } = useCallControls();

  // Store state - get raw remoteStreams Map for host stream lookup
  const groupParticipants = useCallStore((state: CallStore) => state.groupParticipants);
  const setMinimized = useCallStore((state: CallStore) => state.setMinimized);
  const currentCall = useCallStore((state: CallStore) => state.currentCall);
  const remoteStreamsMap = useCallStore((state: CallStore) => state.remoteStreams);
  // The Space, from the local DB: its host, when it started and ends, who holds
  // a seat and whose hand is up — the server's word, for everyone the same.
  const live = useLiveSpace(conversationId);
  const space = live.space;
  // Host video state from signaling (for instant response when host toggles camera)
  const hostVideoEnabled = useCallStore((state: CallStore) => state.hostVideoEnabled);
  // Speaking state from voice activity detection
  const speakingParticipants = useCallStore((state: CallStore) => state.speakingParticipants);

  // The host is the Space's host as the server's row names it; the call carries
  // the same id as its caller until the row is read.
  const hostUserId = space?.host_user_id ?? currentCall?.callerId;
  const isHostLocal = hostUserId ? hostUserId === userId : isHost;
  // Mute, remove and end-for-everyone: the host, or an OWNER/ADMIN of the group.
  const isModerator = useSpaceModerator(conversationId, userId, hostUserId);
  const myHandRaised = live.people.some(p => p.user_id === userId && p.hand_raised_at !== null);
  // Who is on the stage: the server's, from this device's copy (space.stage),
  // so a late joiner and a host after a restart see the stage as it is. The
  // host is always on it and is not listed so.
  const onStage = useMemo(
    () => new Set(live.people.filter(p => p.on_stage_at !== null).map(p => p.user_id)),
    [live.people],
  );
  const amOnStage = onStage.has(userId);
  // A moderator's mute on this user: it holds until a moderator lifts it, and
  // the SFU forwards nothing of them meanwhile — the microphone stays closed.
  const amHostMuted = live.muted.has(userId);
  // A moderator's camera-off on this user: the same hold, for the
  // camera. It holds until a moderator lifts it, the SFU forwards no video of
  // them meanwhile, and the camera button stays shut — rejoining does not open it.
  const amCameraHeld = live.videoMuted.has(userId);
  const raisedHandOrder = useMemo(
    () => new Map(live.raisedHands.map((p, i) => [p.user_id, i + 1])),
    [live.raisedHands],
  );

  // Debug logging - only log once per significant state change
  useEffect(() => {
    console.log(`[AdminCallScreen] State:`, {
      isHost: isHostLocal,
      hostUserId,
      remoteStreamCount: remoteStreamsMap.size,
    });
  }, [isHostLocal, hostUserId, remoteStreamsMap.size]);

  // Get current user's profile for self display in participants list
  const { profile: selfProfile } = useProfile({ userId, enableRealtime: false });

  // Avatar settings (encrypted custom avatars) for this user and the host.
  const selfAvatarSettings = useMemo(() => avatarSettingsOf(selfProfile), [selfProfile]);

  // Get host's profile for display
  const { profile: hostProfile } = useProfile({
    userId: hostUserId || "",
    enableRealtime: false,
  });
  const hostAvatarSettings = useMemo(() => avatarSettingsOf(hostProfile), [hostProfile]);

  // Debug logging for profile data
  useEffect(() => {
    if (!isHostLocal && hostUserId) {
      console.log(`[AdminCallScreen] Host profile lookup:`, {
        hostUserId,
        hostProfileLoaded: !!hostProfile,
        hostProfilePictureUrl: hostProfile?.profile_picture_url?.substring(0, 50) || "undefined",
      });
    }
  }, [isHostLocal, hostUserId, hostProfile]);

  // Get conversation/group name for display in header
  const { conversation } = useConversation({
    conversationId,
    userId,
    enableRealtime: false,
  });
  const groupName = conversation?.name || "";

  // Get host's remote stream (for participants viewing the host)
  const hostStream = hostUserId ? remoteStreamsMap.get(hostUserId) : null;

  // Search state for filtering participants (host only)
  const [searchQuery, setSearchQuery] = useState("");

  // Pagination state for participants list
  const PARTICIPANTS_PAGE_SIZE = 20;
  const [visibleCount, setVisibleCount] = useState(PARTICIPANTS_PAGE_SIZE);
  const [isLoadingMore, setIsLoadingMore] = useState(false);

  // Reset visible count when search query changes
  useEffect(() => {
    setVisibleCount(PARTICIPANTS_PAGE_SIZE);
  }, [searchQuery]);

  // Track keyboard visibility to hide video when keyboard is open
  const [isKeyboardVisible, setIsKeyboardVisible] = useState(false);

  useEffect(() => {
    const keyboardDidShowListener = Keyboard.addListener(
      Platform.OS === "ios" ? "keyboardWillShow" : "keyboardDidShow",
      () => setIsKeyboardVisible(true),
    );
    const keyboardDidHideListener = Keyboard.addListener(
      Platform.OS === "ios" ? "keyboardWillHide" : "keyboardDidHide",
      () => setIsKeyboardVisible(false),
    );

    return () => {
      keyboardDidShowListener.remove();
      keyboardDidHideListener.remove();
    };
  }, []);

  // Local audio level monitoring for speaking indicator
  const [isLocalSpeaking, setIsLocalSpeaking] = useState(false);
  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const vadIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    if (!localStream || isAudioMuted) {
      setIsLocalSpeaking(false);
      return;
    }

    const audioTracks = (localStream as any).getAudioTracks?.() ?? [];
    if (audioTracks.length === 0) {
      setIsLocalSpeaking(false);
      return;
    }

    try {
      // Create audio context and analyser for local stream
      const AudioContextClass = (window as any).AudioContext || (window as any).webkitAudioContext;
      if (!AudioContextClass) return;

      const audioContext = new AudioContextClass();
      const analyser = audioContext.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.3;

      const source = audioContext.createMediaStreamSource(localStream as any);
      source.connect(analyser);

      audioContextRef.current = audioContext;
      analyserRef.current = analyser;

      // Monitor audio levels
      const dataArray = new Uint8Array(analyser.frequencyBinCount);
      const VAD_THRESHOLD = 15; // Adjust threshold as needed (0-255 scale)

      vadIntervalRef.current = setInterval(() => {
        if (!analyserRef.current) return;
        analyserRef.current.getByteFrequencyData(dataArray);

        // Calculate average audio level
        const average = dataArray.reduce((sum, val) => sum + val, 0) / dataArray.length;
        const speaking = average > VAD_THRESHOLD;

        setIsLocalSpeaking(speaking);

        // Update store for consistency
        useCallStore.getState().setSpeakingState(userId, speaking);
      }, 200);
    } catch (err) {
      console.warn("[AdminCallScreen] Failed to setup local audio monitoring:", err);
    }

    return () => {
      if (vadIntervalRef.current) {
        clearInterval(vadIntervalRef.current);
        vadIntervalRef.current = null;
      }
      if (audioContextRef.current) {
        audioContextRef.current.close().catch(() => {});
        audioContextRef.current = null;
      }
      analyserRef.current = null;
      // Clear speaking state when unmounting
      useCallStore.getState().setSpeakingState(userId, false);
    };
  }, [localStream, isAudioMuted, userId]);

  // Track video muted state for UI feedback (must be before memos that use it)
  const [isVideoTrackMuted, setIsVideoTrackMuted] = useState(false);

  // Monitor track mute state changes
  useEffect(() => {
    if (isHostLocal || !hostStream) return;

    const videoTracks = (hostStream as any).getVideoTracks?.() ?? [];
    if (videoTracks.length === 0) return;

    const track = videoTracks[0];

    const handleMute = () => {
      console.log(`[AdminCallScreen] 🔇 Video track MUTED - no frames coming from SFU`);
      setIsVideoTrackMuted(true);
    };
    const handleUnmute = () => {
      console.log(`[AdminCallScreen] 🔊 Video track UNMUTED - frames now flowing`);
      setIsVideoTrackMuted(false);
    };

    track.addEventListener?.("mute", handleMute);
    track.addEventListener?.("unmute", handleUnmute);

    // Set initial state
    setIsVideoTrackMuted(track.muted);
    console.log(`[AdminCallScreen] Video track initial state: muted=${track.muted}`);

    return () => {
      track.removeEventListener?.("mute", handleMute);
      track.removeEventListener?.("unmute", handleUnmute);
    };
  }, [isHostLocal, hostStream]);

  const isVideoCall = callType === "GROUP_VIDEO";

  // Calculate Space duration for participants (using Space start time, not join time)
  const [spaceDuration, setSpaceDuration] = useState("00:00");

  useEffect(() => {
    if (call.callState !== "CONNECTED" || !space) return;

    // Everyone counts from the Space's start, the host included.
    const spaceStartTime = new Date(space.started_at).getTime();

    const updateDuration = () => {
      setSpaceDuration(formatCallDuration(Math.floor((Date.now() - spaceStartTime) / 1000)));
    };

    updateDuration();
    const interval = setInterval(updateDuration, 1000);
    return () => clearInterval(interval);
  }, [call.callState, space]);

  // A timed Space (PREMIUM, 60 minutes): everyone is told at 55 minutes, and the
  // server ends it at 60.
  const endsAt = space?.ends_at ?? null;
  useEffect(() => {
    if (!endsAt) return;
    const warnAt = new Date(endsAt).getTime() - 5 * 60_000;
    const ms = warnAt - Date.now();
    if (ms < -60_000) return; // Joined in the last minutes: no stale warning.
    const timer = setTimeout(
      () => showAlert("5 minutes left", "This Space ends in 5 minutes."),
      Math.max(0, ms),
    );
    return () => clearTimeout(timer);
  }, [endsAt]);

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
        // The Space's own duration, the same on every device.
        return space ? spaceDuration : duration;
      case "RECONNECTING":
        return "Reconnecting...";
      case "ENDED":
        return "Call Ended";
      default:
        return "Starting...";
    }
  };

  // Leave: this device's seat goes, the Space goes on. A moderator may also end
  // it for everyone (the server decides, and says so if not).
  const handleLeave = useCallback(async () => {
    await call.endCall();
    onClose();
  }, [call, onClose]);

  const endForEveryone = useCallback(() => {
    void getCallManager()
      .endSpaceForEveryone()
      .then(onClose)
      .catch(err => showAlert("Space", formatUserError(humanizeSpaceError(err, "SPACE-010"))));
  }, [onClose]);

  const handleEndCall = useCallback(() => {
    // The host leaving ends the Space for everyone;
    // the server holds to that however the host goes, this only asks first.
    if (isHostLocal) {
      showAlert("End the Space?", "It ends for everyone in it.", [
        { text: "Cancel", style: "cancel" },
        { text: "End for everyone", style: "destructive", onPress: endForEveryone },
      ]);
      return;
    }
    if (!isModerator) {
      void handleLeave();
      return;
    }
    showAlert("Leave the Space?", "You can leave and let it go on, or end it for everyone.", [
      { text: "Cancel", style: "cancel" },
      { text: "Leave", onPress: () => void handleLeave() },
      { text: "End for everyone", style: "destructive", onPress: endForEveryone },
    ]);
  }, [isHostLocal, isModerator, handleLeave, endForEveryone]);

  // Raise or lower this device's hand: the host sees the queue in order.
  const handleHandToggle = useCallback(() => {
    const manager = getCallManager();
    const live = manager.getCurrentCall();
    if (!live?.space) return;
    setHand(
      { spaceId: live.callId, deviceId: live.space.deviceId, raised: !myHandRaised },
      manager.getSpaceDeps(),
    ).catch(err => showAlert("Space", formatUserError(humanizeSpaceError(err, "SPACE-010"))));
  }, [myHandRaised]);

  // Moderators: mute someone or lift their mute, or remove them for the rest
  // of the Space.
  const handleModerate = useCallback(
    (targetUserId: string, displayName: string) => {
      if (!isModerator || targetUserId === userId || !currentCall) return;
      const spaceId = currentCall.callId;
      const deps = getCallManager().getSpaceDeps();
      const failed = (err: unknown) =>
        showAlert("Space", formatUserError(humanizeSpaceError(err, "SPACE-010")));
      const actions: { text: string; style?: "cancel" | "destructive"; onPress?: () => void }[] = [
        { text: "Cancel", style: "cancel" },
      ];
      // Only the host mutes or unmutes the host; nobody removes the host.
      if (targetUserId !== hostUserId || isHostLocal) {
        const muted = live.muted.has(targetUserId);
        actions.push({
          text: muted ? "Unmute" : "Mute",
          onPress: () =>
            void muteInSpace({ spaceId, targetUserId, muted: !muted }, deps).catch(failed),
        });
      }
      // Nobody removes the host, and the host's camera is the host's own:
      // nobody decides it.
      if (targetUserId !== hostUserId) {
        const cameraHeld = live.videoMuted.has(targetUserId);
        actions.push(
          {
            text: cameraHeld ? "Allow camera" : "Turn camera off",
            onPress: () =>
              void muteCameraInSpace({ spaceId, targetUserId, muted: !cameraHeld }, deps).catch(
                failed,
              ),
          },
          {
            text: "Remove from Space",
            style: "destructive",
            onPress: () => void removeFromSpace({ spaceId, targetUserId }, deps).catch(failed),
          },
        );
      }
      showAlert(displayName, undefined, actions);
    },
    [isModerator, userId, currentCall, hostUserId, isHostLocal, live.muted, live.videoMuted],
  );

  // Handle minimize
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

  // Toggle participant permission
  // Bring someone up to the stage or take them down — the server's change,
  // heard by every member (space.stage); this screen redraws from it. The
  // stage's limit (3 besides the host) is the server's to enforce and say.
  const handleStage = useCallback((targetUserId: string, up: boolean) => {
    const live = getCallManager().getCurrentCall();
    if (!live) return;
    setStage(
      { spaceId: live.callId, targetUserId, onStage: up },
      getCallManager().getSpaceDeps(),
    ).catch(err => showAlert("Space", formatUserError(humanizeSpaceError(err, "SPACE-010"))));
  }, []);

  // A like. Each one is sealed for every member's devices, so a held finger
  // must not turn into a frame per tap: at most one every 400 ms.
  const lastLikeAt = useRef(0);
  const handleLike = useCallback(() => {
    const now = Date.now();
    if (now - lastLikeAt.current < 400) return;
    lastLikeAt.current = now;
    getCallManager().sendReaction("❤️");
  }, []);

  // The host's controls for someone on the stage. Off is the host's to decide:
  // the microphone through the server (space.mute — their app turns it off and
  // says who), the camera through the stage's own video permission. On is
  // theirs: the camera is asked for and they consent; the microphone they open.
  //
  // A mute of the host's holds until it is lifted: lifting it is the host's
  // too, and then the microphone is theirs to open again.
  const handleStageMic = useCallback(
    (p: { userId: string; displayName: string; isAudioMuted: boolean }) => {
      const call = getCallManager().getCurrentCall();
      if (!call) return;
      const failed = (err: unknown) =>
        showAlert("Space", formatUserError(humanizeSpaceError(err, "SPACE-010")));
      const deps = getCallManager().getSpaceDeps();
      if (live.muted.has(p.userId)) {
        showAlert(p.displayName, `${p.displayName} is muted by a moderator.`, [
          { text: "Cancel", style: "cancel" },
          {
            text: "Unmute",
            onPress: () =>
              void muteInSpace(
                { spaceId: call.callId, targetUserId: p.userId, muted: false },
                deps,
              ).catch(failed),
          },
        ]);
        return;
      }
      if (p.isAudioMuted) {
        showAlert(p.displayName, `Only ${p.displayName} can turn their microphone on.`);
        return;
      }
      muteInSpace({ spaceId: call.callId, targetUserId: p.userId, muted: true }, deps).catch(
        failed,
      );
    },
    [live.muted],
  );

  // The camera, the same way: off is the host's to decide, through the server
  // (space.mute, kind camera — the person's app closes it and says who, the SFU
  // forwards nothing of it, and it stays off until a moderator allows it,
  // however often they leave and join). On is theirs: once it is allowed, the
  // host can ask and they consent.
  const handleStageCamera = useCallback(
    (p: { userId: string; displayName: string; isVideoEnabled: boolean }) => {
      const manager = getCallManager();
      const call = manager.getCurrentCall();
      if (!call) return;
      const failed = (err: unknown) =>
        showAlert("Space", formatUserError(humanizeSpaceError(err, "SPACE-010")));
      const deps = manager.getSpaceDeps();
      if (live.videoMuted.has(p.userId)) {
        showAlert(p.displayName, `${p.displayName}'s camera is turned off by a moderator.`, [
          { text: "Cancel", style: "cancel" },
          {
            text: "Allow camera",
            onPress: () =>
              void muteCameraInSpace(
                { spaceId: call.callId, targetUserId: p.userId, muted: false },
                deps,
              ).catch(failed),
          },
        ]);
        return;
      }
      if (p.isVideoEnabled) {
        muteCameraInSpace(
          { spaceId: call.callId, targetUserId: p.userId, muted: true },
          deps,
        ).catch(failed);
        return;
      }
      // A request: they see "<host> wants to enable your camera" and choose.
      manager
        .askToTurnCameraOn(p.userId)
        .then(() => showAlert(p.displayName, `Asked ${p.displayName} to turn their camera on.`))
        .catch(() => showAlert("Space", `Couldn't reach ${p.displayName}. Try again in a moment.`));
    },
    [live.videoMuted],
  );

  // Build participant list from groupParticipants
  // For host: show all other participants
  // For participants: include self in the list, plus other participants (excluding host who is in main view)
  const participants = useMemo(() => {
    const list = Array.from(groupParticipants.entries()).map(([id, info]) => ({
      id,
      ...info,
      isSelf: false,
      onStage: onStage.has(info.userId),
      videoHeld: live.videoMuted.has(info.userId),
    }));

    // If not host, add self to the participants list at the beginning
    if (!isHostLocal && selfProfile) {
      const selfEntry = {
        id: `self-${userId}`,
        userId,
        displayName: selfProfile.display_name || selfProfile.username || "You",
        avatarUrl: selfProfile.profile_picture_url,
        isAudioMuted,
        isVideoEnabled,
        isSelf: true,
        onStage: amOnStage,
        videoHeld: amCameraHeld,
      };
      list.unshift(selfEntry);
    }

    return list;
  }, [
    groupParticipants,
    onStage,
    isHostLocal,
    selfProfile,
    userId,
    isAudioMuted,
    isVideoEnabled,
    amOnStage,
    amCameraHeld,
    live.videoMuted,
  ]);

  // Filter and sort participants (host only)
  // Sort: in panel first, then by name
  const filteredParticipants = useMemo(() => {
    let list = participants;

    // Filter by search query
    if (searchQuery.trim()) {
      const query = searchQuery.toLowerCase();
      list = list.filter(p => p.displayName.toLowerCase().includes(query));
    }

    // Sort: raised hands first, longest-waiting first; then in panel; then by name
    return list.sort((a, b) => {
      const aHand = raisedHandOrder.get(a.userId) ?? Infinity;
      const bHand = raisedHandOrder.get(b.userId) ?? Infinity;
      if (aHand !== bHand) return aHand - bHand;
      const aInPanel = a.onStage ? 1 : 0;
      const bInPanel = b.onStage ? 1 : 0;
      if (bInPanel !== aInPanel) return bInPanel - aInPanel;
      return a.displayName.localeCompare(b.displayName);
    });
  }, [participants, searchQuery, raisedHandOrder]);

  // Build participants for VideoGrid (excluding host - they have main view)
  // Shows participants who are "in panel" (added by host), with avatar if no video
  const otherParticipantsInPanel = useMemo((): VideoParticipant[] => {
    const result: VideoParticipant[] = [];
    const addedUserIds = new Set<string>();

    onStage.forEach(participantUserId => {
      // Skip host
      if (participantUserId === hostUserId) return;
      // Skip self (will be added separately in allVideoParticipants)
      if (participantUserId === userId) return;

      // Get participant info from groupParticipants
      const participantEntry = Array.from(groupParticipants.entries()).find(
        ([, info]) => info.userId === participantUserId,
      );

      // Check if we have their stream
      const stream = remoteStreamsMap.get(participantUserId);
      const videoTracks = stream ? ((stream as any).getVideoTracks?.() ?? []) : [];
      // Check if video is actually active (live, enabled, and not muted)
      // muted means no frames are flowing (camera is off)
      const hasActiveVideo = videoTracks.some(
        (track: any) => track.readyState === "live" && track.enabled && !track.muted,
      );

      // Determine peerId and displayName
      // If we have the entry in groupParticipants, use it
      // Otherwise, create a fallback using userId and stream info
      let peerId: string;
      let displayName: string;
      let avatarUrl: string | undefined;
      let isAudioMuted: boolean;
      // Show video only if: has video permission AND has active video stream
      let isVideoEnabled: boolean;
      // For encrypted avatars
      let encryptionKey: string | undefined;
      let isUserAvatar: boolean | undefined;

      if (participantEntry) {
        const [entryPeerId, info] = participantEntry;
        peerId = entryPeerId;
        displayName = info.displayName || "Participant";
        avatarUrl = info.avatarUrl;
        isAudioMuted = info.isAudioMuted;
        // On the stage, they control their own camera
        isVideoEnabled = hasActiveVideo;
        // Get encryption settings from groupParticipants
        encryptionKey = info.encryptionKey;
        isUserAvatar = info.isUserAvatar;
      } else {
        // On the stage per the server, not yet announced by the SFU here:
        // a placeholder until they are (named when groupParticipants has them).
        peerId = `pending-${participantUserId}`;
        displayName = "Participant";
        avatarUrl = undefined;
        isAudioMuted = true;
        isVideoEnabled = hasActiveVideo;
      }

      result.push({
        peerId,
        userId: participantUserId,
        displayName,
        avatarUrl,
        // Pass stream only if video is active (in panel already checked), otherwise null to show avatar
        stream: isVideoEnabled ? (stream as any) : null,
        isAudioMuted,
        isVideoEnabled,
        isSpeaking: speakingParticipants.get(participantUserId) ?? false,
        isLocal: false,
        // For encrypted custom avatars
        encryptionKey,
        isUserAvatar,
      });
      addedUserIds.add(participantUserId);
    });

    return result;
  }, [remoteStreamsMap, hostUserId, userId, groupParticipants, onStage, speakingParticipants]);

  // Build ALL video participants for unified grid (host + others)
  // Shows the people on the stage (the server's, space.stage), each with their
  // avatar until they turn their own camera on
  const allVideoParticipants = useMemo((): VideoParticipant[] => {
    const result: VideoParticipant[] = [];

    if (isHostLocal) {
      // Host view: add self first, then participants in panel
      const hasParticipantsInPanel = otherParticipantsInPanel.length > 0;

      // ALWAYS add host to grid (not just when there are participants in panel)
      // This ensures consistent rendering and avoids flickering between grid/single view
      result.push({
        peerId: `host-${userId}`,
        userId,
        displayName: selfProfile?.display_name || selfProfile?.username || "You (Host)",
        avatarUrl: selfProfile?.profile_picture_url,
        stream: isVideoEnabled && localStream ? (localStream as any) : null,
        isAudioMuted,
        isVideoEnabled: isVideoEnabled && !!localStream,
        isSpeaking: speakingParticipants.get(userId) ?? false, // Show speaking indicator for local user too
        isLocal: true,
        mirror: isFrontCamera,
        // For encrypted custom avatars
        encryptionKey: selfAvatarSettings.encryptionKey,
        isUserAvatar: selfAvatarSettings.isCustomAvatar,
      });

      // Add participants in panel (they show avatars if camera is off)
      result.push(...otherParticipantsInPanel);
    } else {
      // Participant view: show host + self (if in panel)
      // Use isVideoTrackMuted state (which updates via event listeners) for reactive track state
      // This ensures the memo re-runs when the host's video track mutes/unmutes
      const hostHasActiveVideo = hostStream && hostVideoEnabled && !isVideoTrackMuted;

      // ALWAYS add host to the grid (with avatar if camera is off)
      // The Space's host (its server row), or the call's caller until it is read
      const effectiveHostUserId = hostUserId || currentCall?.callerId || "";
      // The host is another person here: their name or verified handle, never the
      // username their blob claims; "Host"
      // is the role, said while no name is known.
      const effectiveHostName = knownPeerName(hostProfile) ?? "Host";

      result.push({
        peerId: `host-${effectiveHostUserId}`,
        userId: effectiveHostUserId,
        displayName: effectiveHostName,
        avatarUrl: hostProfile?.profile_picture_url,
        stream: hostHasActiveVideo ? (hostStream as any) : null,
        isAudioMuted: false,
        isVideoEnabled: !!hostHasActiveVideo,
        isSpeaking: speakingParticipants.get(effectiveHostUserId) ?? false,
        isLocal: false,
      });

      // Self, when on the stage
      if (amOnStage) {
        // Show video if in panel AND video is enabled - participants control their own video
        const selfHasActiveVideo = isVideoEnabled && !!localStream;
        result.push({
          peerId: `self-${userId}`,
          userId,
          displayName: selfProfile?.display_name || selfProfile?.username || "You",
          avatarUrl: selfProfile?.profile_picture_url,
          stream: selfHasActiveVideo ? (localStream as any) : null,
          isAudioMuted,
          isVideoEnabled: selfHasActiveVideo,
          isSpeaking: speakingParticipants.get(userId) ?? false, // Show speaking indicator for local user too
          isLocal: true,
          mirror: isFrontCamera,
          // For encrypted custom avatars
          encryptionKey: selfAvatarSettings.encryptionKey,
          isUserAvatar: selfAvatarSettings.isCustomAvatar,
        });
      }

      // Add other participants in panel (excluding host who was added above)
      result.push(...otherParticipantsInPanel);
    }

    return result;
  }, [
    isHostLocal,
    isVideoEnabled,
    isFrontCamera,
    localStream,
    userId,
    selfProfile,
    isAudioMuted,
    otherParticipantsInPanel,
    hostStream,
    hostVideoEnabled,
    hostUserId,
    hostProfile,
    amOnStage,
    currentCall,
    isVideoTrackMuted,
    speakingParticipants,
    selfAvatarSettings,
  ]);

  // Determine if we should show unified grid (multiple videos) or single main view
  const showUnifiedGrid = allVideoParticipants.length > 1;

  // Speaking animation for single view avatar (when host is alone)
  // For host: show their own speaking state
  // For participant: show host's speaking state
  const singleViewSpeakerId = isHostLocal ? userId : hostUserId || "";
  const isSingleViewSpeaking = speakingParticipants.get(singleViewSpeakerId) ?? false;

  const singleViewSpeakingStyle = useAnimatedStyle(() => ({
    borderWidth: withSpring(isSingleViewSpeaking ? 3 : 0, {
      damping: 15,
      stiffness: 150,
    }),
    borderColor: "#34C759",
  }));

  // Handle control button press
  // Participants must be in panel to use mic/video (permissions are granted when added to panel)
  const handleMuteToggle = useCallback(() => {
    // The same hold the system's call screen meets (spaceMicrophoneHold).
    const hold = spaceMicrophoneHold({
      isHost: isHostLocal,
      onStage: amOnStage,
      moderatorMuted: amHostMuted,
    });
    if (hold === "off_stage") {
      showAlert("Not in Panel", "Ask the host to add you to the panel to speak.");
      return;
    }
    // Closing it is always this user's; opening it waits for the moderator.
    if (isAudioMuted && hold === "moderator_muted") {
      showAlert("You are muted", "A moderator muted you. Only they can lift it.");
      return;
    }
    call.toggleMute();
  }, [isHostLocal, amOnStage, amHostMuted, isAudioMuted, call]);

  const handleVideoToggle = useCallback(() => {
    // Participants must be in panel to use video
    if (!isHostLocal && !amOnStage) {
      showAlert("Not in Panel", "Ask the host to add you to the panel to share video.");
      return;
    }

    // Closing it is always this user's; opening it waits for the moderator.
    if (!isVideoEnabled && amCameraHeld) {
      showAlert(
        "Your camera is off",
        "A moderator turned your camera off. Only they can turn it back on.",
      );
      return;
    }

    // Show confirmation when ENABLING video (for everyone - host and participants)
    // This ensures users consciously choose to turn on their camera
    if (!isVideoEnabled) {
      showAlert(
        "Enable Camera",
        "Your video will be visible to all participants in this Space. Do you want to turn on your camera?",
        [
          {
            text: "Cancel",
            style: "cancel",
          },
          {
            text: "Enable",
            onPress: () => call.toggleVideo(),
          },
        ],
      );
      return;
    }

    // Disabling video - no confirmation needed
    call.toggleVideo();
  }, [isHostLocal, amOnStage, isVideoEnabled, amCameraHeld, call]);

  // Track previous render state to avoid excessive logging
  const prevRenderStateRef = useRef<string>("");
  const prevVideoCheckRef = useRef<string>("");

  // Render main video area
  // For host: show their own local stream with "You (Host)"
  // For participants: show host's remote stream with "Host" label
  const renderMainVideo = () => {
    // Debug: Log render state for host video visibility (only when state changes)
    const streamKeys = Array.from(remoteStreamsMap.keys());
    const renderStateKey = `${isHostLocal}-${hostUserId}-${!!hostStream}-${streamKeys.join(",")}`;

    if (renderStateKey !== prevRenderStateRef.current) {
      prevRenderStateRef.current = renderStateKey;
      console.log(`[AdminCallScreen] renderMainVideo STATE CHANGED:`, {
        isHostLocal,
        hostUserId,
        hasHostStream: !!hostStream,
        hostStreamId: hostStream?.id,
        remoteStreamKeys: streamKeys,
        streamMethods: hostStream
          ? {
              hasGetVideoTracks: typeof hostStream.getVideoTracks === "function",
              hasToURL: typeof hostStream.toURL === "function",
            }
          : null,
      });
    }

    const hostSelfName = selfProfile?.display_name || selfProfile?.username || "Host";

    if (isHostLocal) {
      // Host sees their own video
      const videoContent =
        isVideoCall && isVideoEnabled && localStream ? (
          <RTCView
            streamURL={(localStream as any).toURL()}
            style={styles.adminVideo}
            objectFit="cover"
            mirror={isFrontCamera}
          />
        ) : (
          // Camera off - show host's own avatar with speaking indicator
          <View style={styles.adminVideoPlaceholder}>
            <Animated.View style={[styles.avatarSpeakingWrapper, singleViewSpeakingStyle]}>
              {/* Through UserAvatar, as everywhere: a custom avatar is encrypted
                  and a bare Image of its URL draws nothing. */}
              <UserAvatar
                displayName={hostSelfName}
                avatarUrl={selfProfile?.profile_picture_url}
                userId={userId}
                size={120}
                encryptionKey={selfAvatarSettings.encryptionKey}
                isUserAvatar={selfAvatarSettings.isCustomAvatar}
              />
            </Animated.View>
          </View>
        );

      return (
        <View style={styles.adminVideoWrapper}>
          <View style={styles.adminVideoContainer}>{videoContent}</View>
          {/* Name and time below video */}
          <View style={styles.adminInfoContainer}>
            <Text style={styles.adminVideoLabel}>You (Host)</Text>
            <Text style={styles.adminVideoStatus}>{getStatusText()}</Text>
          </View>
        </View>
      );
    }

    // Participant sees the host's video
    const hostName = knownPeerName(hostProfile) ?? "Host";

    // Check if host stream has video tracks that are ready to display
    const hostVideoTracks = hostStream ? ((hostStream as any).getVideoTracks?.() ?? []) : [];

    // Check if any video track is live AND enabled
    // - readyState === "live" means track is connected
    // - enabled === true means track is not disabled by the sender
    // - muted === false means frames are actually flowing
    const hasActiveVideoTrack = hostVideoTracks.some(
      (track: any) => track.readyState === "live" && track.enabled && !track.muted,
    );

    // Also consider the track muted state we monitor with event listeners
    // If the track is muted, no frames are coming through
    const hostHasVideoTrack =
      hostVideoTracks.length > 0 && hasActiveVideoTrack && !isVideoTrackMuted;

    // Debug: Log video track evaluation with full details (only when state changes)
    const trackInfo = hostVideoTracks.map((t: any) => ({
      id: t.id,
      enabled: t.enabled,
      readyState: t.readyState,
      muted: t.muted,
    }));
    const streamURL = hostStream ? (hostStream as any).toURL?.() : null;

    // Decide what to render:
    // - hostVideoEnabled: signaling-based (instant response when host toggles camera)
    // - hostHasVideoTrack: WebRTC track-based (fallback for initial state)
    // Use both: signaling for intent, track state for actual availability
    const shouldShowVideo = isVideoCall && hostVideoEnabled && hostHasVideoTrack;

    // Only log when video check state actually changes
    const videoCheckKey = `${shouldShowVideo}-${hostVideoTracks.length}-${streamURL}-${hostVideoEnabled}-${JSON.stringify(trackInfo)}`;
    if (videoCheckKey !== prevVideoCheckRef.current) {
      prevVideoCheckRef.current = videoCheckKey;
      console.log(`[AdminCallScreen] Host video check:`, {
        hostStreamExists: !!hostStream,
        hostVideoTracksCount: hostVideoTracks.length,
        hasActiveVideoTrack,
        hostHasVideoTrack,
        hostVideoEnabled, // From signaling
        isVideoCall,
        shouldShowVideo,
        streamURL,
        trackDetails: JSON.stringify(trackInfo),
      });
    }

    const videoContent = shouldShowVideo ? (
      <View style={styles.rtcViewContainer}>
        <RTCView
          key={`host-video-${hostStream?.id || "no-stream"}-${hostVideoTracks.length}`}
          streamURL={(hostStream as any).toURL()}
          style={styles.rtcView}
          objectFit="cover"
          mirror={false}
          zOrder={1}
        />
      </View>
    ) : (
      // Camera off - show host's avatar with speaking indicator
      <View style={styles.adminVideoPlaceholder}>
        <Animated.View style={[styles.avatarSpeakingWrapper, singleViewSpeakingStyle]}>
          <UserAvatar
            displayName={hostName}
            avatarUrl={hostProfile?.profile_picture_url}
            userId={hostUserId || undefined}
            size={120}
            encryptionKey={hostAvatarSettings.encryptionKey}
            isUserAvatar={hostAvatarSettings.isCustomAvatar}
          />
        </Animated.View>
      </View>
    );

    return (
      <View style={styles.adminVideoWrapper}>
        <View style={styles.adminVideoContainer}>{videoContent}</View>
        {/* Name and time below video */}
        <View style={styles.adminInfoContainer}>
          <Text style={styles.adminVideoLabel}>{hostName} (Host)</Text>
          <Text style={styles.adminVideoStatus}>{getStatusText()}</Text>
        </View>
      </View>
    );
  };

  // Render a single participant row
  const renderParticipant = (participant: {
    id: string;
    userId: string;
    displayName: string;
    avatarUrl?: string;
    isAudioMuted: boolean;
    isVideoEnabled: boolean;
    isSelf?: boolean;
    onStage: boolean;
    /** A moderator turned this person's camera off. */
    videoHeld: boolean;
    encryptionKey?: string;
    isUserAvatar?: boolean;
  }) => (
    <TouchableOpacity
      key={participant.id}
      style={styles.participantRow}
      activeOpacity={0.8}
      disabled={!isModerator || participant.isSelf}
      onLongPress={() => handleModerate(participant.userId, participant.displayName)}
    >
      <View style={styles.participantInfo}>
        <UserAvatar
          displayName={participant.displayName}
          avatarUrl={participant.avatarUrl}
          userId={participant.userId}
          size={40}
          // Pass encryption key for custom avatars (self or other participants)
          encryptionKey={
            participant.isSelf ? selfAvatarSettings.encryptionKey : participant.encryptionKey
          }
          isUserAvatar={
            participant.isSelf ? selfAvatarSettings.isCustomAvatar : participant.isUserAvatar
          }
        />
        <View style={styles.participantNameContainer}>
          <Text style={styles.participantName} numberOfLines={1}>
            {participant.isSelf ? `${participant.displayName} (You)` : participant.displayName}
          </Text>
          <Text style={styles.participantStatus}>
            {raisedHandOrder.has(participant.userId)
              ? `✋ Hand raised (#${raisedHandOrder.get(participant.userId)})`
              : participant.videoHeld
                ? participant.isAudioMuted
                  ? "Muted · camera off"
                  : "Camera off"
                : participant.isAudioMuted
                  ? "Muted"
                  : "Active"}
          </Text>
        </View>
      </View>

      {isHostLocal && !participant.isSelf ? (
        // Host can manage participants
        <View style={styles.permissionButtons}>
          {!participant.onStage ? (
            // Participant NOT in panel: show "Add" button
            <TouchableOpacity
              style={[styles.permissionButton, styles.addButton]}
              onPress={() => {
                Keyboard.dismiss();
                handleStage(participant.userId, true);
              }}
              activeOpacity={0.7}
            >
              <IconSymbol name="plus" size={18} color="#FFFFFF" />
            </TouchableOpacity>
          ) : (
            // On the stage: their microphone and camera, then "off the stage".
            // The host can turn either OFF; turning either ON is theirs — the
            // camera is asked for (they consent), the microphone they open.
            <>
              <TouchableOpacity
                style={[
                  styles.permissionButton,
                  !participant.isAudioMuted && styles.permissionButtonGranted,
                ]}
                onPress={() => handleStageMic(participant)}
                activeOpacity={0.7}
              >
                <IconSymbol
                  name={participant.isAudioMuted ? "mic.slash.fill" : "mic.fill"}
                  size={18}
                  color="#FFFFFF"
                />
              </TouchableOpacity>
              <TouchableOpacity
                style={[
                  styles.permissionButton,
                  participant.isVideoEnabled && styles.permissionButtonGranted,
                ]}
                onPress={() => handleStageCamera(participant)}
                activeOpacity={0.7}
              >
                <IconSymbol
                  name={participant.isVideoEnabled ? "video.fill" : "video.slash.fill"}
                  size={18}
                  color="#FFFFFF"
                />
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.permissionButton, styles.removeButton]}
                onPress={() => handleStage(participant.userId, false)}
                activeOpacity={0.7}
              >
                <IconSymbol name="xmark" size={18} color="#FFFFFF" />
              </TouchableOpacity>
            </>
          )}
        </View>
      ) : (
        // Non-host participants and self see status icons (not interactive)
        // For self: icons reflect both permission state AND actual muted state
        // In panel = can control mic/video, not in panel = disabled look
        <View style={styles.permissionButtons}>
          <View
            style={[
              styles.statusIcon,
              // Self: show active (green bg) when in panel (regardless of mute state)
              // Others: show active when not muted
              participant.isSelf
                ? amOnStage && styles.statusIconActive
                : !participant.isAudioMuted && styles.statusIconActive,
              // Add disabled appearance for self not in panel
              participant.isSelf && !amOnStage && styles.statusIconDisabled,
            ]}
          >
            <IconSymbol
              name={
                participant.isSelf
                  ? // Show slash icon if not in panel OR muted
                    !amOnStage || isAudioMuted
                    ? "mic.slash.fill"
                    : "mic.fill"
                  : participant.isAudioMuted
                    ? "mic.slash.fill"
                    : "mic.fill"
              }
              size={16}
              color={
                participant.isSelf
                  ? // Green when in panel (regardless of mute state)
                    // Faded when not in panel
                    amOnStage
                    ? "#4CD964"
                    : "rgba(255,255,255,0.25)"
                  : participant.isAudioMuted
                    ? "rgba(255,255,255,0.4)"
                    : "#4CD964"
              }
            />
          </View>
          {isVideoCall && (
            <View
              style={[
                styles.statusIcon,
                // Self: show active (green bg) when in panel (regardless of video state)
                // Others: show active when video enabled
                participant.isSelf
                  ? amOnStage && styles.statusIconActive
                  : participant.isVideoEnabled && styles.statusIconActive,
                // Add disabled appearance for self not in panel
                participant.isSelf && !amOnStage && styles.statusIconDisabled,
              ]}
            >
              <IconSymbol
                name={
                  participant.isSelf
                    ? // Show slash icon if not in panel OR video disabled
                      !amOnStage || !isVideoEnabled
                      ? "video.slash.fill"
                      : "video.fill"
                    : participant.isVideoEnabled
                      ? "video.fill"
                      : "video.slash.fill"
                }
                size={16}
                color={
                  participant.isSelf
                    ? // Green when in panel (regardless of video state)
                      // Faded when not in panel
                      amOnStage
                      ? "#4CD964"
                      : "rgba(255,255,255,0.25)"
                    : participant.isVideoEnabled
                      ? "#4CD964"
                      : "rgba(255,255,255,0.4)"
                }
              />
            </View>
          )}
        </View>
      )}
    </TouchableOpacity>
  );

  // Render a simple participant card (avatar + name) for non-host view
  const renderParticipantCard = (participant: {
    id: string;
    userId: string;
    displayName: string;
    avatarUrl?: string;
    isSelf?: boolean;
    encryptionKey?: string;
    isUserAvatar?: boolean;
  }) => (
    <TouchableOpacity
      key={participant.id}
      style={styles.participantCard}
      activeOpacity={0.8}
      disabled={!isModerator || participant.isSelf}
      onLongPress={() => handleModerate(participant.userId, participant.displayName)}
    >
      <UserAvatar
        displayName={participant.displayName}
        avatarUrl={participant.avatarUrl}
        userId={participant.userId}
        size="medium"
        // Pass encryption key for custom avatars (self or other participants)
        encryptionKey={
          participant.isSelf ? selfAvatarSettings.encryptionKey : participant.encryptionKey
        }
        isUserAvatar={
          participant.isSelf ? selfAvatarSettings.isCustomAvatar : participant.isUserAvatar
        }
      />
      <Text style={styles.participantCardName} numberOfLines={1}>
        {raisedHandOrder.has(participant.userId) ? "✋ " : ""}
        {participant.isSelf ? "You" : participant.displayName}
      </Text>
    </TouchableOpacity>
  );

  // Render control button
  // For participants without permission, show disabled style
  const renderControlButton = (
    icon: string,
    onPress: () => void,
    isActive: boolean = false,
    isDestructive: boolean = false,
    isDisabled: boolean = false,
    accessibilityLabel?: string,
  ) => (
    <TouchableOpacity
      style={[
        styles.controlButton,
        isActive && styles.controlButtonActive,
        isDestructive && styles.controlButtonDestructive,
        isDisabled && styles.controlButtonDisabled,
      ]}
      onPress={onPress}
      activeOpacity={0.7}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
    >
      <IconSymbol
        name={icon as any}
        size={24}
        color={
          isDestructive
            ? "#FFFFFF"
            : isDisabled
              ? "rgba(255,255,255,0.3)"
              : isActive
                ? "#000000"
                : "#FFFFFF"
        }
      />
    </TouchableOpacity>
  );

  return (
    <View style={styles.container}>
      <View style={[styles.safeArea, { paddingTop: insets.top }]}>
        {/* Top bar */}
        <View style={styles.topBar}>
          <TouchableOpacity style={styles.minimizeButton} onPress={handleMinimize}>
            <IconSymbol name="chevron.down" size={24} color="#FFFFFF" />
          </TouchableOpacity>
          {/* The group's name — one title. A group named "Space" showed "Space"
              twice over a fixed "Space" label; LIVE on the right says what it is. */}
          <View style={styles.topBarCenterAbsolute}>
            <Text style={styles.topBarTitle} numberOfLines={1}>
              {groupName || "Space"}
            </Text>
          </View>
          {/* Combined LIVE badge + participant count */}
          <View style={styles.combinedBadge}>
            <View style={styles.liveBadgeConnected}>
              <Text style={styles.liveTextSmall}>LIVE</Text>
            </View>
            <View style={styles.participantCountConnected}>
              <IconSymbol name="person.2.fill" size={14} color="#FFFFFF" />
              <Text style={styles.participantCountText}>{participants.length + 1}</Text>
            </View>
          </View>
        </View>

        {/* Video Area - hide when keyboard is open to show search results */}
        {!isKeyboardVisible &&
          (isVideoCall && showUnifiedGrid ? (
            <View style={styles.unifiedVideoSection}>
              <View style={styles.unifiedVideoContainer}>
                <VideoGrid
                  participants={allVideoParticipants}
                  showNames={true}
                  style={styles.unifiedVideoGrid}
                  containerHeight={SCREEN_WIDTH * 0.75}
                  containerWidth={SCREEN_WIDTH - 32}
                />
              </View>
              {/* Status info below grid */}
              <View style={styles.adminInfoContainer}>
                <Text style={styles.adminVideoStatus}>{getStatusText()}</Text>
              </View>
            </View>
          ) : (
            <>
              {/* Main video - single person view */}
              {renderMainVideo()}
            </>
          ))}

        {/* Participants section */}
        <View style={styles.participantsSection}>
          <Text style={styles.sectionTitle}>Participants ({participants.length})</Text>
          {/* Keyboard dismiss button - above search */}
          {isKeyboardVisible && (
            <TouchableOpacity
              onPress={() => Keyboard.dismiss()}
              style={styles.keyboardDismissButton}
              activeOpacity={0.7}
            >
              <Text style={styles.keyboardDismissText}>Close</Text>
              <IconSymbol name="chevron.down" size={16} color="#FFFFFF" />
            </TouchableOpacity>
          )}
          {/* Search input for host */}
          {isHostLocal && participants.length > 0 && (
            <View style={styles.searchContainer}>
              <IconSymbol name="magnifyingglass" size={16} color="rgba(255,255,255,0.5)" />
              <PrivateTextInput
                style={styles.searchInput}
                placeholder="Search..."
                placeholderTextColor="rgba(255,255,255,0.4)"
                value={searchQuery}
                onChangeText={setSearchQuery}
                autoCapitalize="none"
                noSuggestions
              />
              {searchQuery.length > 0 && (
                <TouchableOpacity onPress={() => setSearchQuery("")} hitSlop={8}>
                  <IconSymbol name="xmark.circle.fill" size={18} color="rgba(255,255,255,0.5)" />
                </TouchableOpacity>
              )}
            </View>
          )}
          {participants.length === 0 ? (
            <View style={styles.emptyParticipants}>
              <Text style={styles.emptyText}>Waiting for participants to join...</Text>
            </View>
          ) : isHostLocal ? (
            // Host view: full list with permission controls (paginated)
            <FlatList
              data={filteredParticipants.slice(0, visibleCount)}
              keyExtractor={item => item.id}
              renderItem={({ item }) => renderParticipant(item)}
              style={styles.participantsList}
              showsVerticalScrollIndicator={true}
              contentContainerStyle={[
                styles.participantsListContent,
                isKeyboardVisible && { paddingBottom: 320 },
              ]}
              keyboardShouldPersistTaps="always"
              onEndReached={() => {
                if (visibleCount < filteredParticipants.length && !isLoadingMore) {
                  setIsLoadingMore(true);
                  setTimeout(() => {
                    setVisibleCount(prev =>
                      Math.min(prev + PARTICIPANTS_PAGE_SIZE, filteredParticipants.length),
                    );
                    setIsLoadingMore(false);
                  }, 100);
                }
              }}
              onEndReachedThreshold={0.5}
              ListFooterComponent={
                visibleCount < filteredParticipants.length ? (
                  <View style={styles.loadingMore}>
                    <Spinner size={20} tone="muted" />
                    <Text style={styles.loadingMoreText}>
                      Loading... ({visibleCount}/{filteredParticipants.length})
                    </Text>
                  </View>
                ) : null
              }
              initialNumToRender={PARTICIPANTS_PAGE_SIZE}
              maxToRenderPerBatch={PARTICIPANTS_PAGE_SIZE}
              windowSize={5}
              ItemSeparatorComponent={() => <View style={styles.participantSeparator} />}
            />
          ) : (
            // Non-host view: simple cards with avatar and name
            <ScrollView
              showsVerticalScrollIndicator={false}
              contentContainerStyle={styles.participantCardsContainer}
            >
              {participants.map(renderParticipantCard)}
            </ScrollView>
          )}
        </View>
      </View>

      {/* Likes rising up the screen */}
      <FloatingReactions userId={userId} callId={currentCall?.callId} />

      {/* Floating Controls */}
      {/* Participants can only use mic/video when in panel */}
      <View
        style={[
          styles.controlsContainer,
          // Clear the Android 3-button navigation bar (see CallScreen).
          { paddingBottom: Platform.OS === "ios" ? 34 : Math.max(24, insets.bottom + 12) },
        ]}
      >
        <BlurView intensity={50} tint="dark" style={styles.controlsBlur}>
          <View style={styles.controlsRow}>
            {renderControlButton(
              isAudioMuted || (!isHostLocal && !amOnStage) ? "mic.slash.fill" : "mic.fill",
              handleMuteToggle,
              isAudioMuted || (!isHostLocal && !amOnStage),
              false,
              !isHostLocal && !amOnStage,
            )}
            {isVideoCall &&
              renderControlButton(
                !isVideoEnabled || (!isHostLocal && !amOnStage) ? "video.slash.fill" : "video.fill",
                handleVideoToggle,
                !isVideoEnabled || (!isHostLocal && !amOnStage),
                false,
                !isHostLocal && !amOnStage,
              )}
            {/* Flip front/back: only while this user's own camera is on */}
            {isVideoCall &&
              isVideoEnabled &&
              (isHostLocal || amOnStage) &&
              renderControlButton(
                "arrow.triangle.2.circlepath.camera.fill",
                call.switchCamera,
                false,
                false,
                false,
                SWITCH_CAMERA_LABEL,
              )}
            {/* Speaker button - highlight when deviating from default (video=speaker, voice=earpiece) */}
            {renderControlButton(
              isSpeakerOn ? "speaker.wave.3.fill" : "speaker.slash.fill",
              call.toggleSpeaker,
              isVideoCall ? !isSpeakerOn : isSpeakerOn,
            )}
            {/* Raise / lower a hand — for anyone not on the panel to ask to speak */}
            {!isHostLocal &&
              !amOnStage &&
              renderControlButton("hand.raised", handleHandToggle, myHandRaised)}
            {/* A like — everyone in the Space sees it rise */}
            {renderControlButton("heart.fill", handleLike)}
            {renderControlButton("phone.down.fill", handleEndCall, false, true)}
          </View>
        </BlurView>
      </View>
    </View>
  );
}

// =============================================================================
// Styles
// =============================================================================

function createStyles(theme: any) {
  return StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: "#1a1a2e",
    },
    safeArea: {
      flex: 1,
    },

    // Top bar
    topBar: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      paddingHorizontal: 16,
      paddingVertical: 12,
    },
    minimizeButton: {
      width: 40,
      height: 40,
      borderRadius: 20,
      backgroundColor: "rgba(255,255,255,0.15)",
      justifyContent: "center",
      alignItems: "center",
    },
    topBarCenterAbsolute: {
      position: "absolute",
      left: 0,
      right: 0,
      alignItems: "center",
      pointerEvents: "none",
    },
    topBarTitle: {
      color: "#FFFFFF",
      fontSize: 17,
      fontWeight: "600",
      maxWidth: SCREEN_WIDTH * 0.5,
    },
    combinedBadge: {
      flexDirection: "row",
      alignItems: "stretch",
    },
    liveBadgeConnected: {
      flexDirection: "row",
      alignItems: "center",
      backgroundColor: "rgba(255, 59, 48, 0.9)",
      paddingHorizontal: 8,
      paddingVertical: 6,
      borderTopLeftRadius: 14,
      borderBottomLeftRadius: 14,
    },
    liveTextSmall: {
      color: "#FFFFFF",
      fontSize: 10,
      fontWeight: "700",
      letterSpacing: 0.5,
    },
    participantCountConnected: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      backgroundColor: "rgba(255,255,255,0.15)",
      paddingHorizontal: 10,
      paddingVertical: 6,
      borderTopRightRadius: 14,
      borderBottomRightRadius: 14,
    },
    participantCountText: {
      color: "#FFFFFF",
      fontSize: 13,
      fontWeight: "600",
    },

    // Admin video
    adminVideoWrapper: {
      marginHorizontal: 16,
      marginTop: 8,
    },
    adminVideoContainer: {
      height: SCREEN_WIDTH * 0.75, // Same height as unified grid
      borderRadius: 16,
      overflow: "hidden",
      backgroundColor: "#0e0e23",
    },
    adminInfoContainer: {
      paddingHorizontal: 4,
      paddingVertical: 10,
      alignItems: "center",
    },
    adminVideo: {
      flex: 1,
      width: "100%",
      height: "100%",
    },
    rtcViewContainer: {
      flex: 1,
      width: "100%",
      height: "100%",
      backgroundColor: "#0e0e23",
    },
    rtcView: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      backgroundColor: "#0e0e23",
    },
    adminVideoPlaceholder: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
    },
    avatarSpeakingWrapper: {
      borderRadius: 64,
      overflow: "hidden",
    },
    adminVideoLabel: {
      color: "#FFFFFF",
      fontSize: 15,
      fontWeight: "600",
    },
    adminVideoStatus: {
      color: "rgba(255,255,255,0.7)",
      fontSize: 13,
    },

    // Unified video grid section (when multiple participants have video)
    unifiedVideoSection: {
      marginHorizontal: 16,
      marginTop: 8,
    },
    unifiedVideoContainer: {
      height: SCREEN_WIDTH * 0.75,
      borderRadius: 16,
      overflow: "hidden",
      backgroundColor: "#0e0e23",
    },
    unifiedVideoGrid: {
      flex: 1,
    },

    // Participants section
    participantsSection: {
      flex: 1,
      marginTop: 12,
      paddingHorizontal: 16,
    },
    sectionTitle: {
      color: "rgba(255,255,255,0.6)",
      fontSize: 13,
      fontWeight: "600",
      textTransform: "uppercase",
      letterSpacing: 0.5,
      marginBottom: 10,
    },
    searchContainer: {
      flexDirection: "row",
      alignItems: "center",
      backgroundColor: "rgba(255,255,255,0.1)",
      borderRadius: 12,
      paddingHorizontal: 12,
      paddingVertical: 10,
      marginBottom: 12,
      gap: 8,
    },
    searchInput: {
      flex: 1,
      color: "#FFFFFF",
      fontSize: 15,
      padding: 0,
    },
    keyboardDismissButton: {
      flexDirection: "row",
      alignItems: "center",
      alignSelf: "flex-end",
      gap: 4,
      paddingHorizontal: 12,
      paddingVertical: 6,
      backgroundColor: "rgba(255,255,255,0.15)",
      borderRadius: 16,
      marginBottom: 8,
    },
    keyboardDismissText: {
      color: "#FFFFFF",
      fontSize: 14,
      fontWeight: "500",
    },
    participantsList: {
      flex: 1,
    },
    participantsListContent: {
      paddingBottom: 120, // Extra space to scroll behind controls
      paddingRight: 12,
    },
    emptyParticipants: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
    },
    emptyText: {
      color: "rgba(255,255,255,0.4)",
      fontSize: 15,
    },
    loadingMore: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      paddingVertical: 16,
      gap: 8,
    },
    loadingMoreText: {
      color: "rgba(255,255,255,0.5)",
      fontSize: 13,
    },

    // Participant row
    participantRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      paddingVertical: 10,
    },
    participantSeparator: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: "rgba(255,255,255,0.08)",
    },
    participantInfo: {
      flexDirection: "row",
      alignItems: "center",
      flex: 1,
      marginRight: 12,
    },
    participantAvatar: {
      width: 40,
      height: 40,
      borderRadius: 20,
    },
    participantAvatarPlaceholder: {
      width: 40,
      height: 40,
      borderRadius: 20,
      backgroundColor: "rgba(255,255,255,0.15)",
      justifyContent: "center",
      alignItems: "center",
    },
    participantAvatarText: {
      color: "#FFFFFF",
      fontSize: 16,
      fontWeight: "600",
    },
    participantNameContainer: {
      marginLeft: 12,
      flex: 1,
    },
    participantName: {
      color: "#FFFFFF",
      fontSize: 15,
      fontWeight: "500",
    },
    participantStatus: {
      color: "rgba(255,255,255,0.5)",
      fontSize: 12,
      marginTop: 2,
    },

    // Participant cards (for non-host view)
    participantCardsContainer: {
      flexDirection: "row",
      flexWrap: "wrap",
      gap: 16,
      justifyContent: "center",
      paddingVertical: 8,
    },
    participantCard: {
      alignItems: "center",
      width: 70,
    },
    participantCardAvatar: {
      width: 56,
      height: 56,
      borderRadius: 28,
    },
    participantCardAvatarPlaceholder: {
      width: 56,
      height: 56,
      borderRadius: 28,
      backgroundColor: "rgba(255,255,255,0.15)",
      justifyContent: "center",
      alignItems: "center",
    },
    participantCardAvatarText: {
      color: "#FFFFFF",
      fontSize: 22,
      fontWeight: "600",
    },
    participantCardName: {
      color: "#FFFFFF",
      fontSize: 12,
      fontWeight: "500",
      marginTop: 6,
      textAlign: "center",
    },

    // Permission buttons
    permissionButtons: {
      flexDirection: "row",
      gap: 8,
    },
    permissionButton: {
      width: 38,
      height: 38,
      borderRadius: 19,
      backgroundColor: "rgba(255,255,255,0.1)",
      justifyContent: "center",
      alignItems: "center",
    },
    permissionButtonGranted: {
      backgroundColor: "#007AFF",
    },
    addButton: {
      backgroundColor: "#34C759", // Green for add
    },
    removeButton: {
      backgroundColor: "#FF3B30", // Red for remove
    },
    statusIcon: {
      width: 32,
      height: 32,
      borderRadius: 16,
      backgroundColor: "rgba(255,255,255,0.08)",
      justifyContent: "center",
      alignItems: "center",
    },
    statusIconActive: {
      backgroundColor: "rgba(76, 217, 100, 0.15)",
    },
    statusIconDisabled: {
      backgroundColor: "rgba(255,255,255,0.04)",
      opacity: 0.5,
    },

    // Floating Controls - liquid glass
    controlsContainer: {
      position: "absolute",
      bottom: 0,
      left: 0,
      right: 0,
      // paddingBottom applied inline (needs safe-area insets).
      paddingHorizontal: 16,
    },
    controlsBlur: {
      borderRadius: 16,
      overflow: "hidden",
    },
    // All on one line, up to six (mic, camera, speaker, hand, like, end):
    // evenly spread at 48 px they fit a 320 px phone; the old 56 px + 20 px
    // gaps cut the last ones off.
    controlsRow: {
      flexDirection: "row",
      justifyContent: "space-evenly",
      alignItems: "center",
      paddingVertical: 14,
      paddingHorizontal: 8,
    },
    controlButton: {
      width: 48,
      height: 48,
      borderRadius: 24,
      backgroundColor: "rgba(255,255,255,0.15)",
      justifyContent: "center",
      alignItems: "center",
    },
    controlButtonActive: {
      backgroundColor: "#FFFFFF",
    },
    controlButtonDestructive: {
      backgroundColor: "#FF3B30",
    },
    controlButtonDisabled: {
      backgroundColor: "rgba(255,255,255,0.08)",
      opacity: 0.6,
    },
  });
}
