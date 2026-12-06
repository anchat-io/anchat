/**
 * ThemedAlert — the app's alert dialog. Every `showAlert` on Android is drawn
 * with it; on iOS `showAlert` is the system alert.
 *
 * Drawn for `showAlert(...)` by the one host, AlertProvider. A component may
 * also render it directly as a controlled alert (BackgroundPickerModal does,
 * inside its drawer): `onDismiss` must then set `visible` to false.
 *
 * A button's `onPress` runs once the alert is GONE from the screen — its
 * modal's dismissal ended (iOS reports it, `Modal.onDismiss`; on Android the
 * modal is gone when `visible` turns false, so the next tick) — not on a timer:
 * a screen pushed or a modal presented while this one is still dismissing is
 * drawn under it on iOS and shows black.
 */

import React, { useEffect, useRef } from "react";
import {
  View,
  Text,
  Pressable,
  TouchableWithoutFeedback,
  StyleSheet,
  Animated,
  Platform,
  // The one raw Modal outside the call surfaces: an alert asked `aboveCover`
  // belongs ON the in-tree cover it was raised by (the lock's "Forgot PIN?"; the removed-device and admission screens), which LockAwareModal
  // would hide. Every other alert stays in LockAwareModal.
  // eslint-disable-next-line no-restricted-imports
  Modal,
} from "react-native";
import { LockAwareModal } from "@/ui/LockAwareModal";
import { BlurView } from "expo-blur";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import { logger } from "@/infrastructure/logger";
import type { AlertButton } from "@/shared/alert";

export type { AlertButton };

/**
 * How long the dismissal of a hidden alert may take to be reported before its
 * button runs anyway. The alert's own exit is a 150 ms fade, and the modal has
 * no native animation (`animationType="none"`), so iOS reports the dismissal
 * within a frame or two; a second is far past that, and short enough that a
 * button never seems dead. Past it the fact is logged (`alert.hide_unreported`).
 */
const HIDE_REPORT_BOUND_MS = 1000;

interface ThemedAlertProps {
  visible: boolean;
  title: string;
  message?: string;
  buttons?: AlertButton[];
  onDismiss?: () => void;
  /**
   * Whether the alert can be dismissed without answering (default true).
   * Pass false for a question that must be answered — backdrop taps AND the
   * Android back button are ignored; only a button closes it.
   */
  dismissable?: boolean;
  /** Draw above the in-tree covers (see `AlertOptions.aboveCover`). */
  aboveCover?: boolean;
  /**
   * Called once the alert is gone from the screen after a close, with the
   * button that closed it (its onPress has just run), or null when it was
   * closed without one.
   */
  onClosed?: (button: AlertButton | null) => void;
}

