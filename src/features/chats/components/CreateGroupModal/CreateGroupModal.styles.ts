/**
 * Create Group Modal Styles
 */

import { StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    container: {
      paddingHorizontal: 20,
      paddingTop: 10,
      paddingBottom: 40,
    },

    // Avatar Section
    avatarSection: {
      alignItems: "center",
      marginBottom: 16,
    },
    avatarContainer: {
      position: "relative",
      width: 100,
      height: 100,
    },
    avatarImage: {
      width: 100,
      height: 100,
      borderRadius: 50,
    },
    avatarPlaceholder: {
      width: 100,
      height: 100,
      borderRadius: 50,
      backgroundColor: "rgba(255, 255, 255, 0.1)",
      borderWidth: 2,
      borderColor: theme.colors.border,
      borderStyle: "dashed",
      justifyContent: "center",
      alignItems: "center",
    },
    avatarBadge: {
      position: "absolute",
      bottom: 0,
      right: 0,
      width: 32,
      height: 32,
      borderRadius: 16,
      backgroundColor: theme.colors.primary,
      justifyContent: "center",
      alignItems: "center",
      borderWidth: 3,
      borderColor: theme.colors.background,
    },
    avatarHint: {
      marginTop: 8,
      fontSize: 13,
      color: theme.colors.textSecondary,
    },
    removeButton: {
      marginTop: 8,
      paddingHorizontal: 12,
      paddingVertical: 4,
    },
    removeButtonText: {
      fontSize: 13,
      color: "#FF3B30",
      fontWeight: "500",
    },

    // Input Section
    inputSection: {
      marginBottom: 12,
    },
    inputLabel: {
      fontSize: 12,
      fontWeight: "600",
      color: theme.colors.textSecondary,
      marginBottom: 8,
      letterSpacing: 0.5,
    },
    textInput: {
      backgroundColor: "rgba(255, 255, 255, 0.08)",
      borderRadius: 12,
      paddingHorizontal: 16,
      paddingVertical: 14,
      fontSize: 16,
      color: theme.colors.text,
      borderWidth: 1,
      borderColor: theme.colors.border,
    },
    descriptionInput: {
      minHeight: 60,
      paddingTop: 12,
    },

    // Members Section
    membersSection: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      marginBottom: 16,
      paddingHorizontal: 4,
    },
    membersLabel: {
      fontSize: 14,
      color: theme.colors.textSecondary,
    },
    memberAvatars: {
      flexDirection: "row",
      alignItems: "center",
    },
    memberAvatar: {
      borderWidth: 2,
      borderColor: theme.colors.background,
      borderRadius: 16,
    },
    moreMembers: {
      width: 32,
      height: 32,
      borderRadius: 16,
      backgroundColor: "rgba(255, 255, 255, 0.15)",
      justifyContent: "center",
      alignItems: "center",
    },
    moreMembersText: {
      fontSize: 11,
      fontWeight: "600",
      color: theme.colors.text,
    },

    // Pinned CTA footer (below the ScrollView)
    footer: {
      paddingHorizontal: 20,
      paddingTop: 12,
      backgroundColor: theme.colors.background,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: theme.colors.border,
    },

    // Create Button
    createButton: {
      backgroundColor: theme.colors.primary,
      borderRadius: 12,
      paddingVertical: 16,
      alignItems: "center",
      justifyContent: "center",
    },
    createButtonDisabled: {
      opacity: 0.5,
    },
    createButtonText: {
      fontSize: 16,
      fontWeight: "600",
      color: "#000000",
    },
    loadingContainer: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
    },

    // Modal header (replaces the GlassBottomDrawer chrome)
    modalHeader: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      paddingHorizontal: 16,
      paddingVertical: 14,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors.border,
    },
    modalHeaderCancel: {
      paddingVertical: 4,
      paddingRight: 8,
      minWidth: 60,
    },
    modalHeaderCancelText: {
      fontSize: 16,
      color: theme.colors.primary,
      fontWeight: "500",
    },
    modalHeaderCancelDisabled: {
      opacity: 0.4,
    },
    modalHeaderTitle: {
      fontSize: 17,
      fontWeight: "600",
      color: theme.colors.text,
    },
    modalHeaderSpacer: {
      width: 60,
    },
    // Right-hand header action (Cancel on step 2). Same 60pt slot as the left
    // action so the centered title stays centered; text right-aligned.
    modalHeaderRightBtn: {
      paddingVertical: 4,
      paddingLeft: 8,
      minWidth: 60,
      alignItems: "flex-end",
    },
  });
