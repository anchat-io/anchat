/**
 * GlassOrb Styles
 * visionOS-style glass sphere styling
 */

import { StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    container: {
      alignItems: "center",
      width: 90,
    },
    glassOrb: {
      width: 72,
      height: 72,
      borderRadius: 36,
      justifyContent: "center",
      alignItems: "center",
      // 3D depth effect
      shadowColor: "#000",
      shadowOffset: { width: 0, height: 8 },
      shadowOpacity: 0.4,
      shadowRadius: 16,
      elevation: 12,
    },
    glassOrbRounded: {
      width: 72,
      height: 72,
      borderRadius: 18,
      justifyContent: "center",
      alignItems: "center",
      // 3D depth effect
      shadowColor: "#000",
      shadowOffset: { width: 0, height: 8 },
      shadowOpacity: 0.4,
      shadowRadius: 16,
      elevation: 12,
    },
    fallbackOrb: {
      width: 72,
      height: 72,
      borderRadius: 36,
      justifyContent: "center",
      alignItems: "center",
      backgroundColor: "rgba(40, 40, 45, 0.95)",
      borderWidth: 1,
      borderColor: "rgba(255, 255, 255, 0.15)",
      // 3D depth effect
      shadowColor: "#000",
      shadowOffset: { width: 0, height: 8 },
      shadowOpacity: 0.4,
      shadowRadius: 16,
      elevation: 12,
    },
    fallbackOrbRounded: {
      width: 72,
      height: 72,
      borderRadius: 18,
      justifyContent: "center",
      alignItems: "center",
      backgroundColor: "rgba(40, 40, 45, 0.95)",
      borderWidth: 1,
      borderColor: "rgba(255, 255, 255, 0.15)",
      // 3D depth effect
      shadowColor: "#000",
      shadowOffset: { width: 0, height: 8 },
      shadowOpacity: 0.4,
      shadowRadius: 16,
      elevation: 12,
    },
    avatarContainer: {
      width: 64,
      height: 64,
      borderRadius: 32,
      overflow: "hidden",
      justifyContent: "center",
      alignItems: "center",
    },
    avatarContainerRounded: {
      width: 64,
      height: 64,
      borderRadius: 16,
      overflow: "hidden",
      justifyContent: "center",
      alignItems: "center",
    },
    unreadBadge: {
      position: "absolute",
      top: -4,
      right: -4,
      backgroundColor: theme.colors.surface,
      borderRadius: 12,
      minWidth: 22,
      height: 22,
      justifyContent: "center",
      alignItems: "center",
      paddingHorizontal: 6,
      borderWidth: 1.5,
      borderColor: theme.colors.primary,
    },
    unreadText: {
      fontSize: 11,
      fontWeight: "700",
      color: theme.colors.primary,
      fontVariant: ["tabular-nums"],
    },
    nameContainer: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      marginTop: 12,
      gap: 4,
    },
    name: {
      fontSize: theme.typography.fontSize.sm,
      fontWeight: theme.typography.fontWeight.medium as any,
      color: theme.colors.text,
      textAlign: "center",
      marginTop: 10,
    },
    nameRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      marginTop: 10,
      gap: 3,
      maxWidth: 90,
      paddingHorizontal: 4,
    },
    nameInRow: {
      fontSize: theme.typography.fontSize.sm,
      fontWeight: theme.typography.fontWeight.medium as any,
      color: theme.colors.text,
      textAlign: "center",
      flexShrink: 1,
    },
    reactionBadge: {
      position: "absolute",
      bottom: 20,
      left: 5,
      backgroundColor: theme.colors.surface,
      borderRadius: 10,
      width: 20,
      height: 20,
      justifyContent: "center",
      alignItems: "center",
      borderWidth: 1.5,
      borderColor: theme.colors.primary,
    },
    mentionBadge: {
      position: "absolute",
      bottom: 20,
      left: 5,
      backgroundColor: theme.colors.surface,
      borderRadius: 10,
      width: 20,
      height: 20,
      justifyContent: "center",
      alignItems: "center",
      borderWidth: 1.5,
      borderColor: theme.colors.primary,
    },
    mentionBadgeOffset: {
      left: 28, // Offset when reaction badge is present
    },
    mutedOrb: {
      // No opacity change for muted orbs
    },
    notificationRing: {
      position: "absolute",
      top: 0,
      left: 0,
      width: 72,
      height: 72,
      borderRadius: 36,
      borderWidth: 2,
    },
    notificationRingRounded: {
      // Same bounding box as the orb so straight edges align perfectly.
      // Bumping borderRadius from 18 → 20 makes the ring's corner curve
      // match the orb's visible corner (RN draws borders inward, which
      // makes a same-radius border look "tighter" at the corners).
      position: "absolute",
      top: 0,
      left: 0,
      width: 72,
      height: 72,
      borderRadius: 20,
      borderWidth: 2,
    },
    mutedBadge: {
      position: "absolute",
      top: -2,
      left: 5,
      backgroundColor: theme.colors.surface,
      borderRadius: 10,
      width: 20,
      height: 20,
      justifyContent: "center",
      alignItems: "center",
      borderWidth: 1.5,
      borderColor: "#FF3B30",
    },
  });
