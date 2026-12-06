/**
 * AppModal — the app's standard full-screen modal shell.
 *
 * This is the SAME proven presentation CreateGroupModal uses (a plain RN core
 * `<Modal>`, slide animation, fullScreen on iOS, hardware-back via
 * `onRequestClose`), extracted so every in-app modal shares one implementation.
 *
 * Why NOT react-native-actions-sheet (the old GlassBottomDrawer): actions-sheet
 * renders in a global portal mounted at the app root — OUTSIDE the navigator and
 * OUTSIDE the data-provider tree. That decoupling caused two bugs:
 *   1. On Android the sheet's Dialog is attached to the Activity window, not the
 *      screen, so it lingered / stacked when its host screen was navigated away.
 *   2. Its content rendered outside the providers ("useSummariesContext must be
 *      used within a SummariesProvider").
 * A core `<Modal>` is declarative and bound to its host screen's React tree, so
 * it tears down with the screen exactly like iOS — no portal, no lingering.
 */

import React, { ReactNode, useMemo } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { LockAwareModal } from "@/ui/LockAwareModal";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme } from "@/ui/theme";

interface AppModalProps {
  visible: boolean;
  onClose: () => void;
  /**
   * Optional standard header: the title on the left, a "Close" button on the
   * right (what GlassBottomDrawer rendered). Omit it to supply a fully custom
   * header as the first child (e.g. CreateGroupModal's multi-step header).
   */
  title?: string;
  /**
   * Forwarded to the underlying Modal. Fires once the modal has actually been
   * presented — the only reliable moment to touch focus inside it, since a
   * `focus()` issued while the window is still being presented is dropped.
   */
  onShow?: () => void;
  /** Forwarded to the underlying Modal: iOS says here that the dismissal has finished. */
  onDismiss?: () => void;
  children: ReactNode;
}

export function AppModal({ visible, onClose, title, onShow, onDismiss, children }: AppModalProps) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const styles = useMemo(() => createStyles(theme), [theme]);

  return (
    <LockAwareModal
      visible={visible}
      animationType="slide"
      // iOS: fullScreen (not pageSheet) so it can't be swiped down to dismiss —
      // matches CreateGroupModal. Android has no swipe-to-dismiss to begin with.
      presentationStyle={Platform.OS === "ios" ? "fullScreen" : undefined}
      onRequestClose={onClose}
      onShow={onShow}
      onDismiss={onDismiss}
    >
      <View style={[styles.root, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
        {title != null && (
          <View style={styles.header}>
            <Text style={styles.title}>{title}</Text>
            <Pressable style={styles.closeButton} onPress={onClose} hitSlop={8}>
              <Text style={styles.closeButtonText}>Close</Text>
            </Pressable>
          </View>
        )}
        <View style={styles.body}>{children}</View>
      </View>
    </LockAwareModal>
  );
}

function createStyles(theme: any) {
  return StyleSheet.create({
    root: {
      flex: 1,
      // fullScreen on iOS (and the Android Modal) draws under the status bar and
      // nav bar, so the insets are reserved by the caller-level padding above.
      backgroundColor: theme.colors.background,
    },
    header: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      paddingHorizontal: 20,
      paddingTop: 16,
      paddingBottom: 16,
      borderBottomWidth: 1,
      borderBottomColor: "rgba(255, 255, 255, 0.1)",
    },
    title: {
      fontSize: 18,
      fontWeight: "600",
      color: theme.colors.text,
    },
    closeButton: {
      borderRadius: 8,
      paddingHorizontal: 12,
      paddingVertical: 8,
      backgroundColor: theme.colors.surface,
    },
    closeButtonText: {
      fontSize: 16,
      fontWeight: "600",
      color: theme.colors.text,
    },
    body: {
      flex: 1,
    },
  });
}
