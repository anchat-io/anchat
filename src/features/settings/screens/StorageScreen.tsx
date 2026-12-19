/**
 * Storage Screen
 * Manage cached media storage with visual analytics and smart cleanup
 */

import React, { useMemo, useState, useEffect, useCallback } from "react";
import { View, Text, ScrollView, TouchableOpacity } from "react-native";
import { PullToRefresh } from "@/ui/PullToRefresh";
import { Stack } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import Svg, { Circle } from "react-native-svg";
import Animated, {
  useSharedValue,
  useAnimatedProps,
  withTiming,
  Easing,
} from "react-native-reanimated";
import * as Haptics from "expo-haptics";
import { useTheme } from "@/ui/theme";
import { CardWrapper, InnerGlassHeader, UserAvatar } from "@/ui";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { useAlert } from "@/contexts/AlertContext";
import { useConversationsContext } from "@/contexts/ConversationsContext";
import { useStorageSettings } from "../hooks/useStorageSettings";
import {
  getStorageBreakdown,
  getStorageHealth,
  formatBytes,
  type StorageBreakdown,
  type StorageHealth,
} from "../services/StorageAnalytics";
import {
  clearAll,
  clearMediaType,
  autoCleanup,
  deleteKeptSoleCopies,
  type CleanupResult,
} from "../services/CacheCleanup";
import { clearOutcome, deletedOutcome } from "../services/clearOutcome";
import { createStyles, MEDIA_COLORS } from "./StorageScreen.styles";
import { NetworkStorageCard } from "../components/NetworkStorageCard";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { clearAllAttachments } from "@/core/use-cases/attachments";
import { deleteAllCallHistory } from "@/calling/services/CallHistoryService";
import { useAuthUser } from "@/shared/hooks";
import { isDeletedByDeleteConversation } from "@/core/use-cases/conversations";

const AnimatedCircle = Animated.createAnimatedComponent(Circle);

// Circular gauge constants (outside component for worklet stability)
const GAUGE_SIZE = 180;
const STROKE_WIDTH = 14;
const RADIUS = (GAUGE_SIZE - STROKE_WIDTH) / 2;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

// Clears the absolute InnerGlassHeader (top:0) so the first card doesn't render
// under it. paddingTop = insets.top + this; mirrors the seed screens.
const HEADER_CLEARANCE = 72;

/**
 * Files the cleanup kept on purpose: the storage network no longer
 * holds a copy, so the one on this phone is not a cache. Said, because "freed
 * less than expected" and "kept on purpose" are different facts.
 */
function keptNote(result: CleanupResult): string {
  const { items, bytes } = result.keptSoleCopies;
  return items > 0
    ? `\n\n${items} file${items === 1 ? "" : "s"} (${formatBytes(bytes)}) kept: the network no longer holds another copy.`
    : "";
}

