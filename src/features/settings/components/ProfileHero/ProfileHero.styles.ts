import { StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";
import { OWN_HERO_AVATAR_SIZE } from "@/ui/ProfileCover";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    uploadingOverlay: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      borderRadius: OWN_HERO_AVATAR_SIZE / 2,
      backgroundColor: "rgba(0,0,0,0.5)",
      justifyContent: "center",
      alignItems: "center",
    },
    // The profile's state, said under the identity (never an empty profile).
    stateLine: {
      marginTop: 10,
      fontSize: 13,
      lineHeight: 18,
      color: theme.colors.textSecondary,
    },
    copiedOverlay: {
      position: "absolute",
      top: "40%",
      alignSelf: "center",
      paddingHorizontal: 20,
      paddingVertical: 10,
      borderRadius: 20,
      backgroundColor: "rgba(0,0,0,0.8)",
      zIndex: 1000,
    },
    copiedText: {
      color: "#FFFFFF",
      fontSize: 14,
      fontWeight: "600",
    },
  });
