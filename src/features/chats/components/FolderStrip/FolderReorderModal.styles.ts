import { StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";

/**
 * A row's fixed height. Slots are computed from it, so a row must never size to
 * its content — a long name is truncated rather than allowed to grow the row
 * and throw every slot below it off.
 */
export const ROW_HEIGHT = 56;
export const ROW_GAP = 8;

// A thumb-sized target for the handle, whatever size the icon draws at.
const HANDLE_WIDTH = 52;

export const createStyles = (_theme: Theme) =>
  StyleSheet.create({
    root: {
      flex: 1,
    },
    hint: {
      paddingHorizontal: 20,
      paddingTop: 12,
      fontSize: 13,
    },
    scroll: {
      flex: 1,
    },
    scrollContent: {
      paddingHorizontal: 20,
      paddingTop: 12,
      paddingBottom: 20,
    },
    row: {
      position: "absolute",
      left: 0,
      right: 0,
      height: ROW_HEIGHT,
    },
    rowInner: {
      flex: 1,
      flexDirection: "row",
      alignItems: "center",
      borderWidth: 1,
      borderRadius: 12,
      paddingLeft: 14,
    },
    rowText: {
      flex: 1,
      fontSize: 16,
    },
    handle: {
      width: HANDLE_WIDTH,
      alignSelf: "stretch",
      alignItems: "center",
      justifyContent: "center",
    },
    // AppModal already keeps its body above the home indicator.
    footer: {
      paddingHorizontal: 20,
      paddingTop: 8,
      paddingBottom: 20,
    },
    // Same call to action as FolderNameModal, so the folder sheets read as one set.
    cta: {
      borderRadius: 12,
      paddingVertical: 16,
      alignItems: "center",
      justifyContent: "center",
    },
    ctaDisabled: {
      opacity: 0.4,
    },
    ctaText: {
      fontSize: 16,
      fontWeight: "600",
      color: "#000000",
    },
  });