export function ThemedAlert({
  visible,
  title,
  message,
  buttons = [{ text: "OK", style: "default" }],
  onDismiss,
  dismissable = true,
  aboveCover = false,
  onClosed,
}: ThemedAlertProps) {
  const hasGlassSupport = isLiquidGlassAvailable();
  const scaleAnim = useRef(new Animated.Value(0.9)).current;
  const opacityAnim = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (visible) {
      Animated.parallel([
        Animated.spring(scaleAnim, {
          toValue: 1,
          damping: 15,
          stiffness: 300,
          useNativeDriver: true,
        }),
        Animated.timing(opacityAnim, {
          toValue: 1,
          duration: 200,
          useNativeDriver: true,
        }),
      ]).start();
    } else {
      scaleAnim.setValue(0.9);
      opacityAnim.setValue(0);
    }
  }, [visible]);

  // What closed the alert, until it is gone: a button, null (closed without
  // one), or undefined (not closing). Read once, when the dismissal ends.
  const closedBy = useRef<AlertButton | null | undefined>(undefined);

  const finishClose = () => {
    const button = closedBy.current;
    if (button === undefined) return;
    closedBy.current = undefined;
    button?.onPress?.();
    onClosed?.(button);
  };

  // Android: the modal is gone once `visible` is false; iOS says so itself
  // (onModalDismiss below), bounded so a report that never comes cannot hold
  // the button's action, or the alerts queued behind it, for ever.
  useEffect(() => {
    if (visible || closedBy.current === undefined) return;
    if (Platform.OS !== "ios") {
      const tick = setTimeout(finishClose, 0);
      return () => clearTimeout(tick);
    }
    const bound = setTimeout(() => {
      if (closedBy.current === undefined) return;
      logger.warn("alert.hide_unreported", { boundMs: HIDE_REPORT_BOUND_MS });
      finishClose();
    }, HIDE_REPORT_BOUND_MS);
    return () => clearTimeout(bound);
    // finishClose reads refs and the latest props; only `visible` decides.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  const onModalDismiss = () => {
    if (Platform.OS === "ios") finishClose();
  };

  const close = (button: AlertButton | null) => {
    if (closedBy.current !== undefined) return;
    closedBy.current = button;
    onDismiss?.();
  };

  const handleButtonPress = (button: AlertButton) => {
    if (closedBy.current !== undefined) return;
    Animated.parallel([
      Animated.timing(scaleAnim, {
        toValue: 0.9,
        duration: 150,
        useNativeDriver: true,
      }),
      Animated.timing(opacityAnim, {
        toValue: 0,
        duration: 150,
        useNativeDriver: true,
      }),
    ]).start(() => {
      // Close first; the button's onPress runs once the alert is gone, so a
      // chained alert, a pushed screen or another modal never meets it.
      close(button);
    });
  };

  const getButtonTextStyle = (style?: AlertButton["style"]) => {
    switch (style) {
      case "destructive":
        return {
          color: "#FF453A",
          fontWeight: "600" as const,
        };
      default:
        return {
          color: "#FFFFFF",
          fontWeight: "600" as const,
        };
    }
  };

  const handleBackdropPress = () => {
    if (!dismissable) return;
    // Find and trigger the cancel button, or just dismiss
    const cancelButton = buttons.find(b => b.style === "cancel");
    if (cancelButton) {
      handleButtonPress(cancelButton);
    } else {
      close(null);
    }
  };

  const AlertModal = aboveCover ? Modal : LockAwareModal;

  return (
    <AlertModal
      visible={visible}
      transparent
      animationType="none"
      // The Android back button closes it as a tap outside does.
      onRequestClose={handleBackdropPress}
      onDismiss={onModalDismiss}
      statusBarTranslucent
    >
      <TouchableWithoutFeedback onPress={handleBackdropPress}>
        <View style={styles.overlay}>
          <Animated.View
            style={[
              styles.alertWrapper,
              {
                opacity: opacityAnim,
                transform: [{ scale: scaleAnim }],
              },
            ]}
            onStartShouldSetResponder={() => true}
          >
            {/* Same surface split every glass component uses (ActionPopupMenu,
                RoomManagement): real liquid glass when the OS offers it, the
                blur+tint approximation otherwise. The dark alertContainer wash
                stays on the blur path only — over a GlassView it would smother
                the material the glass is there to show. */}
            <AlertSurface hasGlassSupport={hasGlassSupport}>
              <View style={[styles.alertBody, !hasGlassSupport && styles.alertContainer]}>
                {/* Content */}
                {(title !== "" || message) && (
                  <View style={styles.contentContainer}>
                    {/* Title */}
                    {title !== "" && (
                      <Text style={[styles.title, { color: "#FFFFFF" }]}>{title}</Text>
                    )}

                    {/* Message */}
                    {message && (
                      <Text style={[styles.message, { color: "rgba(255, 255, 255, 0.7)" }]}>
                        {message}
                      </Text>
                    )}
                  </View>
                )}

                {/* Divider */}
                {(title !== "" || message) && <View style={styles.divider} />}

                {/* Buttons — stack vertically for 3+ buttons OR when any label
                  is long enough to overflow a side-by-side layout (matches
                  iOS native Alert behavior). */}
                {(() => {
                  const isVertical = buttons.length > 2 || buttons.some(b => b.text.length > 10);
                  return (
                    <View
                      style={[styles.buttonContainer, isVertical && styles.buttonContainerVertical]}
                    >
                      {buttons.map((button, index) => (
                        <React.Fragment key={index}>
                          {index > 0 && (
                            <View style={isVertical ? styles.divider : styles.verticalDivider} />
                          )}
                          <Pressable
                            style={({ pressed }) => [
                              styles.button,
                              !isVertical && styles.buttonHorizontal,
                              pressed && styles.buttonPressed,
                            ]}
                            onPress={() => handleButtonPress(button)}
                          >
                            <Text style={[styles.buttonText, getButtonTextStyle(button.style)]}>
                              {button.text}
                            </Text>
                          </Pressable>
                        </React.Fragment>
                      ))}
                    </View>
                  );
                })()}
              </View>
            </AlertSurface>
          </Animated.View>
        </View>
      </TouchableWithoutFeedback>
    </AlertModal>
  );
}

