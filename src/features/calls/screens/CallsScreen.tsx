/**
 * CallsScreen
 * Main screen for call history
 */

import React, { useMemo, useCallback, useState, useEffect, useRef } from "react";
import {
  View,
  Text,
  Platform,
  ScrollView,
  TouchableOpacity,
  Pressable,
  // ActionSheetIOS is an IMPERATIVE API called inside an
  // `if (Platform.OS === "ios")` branch that
  // has an explicit Android path in its `else`, not an iOS-only COMPONENT rendered
  // unconditionally. The rule targets the latter and cannot see the guard. Splitting
  // this screen into .ios/.android would duplicate 400+ lines for one action sheet
  // — worse, not better.
  // eslint-disable-next-line react-native/split-platform-components
  ActionSheetIOS,
  DeviceEventEmitter,
} from "react-native";
import { showAlert } from "@/shared/alert";
import * as Haptics from "expo-haptics";
import { LinearGradient } from "expo-linear-gradient";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useTheme } from "@/ui/theme";
import { useLocationContext } from "@/contexts/LocationContext";
import { formatChatTimestamp, formatTime } from "@/shared/formatters/time";
import { NetworkStatusDrawer } from "@/features/chats/components/NetworkStatusDrawer";
import { useNetworkDrawer } from "@/features/chats/hooks/useNetworkDrawer";
import { GlassHeader, UserAvatar, FloatingSearchBar, SearchNoResults } from "@/ui";
import { PrivacyShield } from "@/features/touchReveal";
import { useTierBadgeColors } from "@/features/subscription";
import { type PrivateTextInputRef } from "@/ui/PrivateTextInput";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useFocusEffect } from "expo-router";
import { useAuthUser } from "@/shared/hooks";
import { useRefreshOnFocus } from "@/shared/hooks/useRefreshOnFocus";
import { markMissedCallsSeen } from "@/calling/services/CallHistoryService";
import { isAppCovered, subscribeAppCover } from "@/features/auth/appLock/appLockVisibility";
import {
  currentLockAppState,
  subscribeLockAppState,
} from "@/features/auth/appLock/lockAppStateSource";
import { watchMissedCallsSeenWhilePresent } from "../missedCallsSeenWhilePresent";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { useCallHistory } from "../hooks/useCallHistory";
import { createStyles } from "./CallsScreen.styles";
import { callMetaLabel, toCallEntry, type CallEntry } from "../callEntry";
import {
  CALL_HISTORY_DELETE_ALL_NOTE,
  CALL_HISTORY_NOTE_LEAD,
  CALL_HISTORY_NOTE_REST,
} from "../callHistoryNote";
import { startOneToOneCall } from "../startOneToOneCall";

function formatTimestamp(date: Date): string {
  return formatChatTimestamp(date, { nowLabel: "Just now" });
}

function isSameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

