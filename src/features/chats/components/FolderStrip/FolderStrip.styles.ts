import { StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";

/** Height of the chips row itself. */
export const FOLDER_STRIP_HEIGHT = 44;

/**
 * A chip's own height. A constant rather than padding that happens to add up,
 * so the chips cannot drift apart from each other.
 */
const CHIP_HEIGHT = 32;

/**
 * The edge affordance's circle — deliberately SMALLER than a chip.
 *
 * It points past the strip; it is not part of it. At chip size it carried the
 * same weight as the content it refers to, put a second solid primary blob next
 * to the selected chip, and covered more of whatever chip it sits over — a long
 * folder name at the very end can end up unreadable underneath it.
 */
const EDGE_PILL_SIZE = 26;

/**
 * Base margin above the chips, on the surface the spacing was tuned against:
 * iOS with liquid glass.
 *
 * NOT the visible gap. The header's glass panel ends 4pt above where the
 * floating stack's content begins (insets.top + 44 against insets.top + 48), so
 * what the eye measures from the bottom of "Chats" is this margin plus that 4 —
 * 10 here reads as 14 on screen. Below the chips ChatsScreen aims for 12; see
 * ORBS_TOP_SPACING_WITH_STRIP.
 *
 * The final value is the CALLER's (see FOLDER_STRIP_GAP_NON_GLASS): whether the
 * header is a liquid-glass panel is a runtime fact this stylesheet cannot see.
 */
export const FOLDER_STRIP_GAP = 10;

/**
 * Added on Android and on iOS without liquid glass, where the fallback panel
 * sits 1pt differently against the chips than the glass one does.
 */
export const FOLDER_STRIP_GAP_NON_GLASS = 1;

/**
 * The chat list's own top padding already sits ~22pt below where the floating
 * header stack begins — slack that reads as breathing room under the header,
 * but as a hole when the strip is what the list is starting beneath. The strip
 * is a control, and the rows belong just under it.
 *
 * Reclaimed HERE rather than by shrinking FOLDER_STRIP_GAP, because that gap is
 * the space above the chips: taking it back would pull the strip up into the
 * header instead of pulling the list up to the strip.
 */
export const FOLDER_STRIP_LIST_SLACK = 12;

export const createStyles = (_theme: Theme) =>
  StyleSheet.create({
    // marginTop is the caller's — see FOLDER_STRIP_GAP. The height lives on the
    // container rather than the ScrollView because the edge pills are absolute
    // children of it and take their top/bottom from it.
    container: {
      height: FOLDER_STRIP_HEIGHT,
    },
    // Fills that height, so `content`'s alignItems centres the chips in the
    // strip rather than in whatever the chips themselves happen to measure.
    scroll: {
      flex: 1,
    },
    content: {
      paddingHorizontal: 16,
      gap: 8,
      alignItems: "center",
    },
    chip: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      height: CHIP_HEIGHT,
      paddingHorizontal: 14,
      borderRadius: 999,
      maxWidth: 160,
    },
    // The header title panel's two surfaces, verbatim (GlassHeader.styles):
    // liquid glass where the device has it, its solid fallback everywhere else.
    // borderRadius is the chip's own — a pill, not the header's 36.
    chipGlass: {
      borderRadius: 999,
      overflow: "hidden",
    },
    chipGlassInner: {
      backgroundColor: "transparent",
    },
    chipFallback: {
      backgroundColor: "rgba(28, 28, 30, 0.9)",
      borderWidth: 1,
      borderColor: "rgba(255, 255, 255, 0.1)",
    },
    chipText: {
      fontSize: 14,
      fontWeight: "600",
      flexShrink: 1,
    },
    unreadDot: {
      width: 7,
      height: 7,
      borderRadius: 4,
    },
    // Edge-pill placement from RoomSlider, so the two behave as the
    // same control. The ScrollView fills the container and these sit over its
    // ends. The circle is bigger than RoomSlider's 18 — that one is built around
    // a number, and a lone chevron at the same size reads as a speck — and
    // smaller than a chip, for the reasons on EDGE_PILL_SIZE.
    unreadJump: {
      position: "absolute",
      top: 0,
      bottom: 0,
      justifyContent: "center",
      paddingHorizontal: 4,
    },
    unreadJumpLeft: {
      left: 0,
    },
    unreadJumpRight: {
      right: 0,
    },
    unreadJumpPill: {
      alignItems: "center",
      justifyContent: "center",
      width: EDGE_PILL_SIZE,
      height: EDGE_PILL_SIZE,
      borderRadius: EDGE_PILL_SIZE / 2,
    },
  });
