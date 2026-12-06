/**
 * PullToRefresh Styles
 */

import { StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    container: {
      flex: 1,
      overflow: "hidden",
    },
    content: {
      flex: 1,
    },
    spinnerContainer: {
      position: "absolute",
      left: 0,
      right: 0,
      alignItems: "center",
      zIndex: 100,
      height: 40,
      justifyContent: "center",
    },
    // Android draws by elevation, not zIndex alone: above a cover or a hero card.
    spinnerAbove: {
      zIndex: 1000,
      elevation: 1000,
    },
  });
