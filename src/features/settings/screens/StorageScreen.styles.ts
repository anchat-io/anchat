import { StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";

export const MEDIA_COLORS = {
  image: "#FF6B6B",
  video: "#4ECDC4",
  audio: "#A78BFA",
  document: "#FCD34D",
} as const;

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: theme.colors.background,
    },
    scrollView: {
      flex: 1,
    },
    content: {
      paddingHorizontal: 16,
      paddingTop: 110,
      paddingBottom: 100,
    },

    // Storage Gauge Card
    gaugeCard: {
      padding: 24,
      marginBottom: 20,
      alignItems: "center",
    },
    gaugeContainer: {
      width: 180,
      height: 180,
      justifyContent: "center",
      alignItems: "center",
      marginBottom: 20,
    },
    gaugeSvg: {
      position: "absolute",
    },
    gaugeCenter: {
      alignItems: "center",
    },
    gaugePercentage: {
      fontSize: 36,
      fontWeight: "700",
      color: theme.colors.text,
    },
    gaugeLabel: {
      fontSize: 13,
      color: theme.colors.textSecondary,
      marginTop: 4,
    },
    gaugeUsage: {
      fontSize: 15,
      color: theme.colors.textSecondary,
      marginTop: 16,
      textAlign: "center",
    },
    gaugeCaption: {
      fontSize: 12,
      color: theme.colors.textSecondary,
      opacity: 0.7,
      marginTop: 4,
      textAlign: "center",
    },
    healthBadge: {
      paddingHorizontal: 14,
      paddingVertical: 6,
      borderRadius: 16,
      marginTop: 12,
    },
    healthBadgeText: {
      fontSize: 13,
      fontWeight: "600",
    },
    cleanupButton: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      paddingVertical: 14,
      paddingHorizontal: 24,
      backgroundColor: theme.colors.primary + "15",
      borderRadius: 12,
      gap: 8,
      marginTop: 20,
      width: "100%",
    },
    cleanupButtonText: {
      fontSize: 16,
      fontWeight: "600",
      color: theme.colors.primary,
    },

    // Storage Breakdown
    breakdownCard: {
      padding: 20,
      marginBottom: 20,
    },
    breakdownHeader: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      marginBottom: 20,
    },
    breakdownTitle: {
      fontSize: 17,
      fontWeight: "600",
      color: theme.colors.text,
    },
    breakdownTotal: {
      fontSize: 15,
      color: theme.colors.textSecondary,
      fontWeight: "500",
    },
    stackedBar: {
      height: 12,
      borderRadius: 6,
      backgroundColor: theme.colors.surface,
      flexDirection: "row",
      overflow: "hidden",
      marginBottom: 24,
    },
    stackedBarSegment: {
      height: "100%",
    },
    mediaTypeList: {
      gap: 16,
    },
    mediaTypeRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
    },
    mediaTypeInfo: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
      flex: 1,
    },
    mediaTypeIconContainer: {
      width: 40,
      height: 40,
      borderRadius: 10,
      justifyContent: "center",
      alignItems: "center",
    },
    mediaTypeDetails: {
      flex: 1,
    },
    mediaTypeLabel: {
      fontSize: 16,
      color: theme.colors.text,
      fontWeight: "500",
    },
    mediaTypeCount: {
      fontSize: 13,
      color: theme.colors.textSecondary,
      marginTop: 2,
    },
    mediaTypeActions: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
    },
    mediaTypeSize: {
      fontSize: 15,
      color: theme.colors.text,
      fontWeight: "600",
    },
    clearTypeButton: {
      paddingHorizontal: 12,
      paddingVertical: 6,
      backgroundColor: theme.colors.primary + "15",
      borderRadius: 8,
    },
    clearTypeText: {
      fontSize: 13,
      fontWeight: "600",
      color: theme.colors.primary,
    },

    // Sections
    section: {
      marginBottom: 24,
    },
    sectionHeader: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      marginBottom: 12,
      paddingHorizontal: 4,
    },
    sectionTitle: {
      fontSize: 13,
      fontWeight: "600",
      color: theme.colors.textSecondary,
      letterSpacing: 0.5,
      textTransform: "uppercase",
    },
    sectionAction: {
      fontSize: 14,
      color: theme.colors.primary,
      fontWeight: "500",
    },

    // Conversation Row - Enhanced
    conversationCard: {
      padding: 16,
    },
    conversationRow: {
      flexDirection: "row",
      alignItems: "center",
      paddingVertical: 10,
    },
    conversationAvatar: {
      marginRight: 12,
    },
    conversationInfo: {
      flex: 1,
    },
    conversationName: {
      fontSize: 16,
      color: theme.colors.text,
      fontWeight: "500",
      marginBottom: 3,
    },
    conversationMeta: {
      fontSize: 13,
      color: theme.colors.textSecondary,
    },
    conversationSize: {
      fontSize: 15,
      color: theme.colors.textSecondary,
      fontWeight: "600",
    },
    conversationBar: {
      height: 4,
      borderRadius: 2,
      backgroundColor: theme.colors.primary + "30",
      marginTop: 8,
    },
    conversationBarFill: {
      height: "100%",
      borderRadius: 2,
      backgroundColor: theme.colors.primary,
    },
    separator: {
      height: 1,
      backgroundColor: theme.colors.border,
      marginVertical: 4,
    },

    // Settings - Enhanced
    settingsCard: {
      padding: 4,
    },
    settingRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      paddingVertical: 14,
      paddingHorizontal: 12,
    },
    settingLeft: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
      flex: 1,
    },
    settingIconContainer: {
      width: 32,
      height: 32,
      borderRadius: 8,
      justifyContent: "center",
      alignItems: "center",
      backgroundColor: theme.colors.primary + "15",
    },
    settingLabel: {
      fontSize: 16,
      color: theme.colors.text,
    },
    settingValue: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
    },
    settingValueText: {
      fontSize: 15,
      color: theme.colors.textSecondary,
    },
    settingHint: {
      fontSize: 13,
      color: theme.colors.textSecondary,
      marginTop: 10,
      marginLeft: 4,
      lineHeight: 18,
    },

    // Clear All Cache
    clearAllButton: {
      backgroundColor: "rgba(255, 149, 0, 0.10)",
      paddingVertical: 14,
      borderRadius: 12,
      alignItems: "center",
      marginTop: 8,
    },
    clearAllButtonText: {
      fontSize: 15,
      fontWeight: "600",
      color: "#FF9500",
    },
    // Network storage section — clear top gap so its title doesn't crowd the
    // Clear All Cache button above it (it's a distinct concept).
    networkSection: {
      marginTop: 28,
      marginBottom: 24,
    },
    // Extra breathing room under the network explainer before the usage card.
    networkHint: {
      marginBottom: 14,
    },
    // Delete All Data
    deleteAllButton: {
      backgroundColor: "rgba(255, 59, 48, 0.15)",
      paddingVertical: 14,
      borderRadius: 12,
      alignItems: "center",
      marginTop: 6,
    },
    deleteAllButtonText: {
      fontSize: 15,
      fontWeight: "600",
      color: "#FF3B30",
    },

    // Skeleton Loading
    skeletonGauge: {
      width: 180,
      height: 180,
      borderRadius: 90,
      backgroundColor: theme.colors.surface,
    },
    skeletonBar: {
      height: 12,
      borderRadius: 6,
      backgroundColor: theme.colors.surface,
      marginBottom: 24,
    },
    skeletonRow: {
      height: 56,
      borderRadius: 12,
      backgroundColor: theme.colors.surface,
      marginBottom: 12,
    },

    // Empty State
    emptyState: {
      alignItems: "center",
      paddingVertical: 40,
    },
    emptyIcon: {
      width: 64,
      height: 64,
      borderRadius: 32,
      backgroundColor: theme.colors.surface,
      justifyContent: "center",
      alignItems: "center",
      marginBottom: 16,
    },
    emptyTitle: {
      fontSize: 17,
      fontWeight: "600",
      color: theme.colors.text,
      marginBottom: 8,
    },
    emptySubtitle: {
      fontSize: 14,
      color: theme.colors.textSecondary,
      textAlign: "center",
    },
  });
