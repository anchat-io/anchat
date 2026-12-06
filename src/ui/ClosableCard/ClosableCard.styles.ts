/**
 * ClosableCard Styles (moved from RequestsRow)
 */

import { StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    // The same width and shape as the trial banner above it (ExpiryBanner:
    // 12pt side margins, 12pt corners, a 1pt border), so the two read as one
    // kind of card. At least 64pt high; the X is a
    // small mark in the top-right corner, with a hitSlop for the finger. The
    // tint and the border colour come from the accent, set in the component.
    row: {
      flexDirection: "row",
      alignItems: "center",
      minHeight: 64,
      marginHorizontal: 12,
      marginVertical: 8,
      borderRadius: 12,
      borderWidth: 1,
    },
    main: {
      flex: 1,
      flexDirection: "row",
      alignItems: "center",
      alignSelf: "stretch",
      gap: 10,
      paddingLeft: 12,
      // The "View" chip clear of the corner X.
      paddingRight: 36,
      paddingVertical: 10,
    },
    mainPressed: {
      opacity: 0.85,
    },
    iconCircle: {
      width: 32,
      height: 32,
      borderRadius: 16,
      alignItems: "center",
      justifyContent: "center",
    },
    text: {
      flex: 1,
      minWidth: 0,
    },
    title: {
      fontSize: 14,
      fontWeight: "700",
      marginBottom: 2,
      color: theme.colors.text,
    },
    detail: {
      fontSize: 12,
      lineHeight: 16,
      color: theme.colors.textSecondary,
    },
    // The trial banner's CTA chip (ExpiryBanner `cta`): the accent fill, set in
    // the component, and the theme's background colour for the text, never white.
    // At most 45% of the card, one line: a notice's own label (up to 32
    // characters, AnChat's group button) would otherwise squeeze the title to
    // nothing. A short label ("View", "Get VIP") is well under the cap and looks
    // as it did.
    cta: {
      paddingHorizontal: 12,
      paddingVertical: 7,
      borderRadius: 8,
      flexShrink: 1,
      maxWidth: "45%",
    },
    ctaText: {
      color: theme.colors.background,
      fontSize: 13,
      fontWeight: "700",
      flexShrink: 1,
    },
    close: {
      position: "absolute",
      top: 6,
      right: 6,
      width: 20,
      height: 20,
      borderRadius: 10,
      alignItems: "center",
      justifyContent: "center",
    },
  });
