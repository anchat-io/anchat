/**
 * A bottom sheet: the scrim, a card that rises from the bottom,
 * drag to dismiss, and ONE exit for every route out.
 *
 * Built on what the app already has, nothing duplicated:
 * - `LockAwareModal`: the sheet can never draw above the app lock;
 * - `ModalScrim`: the one backdrop, faded here by its own wrapper;
 * - `useAfterModalDismiss`: `onClosed` runs once the sheet is really gone (iOS
 *   says so through the Modal's `onDismiss`; on Android the Modal is gone the
 *   tick after it hides), the moment to navigate;
 * - `useModalKeyboardLift`: a field in the card rides above the keyboard.
 *
 * The one exit: a tap on the scrim, Android back, a drag past the threshold and
 * the caller's own close all end in `visible` turning false (the first three
 * ask through `onClose`); that, and only that, runs the exit animation and then
 * hides the Modal. So every route animates the same way and `onClosed` fires
 * once per close.
 *
 * Under reduced motion the card does not travel: card and scrim fade, 100 ms.
 */
import React, { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View, useWindowDimensions } from "react-native";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useModalKeyboardLift } from "@/ui/AppModal/useModalKeyboardLift";
import { LockAwareModal } from "@/ui/LockAwareModal";
import { ModalScrim } from "@/ui/ModalScrim";
import { useTheme } from "@/ui/theme";
import { useAfterModalDismiss } from "@/shared/hooks/useAfterModalDismiss";
import { useAppLockActive } from "@/features/auth/appLock/appLockVisibility";
import { springFor, timingFor, useReducedMotion } from "./reducedMotion";
import { dragAsksToClose, dragTravel, handOverClosed } from "./sheetExit";

export interface SheetModalProps {
  visible: boolean;
  /** Asked to close (scrim, back, drag). The caller turns `visible` false. */
  onClose: () => void;
  /** Runs once the sheet is fully gone: navigate from here, never from `onClose`. */
  onClosed?: () => void;
  /**
   * False: the scrim, back and the drag do not close it; only the caller does
   * (a sheet in the middle of an action that must finish).
   */
  dismissible?: boolean;
  /**
   * Where a drag starts: the whole card, or only the grabber at its top (a card
   * whose content scrolls, so the scroll keeps its own vertical drag).
   */
  dragFrom?: "card" | "grabber";
  accessibilityLabel?: string;
  children: ReactNode;
}

