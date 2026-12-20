/**
 * The full-screen viewer's buttons: Close top-right, the page counter top-left (on the
 * buttons' own surface, `ViewerPill`),
 * and at the bottom Delete (the sender's own message), Save and Share. Drawn by
 * both viewers, the image viewer (`MediaViewer`) and the single video's player
 * (`AttachmentBubble`), so the two cannot drift apart again.
 *
 * Presentation only: what a press does is the caller's (save, share and delete
 * stay with the viewer that holds the file).
 *
 * It stays mounted while hidden. `shown` fades the buttons and takes their taps
 * away (`chromePointerEvents`); nothing here mounts or unmounts on it. Close
 * follows `closeShown` alone: the toggle never takes it away. The two rows
 * report their heights, which a video page is laid out between.
 */
import React, { useMemo } from "react";
import { Platform, StyleSheet, View, type LayoutChangeEvent } from "react-native";
import { isLiquidGlassAvailable } from "expo-glass-effect";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { chromePointerEvents, chromeSurfaceOf } from "./viewerChrome";
import { ViewerButton, viewerButtonSlot, ViewerPill } from "./ViewerButton";

export interface MediaViewerChromeProps {
  shown: boolean;
  /** Close: shown once the viewer is presented, whatever `shown` says. */
  closeShown: boolean;
  /** "2 / 5" in a collage; none for a single item. */
  counter?: string | null;
  /** The sender's own message: Delete is offered. */
  canDelete: boolean;
  onClose: () => void;
  onSave: () => void;
  onShare: () => void;
  onDelete: () => void;
  onHeaderLayout?: (height: number) => void;
  onFooterLayout?: (height: number) => void;
}

export function MediaViewerChrome({
  shown,
  closeShown,
  counter,
  canDelete,
  onClose,
  onSave,
  onShare,
  onDelete,
  onHeaderLayout,
  onFooterLayout,
}: MediaViewerChromeProps) {
  const insets = useSafeAreaInsets();
  const surface = useMemo(
    () => chromeSurfaceOf(Platform.OS, Platform.OS === "ios" && isLiquidGlassAvailable()),
    [],
  );
  const pointerEvents = chromePointerEvents(shown);
  const slot = viewerButtonSlot(surface);
  // Hidden, a screen reader skips them as a finger does.
  const a11yHidden = {
    accessibilityElementsHidden: !shown,
    importantForAccessibility: shown ? ("auto" as const) : ("no-hide-descendants" as const),
  };

  return (
    <>
      <View
        style={[
          styles.row,
          styles.header,
          // Android needs extra padding since SafeAreaView doesn't work well in Modals
          { paddingTop: Platform.OS === "android" ? insets.top + 16 : insets.top + 8 },
        ]}
        // The row lets Close take its taps whatever the toggle says; the counter
        // takes none of its own.
        pointerEvents={chromePointerEvents(closeShown)}
        onLayout={(e: LayoutChangeEvent) => onHeaderLayout?.(e.nativeEvent.layout.height)}
      >
        {counter ? (
          <View {...a11yHidden}>
            <ViewerPill text={counter} surface={surface} shown={shown} />
          </View>
        ) : (
          <View style={{ width: slot }} />
        )}
        <View
          pointerEvents={chromePointerEvents(closeShown)}
          accessibilityElementsHidden={!closeShown}
          importantForAccessibility={closeShown ? "auto" : "no-hide-descendants"}
        >
          <ViewerButton
            icon="xmark"
            label="Close"
            surface={surface}
            shown={closeShown}
            onPress={onClose}
          />
        </View>
      </View>

      <View
        style={[
          styles.row,
          styles.footer,
          { paddingBottom: Platform.OS === "android" ? insets.bottom + 24 : insets.bottom + 8 },
        ]}
        pointerEvents={pointerEvents}
        onLayout={(e: LayoutChangeEvent) => onFooterLayout?.(e.nativeEvent.layout.height)}
        {...a11yHidden}
      >
        {canDelete ? (
          <ViewerButton
            icon="trash"
            label="Delete"
            surface={surface}
            shown={shown}
            onPress={onDelete}
          />
        ) : (
          <View style={{ width: slot }} />
        )}
        <ViewerButton
          icon="square.and.arrow.down"
          label="Save"
          surface={surface}
          shown={shown}
          onPress={onSave}
        />
        <ViewerButton
          icon="square.and.arrow.up"
          label="Share"
          surface={surface}
          shown={shown}
          onPress={onShare}
        />
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  row: {
    position: "absolute",
    left: 0,
    right: 0,
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: 16,
  },
  header: {
    top: 0,
    zIndex: 10,
    paddingBottom: 8,
  },
  footer: {
    bottom: 0,
    zIndex: 999,
    paddingTop: 8,
  },
});
