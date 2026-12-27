/**
 * Call Screen Route
 * Full-screen call interface for active voice/video calls
 * NOTE: Requires development build (not available in Expo Go)
 */

import { Stack, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useCallback, useEffect, useState, useRef, lazy, Suspense } from "react";
import { View, StyleSheet, Text, TouchableOpacity } from "react-native";
import { Spinner } from "@/ui/motion";
import { useAuthUser } from "@/shared/hooks";
import { callTag } from "@/infrastructure/logger/callTag";
import Constants from "expo-constants";
// Import call store directly - zustand doesn't require native modules
import { useCallStore, type CallStore } from "@/calling/state/callStore";
import { useCallManager, useCallManagerInitFailure } from "@/calling/hooks/useCallManager";
import { formatUserError, humanizeCallError } from "@/shared/errorMessages";
import { useProfile } from "@/presentation/hooks/useProfile";
import { useLiveSpace } from "@/presentation/hooks/useSpaces";
import { getCaller, getCallee } from "@/calling/types/CallTypes";

// Check if running in Expo Go
const isExpoGo = Constants.appOwnership === "expo";

// Lazy load CallScreen and AdminCallScreen to prevent crash in Expo Go
const LazyCallScreen = lazy(() =>
  import("@/calling/components/CallScreen").then(mod => ({
    default: mod.CallScreen,
  })),
);

const LazyAdminCallScreen = lazy(() =>
  import("@/calling/components/AdminCallScreen").then(mod => ({
    default: mod.AdminCallScreen,
  })),
);