export function SheetModal({
  visible,
  onClose,
  onClosed,
  dismissible = true,
  dragFrom = "card",
  accessibilityLabel,
  children,
}: SheetModalProps) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const lift = useModalKeyboardLift();
  const reduced = useReducedMotion();
  const { height: windowHeight } = useWindowDimensions();
  const { then: afterModalDismiss, onDismiss: onModalDismiss } = useAfterModalDismiss();
  // While the lock is up the Modal is already hidden (LockAwareModal): `onClosed`
  // cannot wait for a dismissal that was reported before it (`handOverClosed`).
  const appLocked = useAppLockActive();
  const appLockedRef = useRef(appLocked);
  appLockedRef.current = appLocked;

  // The Modal stays up through the exit animation; `visible` is the request.
  const [mounted, setMounted] = useState(visible);
  // Read by the exit, which starts on `visible` alone and never on `mounted`.
  const mountedRef = useRef(visible);
  const travel = useSharedValue(reduced ? 0 : windowHeight);
  const cardOpacity = useSharedValue(reduced ? 0 : 1);
  const scrimOpacity = useSharedValue(0);

  // Held by reference: a caller's inline `onClosed` must not restart the animation.
  const onClosedRef = useRef(onClosed);
  onClosedRef.current = onClosed;
  const finishExit = useCallback(() => {
    const closed = onClosedRef.current;
    if (closed) handOverClosed(appLockedRef.current, closed, afterModalDismiss);
    mountedRef.current = false;
    setMounted(false);
  }, [afterModalDismiss]);

  useEffect(() => {
    if (visible) {
      mountedRef.current = true;
      setMounted(true);
      const enter = timingFor(reduced, theme.motion.duration.slow, theme.motion.easing.decelerate);
      scrimOpacity.value = withTiming(1, enter);
      if (reduced) {
        travel.value = 0;
        cardOpacity.value = withTiming(1, enter);
      } else {
        cardOpacity.value = 1;
        travel.value = withTiming(0, enter);
      }
      return;
    }
    if (!mountedRef.current) return;
    const exit = timingFor(reduced, theme.motion.duration.normal, theme.motion.easing.accelerate);
    if (reduced) cardOpacity.value = withTiming(0, exit);
    else travel.value = withTiming(windowHeight, exit);
    scrimOpacity.value = withTiming(0, exit, finished => {
      if (finished) runOnJS(finishExit)();
    });
  }, [visible, reduced, windowHeight, finishExit, theme.motion, travel, cardOpacity, scrimOpacity]);

  const requestClose = useCallback(() => {
    if (dismissible) onClose();
  }, [dismissible, onClose]);

  const settle = springFor(theme.motion.spring.settle);
  const thresholds = {
    dismissDistance: theme.motion.sheet.dismissDistance,
    flingVelocity: theme.motion.sheet.flingVelocity,
  };
  const drag = Gesture.Pan()
    .enabled(dismissible)
    .activeOffsetY(10)
    .failOffsetX([-15, 15])
    .onUpdate(event => {
      travel.value = dragTravel(event.translationY, reduced);
    })
    .onEnd(event => {
      // Back to rest in both cases: a close the caller grants turns `visible`
      // false, and the exit then takes the card down from wherever it is; a close
      // it does not grant leaves the card where it belongs, not stranded halfway.
      if (!reduced) travel.value = withSpring(0, settle);
      if (dragAsksToClose(event.translationY, event.velocityY, thresholds)) {
        runOnJS(requestClose)();
      }
    });

  const scrimStyle = useAnimatedStyle(() => ({ opacity: scrimOpacity.value }));
  const cardStyle = useAnimatedStyle(() => ({
    opacity: cardOpacity.value,
    transform: [{ translateY: travel.value }],
  }));

  const grabber = (
    <View style={styles.grabberZone}>
      <View style={styles.grabber} />
    </View>
  );

  const card = (
    <Animated.View
      style={[
        styles.card,
        {
          backgroundColor: theme.colors.backgroundSecondary,
          paddingBottom: insets.bottom + theme.spacing.md,
          marginBottom: lift,
        },
        cardStyle,
      ]}
      accessibilityViewIsModal
      accessibilityLabel={accessibilityLabel}
    >
      {dragFrom === "grabber" ? (
        <GestureDetector gesture={drag}>{grabber}</GestureDetector>
      ) : (
        grabber
      )}
      {children}
    </Animated.View>
  );

  return (
    <LockAwareModal
      visible={mounted}
      transparent
      animationType="none"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={requestClose}
      onDismiss={onModalDismiss}
    >
      <GestureHandlerRootView style={styles.root}>
        <Animated.View style={[StyleSheet.absoluteFill, scrimStyle]} pointerEvents="none">
          <ModalScrim />
        </Animated.View>
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={requestClose}
          accessibilityRole="button"
          accessibilityLabel="Close"
          disabled={!dismissible}
        />
        {dragFrom === "card" ? <GestureDetector gesture={drag}>{card}</GestureDetector> : card}
      </GestureHandlerRootView>
    </LockAwareModal>
  );
}

/** The card's top edge and its grabber, on the dark theme's surfaces. */
const CARD_EDGE = "rgba(255,255,255,0.1)";
const GRABBER = "rgba(255,255,255,0.25)";

const styles = StyleSheet.create({
  root: {
    flex: 1,
    justifyContent: "flex-end",
  },
  card: {
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: 0,
    borderColor: CARD_EDGE,
    overflow: "hidden",
  },
  grabberZone: {
    alignItems: "center",
    paddingTop: 10,
    paddingBottom: 6,
  },
  grabber: {
    width: 36,
    height: 4,
    borderRadius: 2,
    backgroundColor: GRABBER,
  },
});