export default function StorageScreen() {
  const router = useGuardedRouter();
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const { showAlert } = useAlert();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const { settings, getMaxStorageBytes, updateSetting, updateKeepMedia } = useStorageSettings();
  const { conversations, deleteConversation } = useConversationsContext();
  const { userId } = useAuthUser();

  const [breakdown, setBreakdown] = useState<StorageBreakdown | null>(null);
  const [health, setHealth] = useState<StorageHealth | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isClearing, setIsClearing] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  // Reanimated shared value for gauge animation
  const gaugeProgress = useSharedValue(0);

  // Animated props for the progress circle
  const animatedCircleProps = useAnimatedProps(() => {
    "worklet";
    return {
      strokeDashoffset: CIRCUMFERENCE * (1 - gaugeProgress.value),
    };
  });

  // Load storage data
  const loadData = useCallback(async () => {
    try {
      const [breakdownData, healthData] = await Promise.all([
        getStorageBreakdown(),
        getStorageHealth(getMaxStorageBytes()),
      ]);
      setBreakdown(breakdownData);
      setHealth(healthData);

      // Animate gauge
      gaugeProgress.value = withTiming(Math.min(healthData.percentage, 100) / 100, {
        duration: 1000,
        easing: Easing.out(Easing.cubic),
      });
    } catch (error) {
      console.error("[StorageScreen] Error loading data:", error);
    } finally {
      setIsLoading(false);
      setRefreshing(false);
    }
  }, [getMaxStorageBytes, gaugeProgress]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    gaugeProgress.value = 0;
    // Returned, so the pull's dial waits for the reload; loadData clears `refreshing` in its finally.
    return loadData();
  }, [loadData, gaugeProgress]);

  // What a manual clear kept is said, and may be deleted on the person's word.
  const tellCleared = useCallback(
    (result: CleanupResult, clearedTitle: string) => {
      const outcome = clearOutcome(result, clearedTitle, formatBytes);
      if (!outcome.offerDelete) {
        showAlert(outcome.title, outcome.body);
        return;
      }
      showAlert(outcome.title, outcome.body, [
        { text: "Keep", style: "cancel" },
        {
          text: "Delete anyway",
          style: "destructive",
          onPress: async () => {
            setIsClearing(true);
            try {
              const deleted = await deleteKeptSoleCopies(result.keptSoleCopies.files);
              Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
              const told = deletedOutcome(deleted, formatBytes);
              showAlert(told.title, told.body);
              loadData();
            } catch (error) {
              console.error("[StorageScreen] Error deleting kept files:", error);
              Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
              showAlert("Error", "Failed to clear");
            } finally {
              setIsClearing(false);
            }
          },
        },
      ]);
    },
    [showAlert, loadData],
  );

  // Clear all cache
  const handleClearAll = useCallback(() => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    showAlert(
      "Clear All Cache",
      "This will clear all cached media. You can re-download them anytime from your chats.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Clear All",
          style: "destructive",
          onPress: async () => {
            setIsClearing(true);
            try {
              const result = await clearAll();
              Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
              tellCleared(result, "Cache Cleared");
              gaugeProgress.value = 0;
              loadData();
            } catch (error) {
              console.error("[StorageScreen] Error clearing cache:", error);
              Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
              showAlert("Error", "Failed to clear cache");
            } finally {
              setIsClearing(false);
            }
          },
        },
      ],
    );
  }, [showAlert, loadData, gaugeProgress, tellCleared]);

  // Clear by type
  const handleClearType = useCallback(
    (type: "image" | "video" | "audio" | "document", label: string) => {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      showAlert(`Clear ${label}`, `Clear all cached ${label.toLowerCase()}?`, [
        { text: "Cancel", style: "cancel" },
        {
          text: "Clear",
          style: "destructive",
          onPress: async () => {
            setIsClearing(true);
            try {
              const result = await clearMediaType(type);
              Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
              tellCleared(result, "Cleared");
              loadData();
            } catch (error) {
              console.error("[StorageScreen] Error clearing:", error);
              Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
              showAlert("Error", "Failed to clear");
            } finally {
              setIsClearing(false);
            }
          },
        },
      ]);
    },
    [showAlert, loadData, tellCleared],
  );

  // Smart cleanup
  const handleSmartCleanup = useCallback(async () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    setIsClearing(true);
    try {
      const result = await autoCleanup(settings);
      if (result.freedBytes > 0) {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        showAlert(
          "Cleanup Complete",
          `Freed ${formatBytes(result.freedBytes)} (${result.deletedItems} items)${keptNote(result)}`,
        );
      } else {
        showAlert("Already Clean", `No old media to clean up${keptNote(result)}`);
      }
      loadData();
    } catch (error) {
      console.error("[StorageScreen] Error in cleanup:", error);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      showAlert("Error", "Cleanup failed");
    } finally {
      setIsClearing(false);
    }
  }, [settings, showAlert, loadData]);

  // Get health color
  const getHealthColor = (score: StorageHealth["score"]) => {
    switch (score) {
      case "healthy":
        return "#34C759";
      case "warning":
        return "#FF9500";
      case "critical":
        return "#FF3B30";
    }
  };

  // Format days
  const formatDays = (days: number) => {
    if (days === -1) return "Forever";
    if (days === 3) return "3 days";
    if (days === 7) return "1 week";
    if (days === 30) return "1 month";
    return `${days} days`;
  };

  // Calculate stacked bar segments
  const getStackedBarSegments = () => {
    if (!breakdown) return [];
    const total = breakdown.total || 1;
    const types = ["image", "video", "audio", "document"] as const;
    return types.map(type => ({
      type,
      percentage: (breakdown.byType[type] / total) * 100,
      color: MEDIA_COLORS[type],
    }));
  };

  return (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      <View style={styles.container}>
        <InnerGlassHeader
          title="Storage"
          onBackPress={() => {
            if (router.canGoBack()) {
              router.back();
            } else {
              router.replace("/(tabs)");
            }
          }}
        />

        <PullToRefresh
          refreshing={refreshing}
          onRefresh={onRefresh}
          offsetTop={insets.top + HEADER_CLEARANCE}
        >
          <ScrollView
            style={styles.scrollView}
            contentContainerStyle={[styles.content, { paddingTop: insets.top + HEADER_CLEARANCE }]}
            showsVerticalScrollIndicator={false}
          >
            {/* Storage Gauge Card */}
            <CardWrapper style={styles.gaugeCard}>
              {isLoading ? (
                <View style={[styles.skeletonGauge, { opacity: 0.5 }]} />
              ) : health ? (
                <>
                  <View style={styles.gaugeContainer}>
                    <Svg width={GAUGE_SIZE} height={GAUGE_SIZE} style={styles.gaugeSvg}>
                      {/* Background circle */}
                      <Circle
                        cx={GAUGE_SIZE / 2}
                        cy={GAUGE_SIZE / 2}
                        r={RADIUS}
                        stroke={theme.colors.border}
                        strokeWidth={STROKE_WIDTH}
                        fill="none"
                        opacity={0.5}
                      />
                      {/* Progress circle */}
                      <AnimatedCircle
                        cx={GAUGE_SIZE / 2}
                        cy={GAUGE_SIZE / 2}
                        r={RADIUS}
                        stroke={getHealthColor(health.score)}
                        strokeWidth={STROKE_WIDTH}
                        fill="none"
                        strokeDasharray={CIRCUMFERENCE}
                        animatedProps={animatedCircleProps}
                        strokeLinecap="round"
                        transform={`rotate(-90 ${GAUGE_SIZE / 2} ${GAUGE_SIZE / 2})`}
                      />
                    </Svg>
                    <View style={styles.gaugeCenter}>
                      <Text style={styles.gaugePercentage}>
                        {Math.round(Math.min(health.percentage, 100))}%
                      </Text>
                      <Text style={styles.gaugeLabel}>Used</Text>
                    </View>
                  </View>

                  <Text style={styles.gaugeUsage}>
                    {formatBytes(health.usedBytes)} of{" "}
                    {health.maxBytes === Infinity ? "unlimited" : formatBytes(health.maxBytes)}
                  </Text>
                  <Text style={styles.gaugeCaption}>
                    Photos & files saved on this phone so they open instantly. Clearing frees up
                    phone space — you can download them again anytime.
                  </Text>

                  <View
                    style={[
                      styles.healthBadge,
                      { backgroundColor: getHealthColor(health.score) + "20" },
                    ]}
                  >
                    <Text style={[styles.healthBadgeText, { color: getHealthColor(health.score) }]}>
                      {health.score === "healthy"
                        ? "Storage Healthy"
                        : health.score === "warning"
                          ? "Getting Full"
                          : "Storage Full"}
                    </Text>
                  </View>

                  <TouchableOpacity
                    style={styles.cleanupButton}
                    onPress={handleSmartCleanup}
                    disabled={isClearing}
                    activeOpacity={0.7}
                  >
                    <IconSymbol name="sparkles" size={20} color={theme.colors.primary} />
                    <Text style={styles.cleanupButtonText}>
                      {isClearing ? "Cleaning..." : "Smart Cleanup"}
                    </Text>
                  </TouchableOpacity>
                </>
              ) : null}
            </CardWrapper>

            {/* Storage Breakdown */}
            {breakdown && (
              <CardWrapper style={styles.breakdownCard}>
                <View style={styles.breakdownHeader}>
                  <Text style={styles.breakdownTitle}>Saved on this phone</Text>
                  <Text style={styles.breakdownTotal}>{formatBytes(breakdown.total)}</Text>
                </View>

                {/* Stacked bar visualization */}
                <View style={styles.stackedBar}>
                  {getStackedBarSegments().map((segment, index) => (
                    <View
                      key={segment.type}
                      style={[
                        styles.stackedBarSegment,
                        {
                          width: `${segment.percentage}%`,
                          backgroundColor: segment.color,
                          borderTopLeftRadius: index === 0 ? 6 : 0,
                          borderBottomLeftRadius: index === 0 ? 6 : 0,
                          borderTopRightRadius: index === 3 ? 6 : 0,
                          borderBottomRightRadius: index === 3 ? 6 : 0,
                        },
                      ]}
                    />
                  ))}
                </View>

                {/* Media type list */}
                <View style={styles.mediaTypeList}>
                  <MediaTypeRow
                    icon="photo.fill"
                    label="Photos"
                    count={breakdown.itemCounts?.image}
                    size={breakdown.byType.image}
                    color={MEDIA_COLORS.image}
                    onClear={() => handleClearType("image", "Photos")}
                    theme={theme}
                    styles={styles}
                  />
                  <MediaTypeRow
                    icon="video.fill"
                    label="Videos"
                    count={breakdown.itemCounts?.video}
                    size={breakdown.byType.video}
                    color={MEDIA_COLORS.video}
                    onClear={() => handleClearType("video", "Videos")}
                    theme={theme}
                    styles={styles}
                  />
                  <MediaTypeRow
                    icon="waveform"
                    label="Audio"
                    count={breakdown.itemCounts?.audio}
                    size={breakdown.byType.audio}
                    color={MEDIA_COLORS.audio}
                    onClear={() => handleClearType("audio", "Audio")}
                    theme={theme}
                    styles={styles}
                  />
                  <MediaTypeRow
                    icon="doc.fill"
                    label="Documents"
                    count={breakdown.itemCounts?.document}
                    size={breakdown.byType.document}
                    color={MEDIA_COLORS.document}
                    onClear={() => handleClearType("document", "Documents")}
                    theme={theme}
                    styles={styles}
                  />
                </View>
              </CardWrapper>
            )}

            {/* Top Conversations */}
            {breakdown && breakdown.byConversation.some(c => c.conversationId !== "unknown") && (
              <View style={styles.section}>
                <View style={styles.sectionHeader}>
                  <Text style={styles.sectionTitle}>Top Conversations</Text>
                </View>
                <CardWrapper style={styles.conversationCard}>
                  {breakdown.byConversation.slice(0, 5).map((conv, index) => {
                    const maxSize = breakdown.byConversation[0]?.size || 1;
                    const barWidth = (conv.size / maxSize) * 100;

                    return (
                      <React.Fragment key={conv.conversationId}>
                        {index > 0 && <View style={styles.separator} />}
                        <View style={styles.conversationRow}>
                          <View style={styles.conversationAvatar}>
                            <UserAvatar displayName={conv.name} size="medium" />
                          </View>
                          <View style={styles.conversationInfo}>
                            <Text style={styles.conversationName} numberOfLines={1}>
                              {conv.name}
                            </Text>
                            <Text style={styles.conversationMeta}>
                              {conv.mediaCount} {conv.mediaCount === 1 ? "item" : "items"}
                            </Text>
                            <View style={styles.conversationBar}>
                              <View
                                style={[styles.conversationBarFill, { width: `${barWidth}%` }]}
                              />
                            </View>
                          </View>
                          <Text style={styles.conversationSize}>{formatBytes(conv.size)}</Text>
                        </View>
                      </React.Fragment>
                    );
                  })}
                </CardWrapper>
              </View>
            )}

            {/* Empty state for conversations */}
            {breakdown && breakdown.byConversation.length === 0 && breakdown.total === 0 && (
              <View style={styles.section}>
                <CardWrapper>
                  <View style={styles.emptyState}>
                    <View style={styles.emptyIcon}>
                      <IconSymbol
                        name="externaldrive"
                        size={28}
                        color={theme.colors.textSecondary}
                      />
                    </View>
                    <Text style={styles.emptyTitle}>No Cached Media</Text>
                    <Text style={styles.emptySubtitle}>Media from your chats will appear here</Text>
                  </View>
                </CardWrapper>
              </View>
            )}

            {/* Settings */}
            <View style={styles.section}>
              <View style={styles.sectionHeader}>
                <Text style={styles.sectionTitle}>Auto-Cleanup Settings</Text>
              </View>
              <CardWrapper style={styles.settingsCard}>
                <TouchableOpacity
                  style={styles.settingRow}
                  onPress={() => {
                    Haptics.selectionAsync();
                    showAlert("Max Cache Size", "Select maximum cache size", [
                      { text: "100 MB", onPress: () => updateSetting("maxStorageMB", 100) },
                      { text: "250 MB", onPress: () => updateSetting("maxStorageMB", 250) },
                      { text: "500 MB", onPress: () => updateSetting("maxStorageMB", 500) },
                      { text: "1 GB", onPress: () => updateSetting("maxStorageMB", 1000) },
                      { text: "No limit", onPress: () => updateSetting("maxStorageMB", -1) },
                      { text: "Cancel", style: "cancel" },
                    ]);
                  }}
                  activeOpacity={0.7}
                >
                  <View style={styles.settingLeft}>
                    <View style={styles.settingIconContainer}>
                      <IconSymbol name="internaldrive" size={16} color={theme.colors.primary} />
                    </View>
                    <Text style={styles.settingLabel}>Max Cache Size</Text>
                  </View>
                  <View style={styles.settingValue}>
                    <Text style={styles.settingValueText}>
                      {settings.maxStorageMB === -1 ? "No limit" : `${settings.maxStorageMB} MB`}
                    </Text>
                    <IconSymbol name="chevron.right" size={14} color={theme.colors.textSecondary} />
                  </View>
                </TouchableOpacity>

                <View style={styles.separator} />

                <TouchableOpacity
                  style={styles.settingRow}
                  onPress={() => {
                    Haptics.selectionAsync();
                    showAlert("Keep Media For", "Private chats", [
                      { text: "3 days", onPress: () => updateKeepMedia("privateChats", 3) },
                      { text: "1 week", onPress: () => updateKeepMedia("privateChats", 7) },
                      { text: "1 month", onPress: () => updateKeepMedia("privateChats", 30) },
                      { text: "Forever", onPress: () => updateKeepMedia("privateChats", -1) },
                      { text: "Cancel", style: "cancel" },
                    ]);
                  }}
                  activeOpacity={0.7}
                >
                  <View style={styles.settingLeft}>
                    <View style={styles.settingIconContainer}>
                      <IconSymbol name="person.fill" size={16} color={theme.colors.primary} />
                    </View>
                    <Text style={styles.settingLabel}>Private Chats</Text>
                  </View>
                  <View style={styles.settingValue}>
                    <Text style={styles.settingValueText}>
                      {formatDays(settings.keepMedia.privateChats)}
                    </Text>
                    <IconSymbol name="chevron.right" size={14} color={theme.colors.textSecondary} />
                  </View>
                </TouchableOpacity>

                <View style={styles.separator} />

                <TouchableOpacity
                  style={styles.settingRow}
                  onPress={() => {
                    Haptics.selectionAsync();
                    showAlert("Keep Media For", "Groups & rooms", [
                      { text: "3 days", onPress: () => updateKeepMedia("groups", 3) },
                      { text: "1 week", onPress: () => updateKeepMedia("groups", 7) },
                      { text: "1 month", onPress: () => updateKeepMedia("groups", 30) },
                      { text: "Forever", onPress: () => updateKeepMedia("groups", -1) },
                      { text: "Cancel", style: "cancel" },
                    ]);
                  }}
                  activeOpacity={0.7}
                >
                  <View style={styles.settingLeft}>
                    <View style={styles.settingIconContainer}>
                      <IconSymbol name="person.2.fill" size={16} color={theme.colors.primary} />
                    </View>
                    <Text style={styles.settingLabel}>Groups & rooms</Text>
                  </View>
                  <View style={styles.settingValue}>
                    <Text style={styles.settingValueText}>
                      {formatDays(settings.keepMedia.groups)}
                    </Text>
                    <IconSymbol name="chevron.right" size={14} color={theme.colors.textSecondary} />
                  </View>
                </TouchableOpacity>
              </CardWrapper>

              <Text style={styles.settingHint}>
                Cleared media can be re-downloaded from your chats anytime.
              </Text>
            </View>

            {/* Clear All Cache */}
            <TouchableOpacity
              style={styles.clearAllButton}
              onPress={handleClearAll}
              disabled={isClearing}
              activeOpacity={0.7}
            >
              <Text style={styles.clearAllButtonText}>
                {isClearing ? "Clearing..." : "Clear All Cache"}
              </Text>
            </TouchableOpacity>

            {/* Network storage — a SEPARATE concept from the on-device cache above.
              This is the permanent, synced copy that counts toward the plan. */}
            <View style={styles.networkSection}>
              <Text style={styles.sectionTitle}>Stored on the network</Text>
              <Text style={[styles.settingHint, styles.networkHint]}>
                Your sent files, kept safely so people can receive them and you can restore them on
                a new phone. This is what counts toward your plan — clearing your phone above
                doesn&apos;t change it.
              </Text>
              <NetworkStorageCard />
            </View>

            {/* Delete All Data */}
            <TouchableOpacity
              style={styles.deleteAllButton}
              onPress={() => {
                showAlert(
                  "Delete All Data",
                  "This frees up space: it deletes all your attachments (on this device and from the network) and removes every conversation and message from this device. This cannot be undone.",
                  [
                    { text: "Cancel", style: "cancel" },
                    {
                      text: "Delete Everything",
                      style: "destructive",
                      onPress: async () => {
                        setIsClearing(true);
                        try {
                          const infra = getLocalFirstInfra();
                          // 1) Free attachments: cached files (device) + local rows +
                          //    enqueue the server op that clears the NETWORK quota.
                          await clearAll();
                          await clearAllAttachments({
                            db: infra.db,
                            outbox: infra.outboxRepo,
                          });
                          // 2) Remove every conversation (cascades messages). Isolate
                          //    each so one bad row can't strand the rest after we've
                          //    already cleared attachments.
                          for (const conv of conversations) {
                            if (!conv.conversation_id) continue;
                            // Rooms go with their group.
                            if (!isDeletedByDeleteConversation(conv.conversation_type)) continue;
                            try {
                              await deleteConversation(conv.conversation_id);
                            } catch (err) {
                              console.error(
                                `[StorageScreen] failed to delete conversation ${conv.conversation_id}:`,
                                err,
                              );
                            }
                          }
                          // 3) Clear the call history (separate table — not
                          //    cascaded by conversation delete). It is this
                          //    device's own: there is no other copy.
                          if (userId) {
                            await deleteAllCallHistory(userId);
                          }
                          showAlert("Done", "All data has been deleted.");
                          loadData();
                        } catch (error) {
                          console.error("[StorageScreen] Delete all error:", error);
                          showAlert("Error", "Failed to delete some data.");
                        } finally {
                          setIsClearing(false);
                        }
                      },
                    },
                  ],
                );
              }}
              disabled={isClearing}
              activeOpacity={0.7}
            >
              <Text style={styles.deleteAllButtonText}>Delete All Data</Text>
            </TouchableOpacity>
          </ScrollView>
        </PullToRefresh>
      </View>
    </>
  );
}

