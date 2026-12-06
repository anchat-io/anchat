/**
 * GroupChatsSection Styles
 */

import { StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    // paddingTop is set by the caller (see ORBS_TOP_SPACING in ChatsScreen):
    // the space above the orbs is a gap BETWEEN stack items, and whoever stacks
    // them is the only one who knows what sits above.
    container: {
      paddingBottom: theme.spacing.md,
    },
    sectionTitle: {
      fontSize: theme.typography.fontSize.lg,
      fontWeight: theme.typography.fontWeight.bold as any,
      color: theme.colors.text,
      marginBottom: theme.spacing.md,
      paddingHorizontal: theme.spacing.md,
      letterSpacing: theme.typography.letterSpacing.wide,
    },
    scrollViewContainer: {
      flex: 1,
      minHeight: 120,
    },
    scrollContent: {
      paddingLeft: theme.spacing.xs,
      paddingRight: theme.spacing.md,
      gap: 12,
      display: "flex",
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "flex-start",
    },
    groupItem: {
      alignItems: "center",
    },
    groupAvatar: {
      borderRadius: 52,
      backgroundColor: theme.colors.primary,
      justifyContent: "center",
      alignItems: "center",
      marginBottom: theme.spacing.sm,
      borderWidth: 2,
      borderColor: theme.colors.border,
      ...theme.effects.shadow.medium,
    },
    groupAvatarActive: {
      borderColor: theme.colors.primary,
    },
    groupInitial: {
      fontSize: 26,
      fontWeight: theme.typography.fontWeight.bold as any,
    },
    groupNameContainer: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      marginTop: theme.spacing.sm,
    },
    groupName: {
      fontSize: theme.typography.fontSize.sm,
      fontWeight: theme.typography.fontWeight.medium as any,
      color: theme.colors.text,
      textAlign: "center",
    },
    seedImageWrapper: {
      width: 86,
      height: 86,
      borderRadius: 52,
      overflow: "hidden",
      backgroundColor: theme.colors.surface,
    },
    seedImage: {
      width: "100%",
      height: "100%",
    },
    avatarContainer: {
      position: "relative",
      marginBottom: theme.spacing.sm,
    },
    unreadBadge: {
      position: "absolute",
      bottom: 4,
      right: 4,
      backgroundColor: theme.colors.primary,
      borderRadius: theme.borderRadius.pill,
      minWidth: 20,
      height: 20,
      justifyContent: "center",
      alignItems: "center",
      paddingHorizontal: 6,
    },
    unreadText: {
      fontSize: theme.typography.fontSize.xs,
      fontWeight: theme.typography.fontWeight.bold as any,
    },
    reactionBadge: {
      position: "absolute",
      bottom: 4,
      left: 4,
      backgroundColor: theme.colors.surface,
      borderRadius: 10,
      width: 20,
      height: 20,
      justifyContent: "center",
      alignItems: "center",
      borderWidth: 1.5,
      borderColor: theme.colors.primary,
      shadowColor: "#000",
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.2,
      shadowRadius: 2,
      elevation: 2,
    },
    reactionEmoji: {
      fontSize: 12,
    },
  });