function AlertSurface({
  hasGlassSupport,
  children,
}: {
  hasGlassSupport: boolean;
  children: React.ReactNode;
}) {
  return hasGlassSupport ? (
    <GlassView style={styles.blurContainer} glassEffectStyle="regular">
      {children}
    </GlassView>
  ) : (
    <BlurView intensity={80} tint="dark" style={styles.blurContainer}>
      {children}
    </BlurView>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.7)",
    justifyContent: "center",
    alignItems: "center",
    padding: 32,
  },
  alertWrapper: {
    width: "100%",
    maxWidth: 280,
    borderRadius: 14,
    overflow: "hidden",
    // Shadow
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 10 },
    shadowOpacity: 0.5,
    shadowRadius: 20,
    elevation: 20,
  },
  blurContainer: {
    // Must fill the 280pt wrapper. GlassView sizes to its content rather than
    // stretching like BlurView does, so without this the glass surface shrink-
    // wrapped the text: each line still had textAlign "center", but centred
    // inside a narrow box sitting at the left edge, which read as left-aligned
    // text on Liquid Glass while the blur path looked correctly centred.
    width: "100%",
    overflow: "hidden",
    borderRadius: 14,
  },
  // Applied on BOTH surfaces. BlurView stretches its children, GlassView does
  // not, so without an explicit width the glass path collapsed to content width
  // and the centred text drifted to the left of the alert.
  alertBody: {
    width: "100%",
  },
  alertContainer: {
    backgroundColor: "rgba(30, 30, 32, 0.85)",
  },
  contentContainer: {
    width: "100%",
    // Centre the blocks as well as the glyphs: textAlign alone only centres text
    // WITHIN each Text box, which is not enough if the box itself is narrow.
    alignItems: "center",
    paddingTop: 20,
    paddingBottom: 16,
    paddingHorizontal: 16,
  },
  title: {
    fontSize: 17,
    fontWeight: "600",
    textAlign: "center",
    letterSpacing: -0.2,
    marginBottom: 4,
  },
  message: {
    fontSize: 13,
    textAlign: "center",
    lineHeight: 18,
    letterSpacing: -0.1,
    marginTop: 4,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    width: "100%",
    backgroundColor: "rgba(255, 255, 255, 0.15)",
  },
  verticalDivider: {
    width: StyleSheet.hairlineWidth,
    backgroundColor: "rgba(255, 255, 255, 0.15)",
  },
  buttonContainer: {
    flexDirection: "row",
    minHeight: 44,
  },
  buttonContainerVertical: {
    flexDirection: "column",
  },
  button: {
    paddingVertical: 12,
    alignItems: "center",
    justifyContent: "center",
    minHeight: 44,
  },
  buttonHorizontal: {
    flex: 1,
  },
  buttonPressed: {
    backgroundColor: "rgba(255, 255, 255, 0.08)",
  },
  buttonText: {
    fontSize: 17,
    letterSpacing: -0.2,
  },
});