export default function CallsScreen() {
  const router = useGuardedRouter();
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const { locationText } = useLocationContext();
  const { isNetworkDrawerVisible, openNetworkDrawer, closeNetworkDrawer } = useNetworkDrawer();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const { userId } = useAuthUser(); // ensure authenticated
  const { calls: callHistory, refresh: refreshCalls, deleteCall, deleteAll } = useCallHistory();
  const [searchQuery, setSearchQuery] = useState("");
  const [searchVisible, setSearchVisible] = useState(false);
  const searchRef = useRef<PrivateTextInputRef>(null);

  // Refresh on tab focus
  useRefreshOnFocus(refreshCalls, 5000);

  // Opening the Calls tab clears the tab's red-dot badge: mark all unseen
  // missed incoming calls as seen on THIS device (emits call_history_changed,
  // which useMissedCallsUnseen re-reads → dot disappears) — and, through the
  // mark, on the account's other devices (`calls.seen`). Only while the person
  // can see the tab: the app in front and unlocked, never on focus alone (a
  // pocketed phone left on Calls must not clear a call nobody saw, everywhere);
  // when they come back to it, it marks then (`missedCallsSeenWhilePresent.ts`).
  // `focusInfra` is in the effect's deps so it re-runs when the infra arrives or goes.
  const focusInfra = useInfra();
  useFocusEffect(
    useCallback(() => {
      if (!userId) return;
      return watchMissedCallsSeenWhilePresent({
        appState: currentLockAppState,
        covered: isAppCovered,
        subscribeAppState: subscribeLockAppState,
        subscribeCover: subscribeAppCover,
        subscribeHistoryChanged: focusInfra
          ? cb => focusInfra.emitter.on("call_history_changed", cb)
          : undefined,
        mark: () => void markMissedCallsSeen(userId),
      });
    }, [userId, focusInfra]),
  );

  // Listen for FAB events
  useEffect(() => {
    const deleteAllSub = DeviceEventEmitter.addListener("calls:deleteAll", () => {
      showAlert(
        "Delete All Calls",
        `Are you sure you want to delete all call history? ${CALL_HISTORY_DELETE_ALL_NOTE}`,
        [
          { text: "Cancel", style: "cancel" },
          { text: "Delete All", style: "destructive", onPress: () => deleteAll() },
        ],
      );
    });
    const searchSub = DeviceEventEmitter.addListener("calls:search", () => {
      setSearchVisible(prev => {
        if (prev) {
          setSearchQuery("");
          searchRef.current?.blur();
        } else {
          setTimeout(() => searchRef.current?.focus(), 150);
        }
        return !prev;
      });
    });
    return () => {
      deleteAllSub.remove();
      searchSub.remove();
    };
  }, [deleteAll]);

  // Map call history to CallEntry for rendering
  const calls: CallEntry[] = useMemo(() => callHistory.map(toCallEntry), [callHistory]);

  // Server-authoritative paid tier (Premium/VIP) badge for each direct-call peer —
  // a paid tier a device never synced locally would otherwise show no badge, while
  // CallHistoryService only resolves NFT-granted colours.
  const callPeerIds = useMemo(
    () =>
      calls
        .filter(c => !c.isGroup)
        .map(c => c.user.id)
        .filter(Boolean),
    [calls],
  );
  const tierColors = useTierBadgeColors(callPeerIds);

  const filteredCalls = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return calls;
    return calls.filter(c => {
      const name = c.isGroup ? c.groupName : c.user.displayName;
      return name?.toLowerCase().includes(q);
    });
  }, [calls, searchQuery]);

  const handleDeleteCall = useCallback(
    (logId: string) => {
      deleteCall(logId);
    },
    [deleteCall],
  );

  // One start at a time from this screen: a second tap while the first is being placed is
  // the same tap (the manager's single flight keeps the call one; this keeps the alert one).
  const startingRef = useRef(false);
  const handleCallBack = useCallback(
    async (call: CallEntry, type: "AUDIO" | "VIDEO") => {
      // A Space or a group call is not called back; no path leads here for one,
      // and this says so rather than ringing the nobody its row names
      // (a group call).
      if (!call.callable) return;
      if (startingRef.current) return;
      startingRef.current = true;
      try {
        // A row of an incoming call over doors names no conversation: the starter reads the DM
        // with that person, and says so when there is none.
        await startOneToOneCall(
          { peerId: call.user.id, conversationId: call.conversationId || null, kind: type },
          router,
        );
      } finally {
        startingRef.current = false;
      }
    },
    [router],
  );

  const showCallActionSheet = useCallback(
    (call: CallEntry) => {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);

      // A Space or a group call can be deleted from the history and nothing
      // else: it has no one to call.
      if (!call.callable) {
        if (Platform.OS === "ios") {
          ActionSheetIOS.showActionSheetWithOptions(
            { options: ["Delete", "Cancel"], destructiveButtonIndex: 0, cancelButtonIndex: 1 },
            buttonIndex => {
              if (buttonIndex === 0) handleDeleteCall(call.id);
            },
          );
        } else {
          showAlert("", undefined, [
            { text: "Delete", style: "destructive", onPress: () => handleDeleteCall(call.id) },
            { text: "Cancel", style: "cancel" },
          ]);
        }
        return;
      }

      if (Platform.OS === "ios") {
        const options = ["Audio Call", "Video Call", "Delete", "Cancel"];
        const destructiveIndex = 2;

        ActionSheetIOS.showActionSheetWithOptions(
          {
            options,
            destructiveButtonIndex: destructiveIndex,
          },
          buttonIndex => {
            if (buttonIndex === 0) {
              handleCallBack(call, "AUDIO");
            } else if (buttonIndex === 1) {
              handleCallBack(call, "VIDEO");
            } else if (buttonIndex === 2) {
              handleDeleteCall(call.id);
            }
          },
        );
      } else {
        showAlert("", undefined, [
          { text: "Audio Call", onPress: () => handleCallBack(call, "AUDIO") },
          { text: "Video Call", onPress: () => handleCallBack(call, "VIDEO") },
          { text: "Delete", style: "destructive", onPress: () => handleDeleteCall(call.id) },
          { text: "Cancel", style: "cancel" },
        ]);
      }
    },
    [handleDeleteCall, handleCallBack],
  );

  const renderCallItem = (call: CallEntry) => {
    // Red name = INCOMING missed only ("missed"). Outgoing-unanswered
    // ("unanswered") is NOT a missed call to the user — keep it normal color.
    const isMissed = call.type === "missed";
    const isOutgoing = call.type === "outgoing" || call.type === "unanswered";
    const displayName = call.isGroup ? call.groupName : call.user.displayName;
    const isSpace = call.callType === "space";

    return (
      <Pressable
        style={({ pressed }) => [styles.callItem, pressed && { opacity: 0.7 }]}
        onPress={() => {
          if (isSpace) {
            // The group the Space was held in (`call.id` is the Space's own id).
            router.push(`/group/${call.conversationId}`);
          } else if (!call.callable) {
            // A group call has no group and no one person to open: a tap does
            // nothing, as it calls nobody (the long press deletes it).
            return;
          } else if (call.isGroup) {
            router.push(`/group/${call.id}`);
          } else {
            router.push(`/profile/${call.user.id}`);
          }
        }}
        onLongPress={() => showCallActionSheet(call)}
        delayLongPress={500}
      >
        {/* Avatar — wrapped only in a View (no inner Pressable) so the
            PrivacyShield cover wins the responder fight on tap-to-reveal,
            mirroring the ChatListItem / GlassOrb pattern. The outer
            Pressable above already routes a confirmed tap to the user
            profile, so an inner Pressable is redundant. */}
        <View style={styles.avatarContainer}>
          <PrivacyShield kind="avatar" coverBorderRadius={call.isGroup ? 14 : 9999} clipChildren>
            <UserAvatar
              displayName={displayName || ""}
              avatarUrl={isSpace ? call.groupAvatarUrl : call.user.avatarUrl}
              userId={call.user.id || undefined}
              encryptionKey={call.user.avatarEncryptionKey}
              isUserAvatar={call.user.isUserAvatar}
              isGroupAvatar={isSpace}
              size="medium"
              variant={call.isGroup ? "rounded" : "circular"}
            />
          </PrivacyShield>
        </View>

        {/* Call info */}
        <View style={styles.callInfo}>
          <View style={styles.callHeader}>
            <PrivacyShield kind="text">
              <Text style={[styles.callName, isMissed && styles.callNameMissed]} numberOfLines={1}>
                {displayName}
              </Text>
            </PrivacyShield>
            {(() => {
              const badge = tierColors.get(call.user.id) ?? null;
              return badge ? (
                <PrivacyShield kind="avatar">
                  <IconSymbol
                    name="checkmark.seal.fill"
                    size={14}
                    color={badge}
                    style={{ marginLeft: 4 }}
                  />
                </PrivacyShield>
              ) : null;
            })()}
          </View>
          <View style={styles.callMeta}>
            <View style={styles.callDirection}>
              {!isSpace && (
                <IconSymbol
                  name={isOutgoing ? "arrow.up.right" : "arrow.down.left"}
                  size={11}
                  color={theme.colors.textSecondary}
                />
              )}
              <Text style={styles.callMetaText}>{callMetaLabel(call)}</Text>
            </View>
            {call.isGroup && !isSpace && (
              <Text style={styles.callMetaText}>· {call.participantCount} people</Text>
            )}
          </View>
        </View>

        {/* Timestamp & action */}
        <View style={styles.callRight}>
          <View style={styles.callTimestampCol}>
            <Text style={styles.callTimestamp}>{formatTimestamp(call.timestamp)}</Text>
            {!isSameDay(call.timestamp, new Date()) && (
              <Text style={styles.callTimeSubtext}>{formatTime(call.timestamp)}</Text>
            )}
          </View>
          {call.callable && (
            <TouchableOpacity
              style={styles.callButton}
              onPress={() => handleCallBack(call, call.callType === "video" ? "VIDEO" : "AUDIO")}
            >
              <IconSymbol
                name={call.callType === "video" ? "video.fill" : "phone.fill"}
                size={18}
                color={call.callType === "video" ? "#8B5CF6" : "#10B981"}
              />
            </TouchableOpacity>
          )}
        </View>
      </Pressable>
    );
  };

  const hasCalls = filteredCalls.length > 0;

  // The call history is local to the device the call was on: said in the empty
  // state only; under a list of calls it is not repeated.
  const localNote = (
    <Text style={[styles.callMetaText, styles.localNote]}>
      <Text style={styles.localNoteLead}>{CALL_HISTORY_NOTE_LEAD}</Text> {CALL_HISTORY_NOTE_REST}
    </Text>
  );

  return (
    <View style={styles.container}>
      {/* Content */}
      {hasCalls || searchVisible ? (
        <ScrollView
          style={styles.scrollView}
          contentContainerStyle={[
            styles.scrollContent,
            { paddingTop: insets.top + 70 },
            Platform.OS === "android" && { paddingBottom: 100 + insets.bottom },
          ]}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
        >
          {[...filteredCalls]
            .sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime())
            .map((call, index, arr) => (
              <View key={call.id}>
                {renderCallItem(call)}
                {index < arr.length - 1 && (
                  <View
                    style={{
                      height: 1,
                      backgroundColor: "rgba(255, 255, 255, 0.18)",
                      marginLeft: 80,
                      marginRight: theme.spacing.md,
                    }}
                  />
                )}
              </View>
            ))}
        </ScrollView>
      ) : (
        <ScrollView style={styles.scrollView} contentContainerStyle={styles.emptyScrollContent}>
          <View style={styles.emptyContainer}>
            <IconSymbol
              name="phone.arrow.up.right"
              size={48}
              color={theme.colors.textSecondary}
              style={[styles.emptyIcon, { opacity: 0.5 }]}
            />
            <Text style={styles.emptyText}>Call history will appear here</Text>
            {localNote}
          </View>
        </ScrollView>
      )}

      {/* A search that matched nothing says so — not the empty-history line. */}
      {searchVisible && searchQuery.trim() !== "" && !hasCalls && (
        <SearchNoResults query={searchQuery} topInset={insets.top + 70} />
      )}

      {/* Shadow backdrop from top */}
      <LinearGradient
        colors={["rgba(0, 0, 0, 0.75)", "rgba(0, 0, 0, 0.45)", "transparent"]}
        locations={[0, 0.4, 1]}
        style={Platform.OS === "android" ? styles.headerBackdropAndroid : styles.headerBackdropIos}
        pointerEvents="none"
      />

      {/* Shadow backdrop from bottom */}
      <LinearGradient
        colors={["transparent", "rgba(0, 0, 0, 0.45)", "rgba(0, 0, 0, 0.75)"]}
        locations={[0, 0.4, 1]}
        style={Platform.OS === "android" ? styles.footerBackdropAndroid : styles.footerBackdropIos}
        pointerEvents="none"
      />

      {/* Floating Header */}
      <GlassHeader
        title="Calls"
        showLocationStatus={true}
        locationText={locationText}
        onLocationPress={openNetworkDrawer}
        floating={true}
      />

      <NetworkStatusDrawer
        visible={isNetworkDrawerVisible}
        onClose={closeNetworkDrawer}
        location={locationText}
      />

      {/* Search bar — shared, keyboard-sticky overlay */}
      <FloatingSearchBar
        visible={searchVisible}
        value={searchQuery}
        onChangeText={setSearchQuery}
        inputRef={searchRef}
        onClose={() => {
          setSearchQuery("");
          setSearchVisible(false);
          searchRef.current?.blur();
        }}
      />
    </View>
  );
}