// Helper component for media type row
interface MediaTypeRowProps {
  icon: string;
  label: string;
  count?: number;
  size: number;
  color: string;
  onClear: () => void;
  theme: any;
  styles: any;
}

function MediaTypeRow({
  icon,
  label,
  count,
  size,
  color,
  onClear,
  theme,
  styles,
}: MediaTypeRowProps) {
  return (
    <View style={styles.mediaTypeRow}>
      <View style={styles.mediaTypeInfo}>
        <View style={[styles.mediaTypeIconContainer, { backgroundColor: color + "20" }]}>
          <IconSymbol name={icon as any} size={18} color={color} />
        </View>
        <View style={styles.mediaTypeDetails}>
          <Text style={styles.mediaTypeLabel}>{label}</Text>
          {count !== undefined && (
            <Text style={styles.mediaTypeCount}>
              {count} {count === 1 ? "file" : "files"}
            </Text>
          )}
        </View>
      </View>
      <View style={styles.mediaTypeActions}>
        <Text style={styles.mediaTypeSize}>{formatBytes(size)}</Text>
        {size > 0 && (
          <TouchableOpacity onPress={onClear} style={styles.clearTypeButton} activeOpacity={0.7}>
            <Text style={styles.clearTypeText}>Clear</Text>
          </TouchableOpacity>
        )}
      </View>
    </View>
  );
}