export default function CallRoute() {
  const router = useGuardedRouter();
  const params = useLocalSearchParams() as {
    id: string;
    /** The live call's conversation, apart from the route key (none for a ring over doors). */
    conversationId?: string;
    calleeId?: string;
    callType?: string;
    isIncoming?: string;
    rejoin?: string;
    callId?: string;
  };
  const { userId } = useAuthUser();

  // Get call state from store (zustand doesn't need lazy loading)
  const currentCall = useCallStore(state => state.currentCall);
  const callState = useCallStore(state => state.callState);
  const isCallHost = useCallStore(state => state.isCallHost);
  // The group's live Space, from the local DB (the server's rows) — what a
  // rejoin joins, and who hosts it.
  const live = useLiveSpace(params.rejoin === "true" ? params.id : null);
  const setCallSurfaceMounted = useCallStore((state: CallStore) => state.setCallSurfaceMounted);

  // Get current user profile for rejoin
  const { profile: currentUserProfile } = useProfile({ userId: userId || "" });

  // The call surface reports whether it is on screen, and the mini player is
  // derived from that (selectShouldShowMiniPlayer). Before this, the mini player
  // read `isMinimized` — a flag only the minimise button and the hardware back
  // handler ever raised — so every other way of losing this route left a live
  // call with no UI, no way back to it and no way to end it. A list of exits can
  // always be one exit short; "the surface is not mounted" cannot.
  //
  // The route, not the lazy CallScreen inside it: while Suspense shows its
  // spinner the call IS on screen and reachable, so the route boundary is the
  // honest one. FOCUS, not mount: a chat pushed over this route (a notification
  // tap during a call) keeps it mounted underneath, and "mounted" told the app
  // lock the call still covered an app that was in plain view — and kept the
  // mini player away from a call that had left the screen. This reports
  // presence, not call identity.
  useFocusEffect(
    useCallback(() => {
      setCallSurfaceMounted(true);
      return () => setCallSurfaceMounted(false);
    }, [setCallSurfaceMounted]),
  );

  // Track if we've ever seen an active call state
  // This prevents closing immediately when callState is IDLE on first render
  const hasBeenActiveRef = useRef(false);

  // Update ref when call becomes active
  useEffect(() => {
    if (callState !== "IDLE" && callState !== "ENDED") {
      hasBeenActiveRef.current = true;
    }
  }, [callState]);

  // Local state for callee info
  const [calleeInfo, setCalleeInfo] = useState<{
    name: string;
    avatar?: string;
  } | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  // Return the user to wherever the call started from: dialled from a chat, you
  // land back in that chat. When there is nothing to pop — the app was launched
  // BY the call itself (answered from the lock screen / a cold VoIP push), so no
  // prior screen exists — fall back to the tabs.
  //
  // This was briefly an unconditional replace("/(tabs)") while the black-screen
  // bug was believed to be a frozen tabs screen that back() revealed. The
  // actual cause was the biometric lock screen presenting as a native Modal
  // mid-scene-transition (see BiometricLockScreen), so changing the destination
  // was never load-bearing — it only cost the user their place in the app.
  const handleClose = useCallback(() => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace("/(tabs)");
    }
  }, [router]);

  // If running in Expo Go, show a message and redirect
  useEffect(() => {
    if (isExpoGo) {
      const timeout = setTimeout(handleClose, 2000);
      return () => clearTimeout(timeout);
    }
  }, [handleClose]);

  // Track if rejoin has been attempted
  const rejoinAttemptedRef = useRef(false);

  // The manager seated for this account. Null is a state of its own: the account
  // is not serving yet (GlobalCallOverlay seats the manager once it does), and
  // the rejoin below waits for it instead of building a manager of its own.
  const manager = useCallManager(userId || "");
  // Why there is no manager, when it is a failure and not just "not yet": the
  // overlay's initialize ended in an error. Shown below instead of waiting on a
  // manager that will not come.
  const managerFailure = useCallManagerInitFailure(userId || "");
  // The rejoin's own join of an initialize that was abandoned under it.
  const [rejoinAbandoned, setRejoinAbandoned] = useState<Error | null>(null);

  // Handle rejoin: join the SFU room for an active group call
  useEffect(() => {
    if (isExpoGo || params.rejoin !== "true" || !params.callId || !userId) return;
    if (callState !== "IDLE") return; // Already in a call
    if (!live.loaded) return; // The local read has not answered yet
    if (rejoinAttemptedRef.current) return; // Already attempted
    // Not live here (ended, or another Space is live now): nothing to join.
    if (!live.space || live.space.space_id !== params.callId) {
      rejoinAttemptedRef.current = true;
      handleClose();
      return;
    }
    const space = live.space;
    if (!manager) return; // Not seated yet: this effect runs again when it is

    const handleRejoin = async () => {
      rejoinAttemptedRef.current = true;
      try {
        console.log("[CallRoute] Rejoining group call:", callTag(space.space_id));

        // The seated manager is the overlay's. Seated but not ready yet means its
        // initialize is in flight: this joins it, it does not start a second.
        if (!manager.isReady()) {
          await manager.initialize();
          // A run this joined can end abandoned (the account was torn down while
          // it subscribed) and resolve with the manager not ready.
          if (!manager.isReady()) {
            rejoinAttemptedRef.current = false; // A manager seated later is tried again
            setRejoinAbandoned(new Error("The call system was torn down while it was starting"));
            return;
          }
        }
        setRejoinAbandoned(null);

        // Update user config with latest profile info
        manager.updateUserConfig({
          displayName: currentUserProfile?.display_name || currentUserProfile?.username,
          avatarUrl: currentUserProfile?.profile_picture_url,
        });

        // Take a seat and join the room. A refusal (full, removed, ended)
        // surfaces as call:error with its reason and ends the call.
        await manager.joinGroupCallById(space.space_id, params.id, space.host_user_id);
      } catch (error) {
        console.error("[CallRoute] Failed to rejoin call:", error);
        rejoinAttemptedRef.current = false; // Allow retry on error
      }
    };

    handleRejoin();
  }, [
    params.rejoin,
    params.callId,
    params.id,
    userId,
    manager,
    currentUserProfile,
    callState,
    live,
    handleClose,
  ]);

  // Resolve the OTHER party's display info (name + avatar) directly from
  // the unified participants Map. CallManager.resolveUserProfile populates
  // both caller AND callee at call construction time — no per-screen
  // lookup, no URL-param fallback chain, no N+1.
  useEffect(() => {
    if (isExpoGo) {
      setIsLoading(false);
      return;
    }
    if (!currentCall) {
      // Route mounted before CallManager populated currentCall (cold-boot
      // race on signaling-driven incoming). Wait for it.
      setIsLoading(false);
      return;
    }
    const otherParty =
      currentCall.direction === "OUTGOING" ? getCallee(currentCall) : getCaller(currentCall);
    setCalleeInfo({
      name: otherParty?.displayName || "Unknown",
      avatar: otherParty?.avatarUrl,
    });
    setIsLoading(false);
  }, [currentCall]);

  // Check if call ended and navigate back
  // Only close if we've been in an active state before (prevents immediate close on mount)
  useEffect(() => {
    if (!isExpoGo && hasBeenActiveRef.current && callState === "ENDED") {
      // Defer the close so a back-to-back call (callState ENDED→RINGING on this
      // same reused screen) cancels it via this effect's cleanup before it fires.
      const timeout = setTimeout(handleClose, 1500);
      return () => clearTimeout(timeout);
    }
  }, [callState, handleClose]);

  // Show message for Expo Go users
  if (isExpoGo) {
    return (
      <View style={styles.loadingContainer}>
        <Stack.Screen options={{ headerShown: false }} />
        <Text style={styles.errorTitle}>Development Build Required</Text>
        <Text style={styles.errorText}>Voice and video calls require a development build.</Text>
        <Text style={styles.errorText}>Redirecting back...</Text>
        <TouchableOpacity style={styles.backButton} onPress={handleClose}>
          <Text style={styles.backButtonText}>Go Back</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const rejoinFailure = managerFailure ?? rejoinAbandoned;
  if (params.rejoin === "true" && rejoinFailure && !manager?.isReady()) {
    return (
      <View style={styles.loadingContainer}>
        <Stack.Screen options={{ headerShown: false }} />
        <Text style={styles.errorTitle}>Can't join the Space</Text>
        <Text style={styles.errorText}>
          {formatUserError(humanizeCallError(rejoinFailure, "CALL-005"))}
        </Text>
        <TouchableOpacity style={styles.backButton} onPress={handleClose}>
          <Text style={styles.backButtonText}>Go Back</Text>
        </TouchableOpacity>
      </View>
    );
  }

  // Show loading while getting callee info
  if (isLoading || !userId) {
    return (
      <View style={styles.loadingContainer}>
        <Stack.Screen options={{ headerShown: false }} />
        <Spinner size={36} tone="brand" />
        <Text style={styles.loadingText}>Connecting...</Text>
      </View>
    );
  }

  // The local store (currentCall) is the SOURCE OF TRUTH for the live call;
  // params are a COLD-BOOT fallback only. /call/[id] is keyed on conversationId,
  // so two consecutive calls to the same person REUSE this route instance with
  // the FIRST call's params frozen in place (proven via diag: paramCallId was the
  // 1st call while currentCallId was the live 2nd call). Reading params first
  // therefore rendered the 1st call's screen for the 2nd call. currentCall always
  // reflects the live call, so derive identity from it first; params fill in only
  // during the brief cold-open window before the store populates.
  const otherPartyId = currentCall
    ? currentCall.direction === "INCOMING"
      ? currentCall.callerId
      : currentCall.calleeId
    : undefined;
  const callType = (currentCall?.callType || params.callType || "AUDIO") as any;
  const isIncoming = currentCall
    ? currentCall.direction === "INCOMING"
    : params.isIncoming === "true";
  // The route's key is the call for a live call (GlobalCallOverlay), and the conversation for
  // a call started from a chat or a Space rejoined: a navigation that names the conversation
  // apart (`conversationId`, empty for a ring over doors) is read by it, never by the key.
  const conversationId = currentCall?.conversationId || (params.conversationId ?? params.id) || "";
  const calleeId = otherPartyId || params.calleeId || currentCall?.callerId;
  const isGroupCall = callType === "GROUP_AUDIO" || callType === "GROUP_VIDEO";

  return (
    <>
      <Stack.Screen
        options={{
          headerShown: false,
          // "card" (normal stack push), NOT "fullScreenModal": the native
          // full-screen modal fails to dismiss cleanly when the app foregrounds
          // from a LOCKED device on call-end, leaving a black screen that needs a
          // force-kill (iOS-only). MUST match the same option declared
          // for name="call/[id]" in src/app/_layout.tsx — a mismatch between the
          // two makes expo-router loop ("Maximum update depth exceeded").
          presentation: "card",
          // No transition: a slide_from_bottom reveals the app screen
          // behind/below the call surface for the whole animation — a real content
          // exposure on an answer from a locked device, where the app-lock is
          // deliberately suppressed while a call covers the app. Appearing instantly
          // closes that window. MUST match the declaration in src/app/_layout.tsx.
          animation: "none",
          gestureEnabled: false,
        }}
      />
      <Suspense
        fallback={
          <View style={styles.loadingContainer}>
            <Spinner size={36} tone="brand" />
            <Text style={styles.loadingText}>Loading call screen...</Text>
          </View>
        }
      >
        {isGroupCall ? (
          // All group calls show AdminCallScreen, but only host has admin controls
          <LazyAdminCallScreen
            userId={userId}
            conversationId={conversationId}
            callType={callType}
            onClose={handleClose}
            isHost={isCallHost}
          />
        ) : (
          // 1:1 calls use the regular CallScreen
          <LazyCallScreen
            userId={userId}
            conversationId={conversationId}
            calleeId={calleeId}
            calleeName={calleeInfo?.name || "Unknown"}
            calleeAvatar={calleeInfo?.avatar}
            callType={callType}
            isIncoming={isIncoming}
            onClose={handleClose}
          />
        )}
      </Suspense>
    </>
  );
}

const styles = StyleSheet.create({
  loadingContainer: {
    flex: 1,
    backgroundColor: "#1a1a2e",
    justifyContent: "center",
    alignItems: "center",
    padding: 24,
  },
  loadingText: {
    color: "#FFFFFF",
    fontSize: 16,
    marginTop: 16,
  },
  errorTitle: {
    color: "#FFFFFF",
    fontSize: 24,
    fontWeight: "600",
    marginBottom: 16,
    textAlign: "center",
  },
  errorText: {
    color: "rgba(255,255,255,0.7)",
    fontSize: 16,
    marginBottom: 8,
    textAlign: "center",
  },
  backButton: {
    marginTop: 24,
    paddingHorizontal: 32,
    paddingVertical: 14,
    backgroundColor: "#007AFF",
    borderRadius: 12,
  },
  backButtonText: {
    color: "#FFFFFF",
    fontSize: 16,
    fontWeight: "600",
  },
});
