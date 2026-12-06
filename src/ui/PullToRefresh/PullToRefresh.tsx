/**
 * PullToRefresh Component — I-7, pull to sync.
 *
 * iOS: the dial over the list's native bounce. While the finger pulls, the
 * arc fills with it and turns; past the threshold the selection haptic plays
 * (once per drag), and on release the turning `<Spinner>` takes its place until
 * the refresh ends.
 * Android: the native RefreshControl's gesture and threshold (the selection haptic plays
 * when it triggers the refresh, once per pull), with its Material
 * indicator hidden (transparent) and the same turning `<Spinner>` drawn in its
 * place while the refresh runs: the native gesture with the app's own
 * indicator, so the app has one spinner. Every pull-to-refresh in the app
 * goes through this file: a bare `RefreshControl` elsewhere is refused by `one-spinner.test.ts`.
 */

import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  View,
  Platform,
  NativeScrollEvent,
  NativeSyntheticEvent,
  RefreshControl,
} from "react-native";
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  useAnimatedProps,
  useAnimatedScrollHandler,
  useComposedEventHandler,
  withSpring,
  withTiming,
  runOnJS,
  interpolate,
  Extrapolation,
} from "react-native-reanimated";
import Svg, { Circle, Defs, LinearGradient, Stop } from "react-native-svg";
import { useTheme } from "@/ui/theme";
import {
  fireHaptic,
  reducedFade,
  springFor,
  Spinner,
  timingFor,
  useReducedMotion,
} from "@/ui/motion";
import { motion } from "@/ui/theme/motion";
import {
  SWEEP_CIRCUMFERENCE,
  SWEEP_RADIUS,
  SWEEP_STROKE,
  SWEEP_VIEWBOX,
} from "@/ui/motion/spinnerSweep";
import { createStyles } from "./PullToRefresh.styles";
import { dialFrame, pullOf, PULL_THRESHOLD } from "./pullDial";
import { followParent, runOwnedRefresh } from "./refreshCycle";

const AnimatedCircle = Animated.createAnimatedComponent(Circle);

/** The dial's square, in points (the size the old indicator had). */
const DIAL_SIZE = 24;
const DIAL_CENTER = SWEEP_VIEWBOX / 2;
/** Android: where the native indicator rests below `offsetTop`, in points. */
const ANDROID_SPINNER_TOP = 16;

interface PullToRefreshProps {
  refreshing: boolean;
  onRefresh: () => void | Promise<void>;
  offsetTop?: number;
  threshold?: number;
  /**
   * iOS: the scroll offset the list rests at, for a list that sits under a
   * header by `contentInset` (rest = -inset). The pull is read from it. Default 0.
   */
  restOffset?: number;
  /**
   * The child is a reanimated list (`Animated.FlatList`) whose `onScroll`, if
   * any, is a reanimated scroll handler (`useAnimatedScrollHandler`): the pull
   * then runs on the UI thread, composed with that handler. Without it the
   * child is a plain list and the pull reads its JS scroll events.
   */
  animatedList?: boolean;
  children: React.ReactNode;
}

/**
 * Platform switch. The two implementations share nothing but props, and the iOS
 * one calls eleven hooks — which used to sit BELOW an `if (Platform.OS ===
 * "android") return …` in a single component.
 *
 * That was not broken: `Platform.OS` cannot change between renders, so the hook
 * count was constant per device and React never complained. It was one edit
 * away from breaking, though — adding something as ordinary as
 * `if (!children) return null;` above the hooks makes the count variable and
 * React throws "Rendered fewer hooks than expected". Splitting makes each
 * component call its hooks unconditionally, so the hazard cannot be
 * reintroduced by accident.
 *
 * The two bodies below are the original code, moved verbatim.
 */
export function PullToRefresh(props: PullToRefreshProps) {
  return Platform.OS === "android" ? (
    <PullToRefreshAndroid {...props} />
  ) : (
    <PullToRefreshIOS {...props} />
  );
}

// ============================================
// ANDROID: Native RefreshControl
// ============================================
function PullToRefreshAndroid({
  refreshing,
  onRefresh,
  offsetTop = 0,
  children,
}: PullToRefreshProps) {
  const { theme } = useTheme();
  const styles = createStyles(theme);
  const reduced = useReducedMotion();

  /** The latest `refreshing` prop, read when a refresh the pull started ends. */
  const refreshingRef = useRef(refreshing);
  useEffect(() => {
    refreshingRef.current = refreshing;
  }, [refreshing]);
  /**
   * A refresh the pull started is running, held for at least the shortest show:
   * a screen whose refresh ends at once (or never sets its prop) still shows the
   * spinner, as the iOS dial does.
   */
  const [ownRefreshing, setOwnRefreshing] = useState(false);
  const showing = refreshing || ownRefreshing;

  // The native indicator is hidden, not removed: its gesture and threshold stay.
  // The spinner fades in while the refresh runs and is unmounted once faded out.
  const [mounted, setMounted] = useState(false);
  const opacity = useSharedValue(0);
  useEffect(() => {
    if (showing) {
      setMounted(true);
      opacity.value = withTiming(1, timingFor(reduced, motion.duration.normal));
    } else {
      opacity.value = withTiming(0, timingFor(reduced, motion.duration.normal), finished => {
        if (finished) runOnJS(setMounted)(false);
      });
    }
  }, [showing, opacity, reduced]);
  const fadeStyle = useAnimatedStyle(() => ({ opacity: opacity.value }));

  // The native control triggers the refresh once per pull: that is where the selection haptic
  // plays, as the iOS dial's does past its threshold.
  // "light" (Virtual_Key), not "selection": Android's Segment_Tick is so faint, or missing, on
  // many phones that the refresh was felt as no haptic at all (Pixel and Seeker).
  const onNativeRefresh = useCallback(() => {
    fireHaptic("light");
    if (refreshingRef.current) return;
    setOwnRefreshing(true);
    void runOwnedRefresh({
      onRefresh,
      parentRefreshing: () => refreshingRef.current,
      release: () => setOwnRefreshing(false),
      onError: err => console.warn("[PullToRefresh] refresh failed:", err),
    }).finally(() => setOwnRefreshing(false));
  }, [onRefresh]);

  const enhancedChildren = React.Children.map(children, child => {
    if (!React.isValidElement(child)) return child;
    return React.cloneElement(child as React.ReactElement<any>, {
      refreshControl: (
        <RefreshControl
          refreshing={showing}
          onRefresh={onNativeRefresh}
          colors={["transparent"]}
          progressBackgroundColor="transparent"
          progressViewOffset={offsetTop}
        />
      ),
    });
  });

  return (
    <View style={styles.container}>
      {enhancedChildren}
      {/* After the list, and raised: drawn before it, a screen whose content starts at the top
          (a token's cover) painted over the spinner and hid it. */}
      {mounted ? (
        <Animated.View
          style={[
            styles.spinnerContainer,
            styles.spinnerAbove,
            { top: offsetTop + ANDROID_SPINNER_TOP },
            fadeStyle,
          ]}
          pointerEvents="none"
        >
          <Spinner size={DIAL_SIZE} accessibilityLabel="Syncing" />
        </Animated.View>
      ) : null}
    </View>
  );
}

// ============================================
// iOS: the dial over the native bounce
// ============================================
function PullToRefreshIOS({
  refreshing,
  onRefresh,
  offsetTop = 0,
  threshold = PULL_THRESHOLD,
  restOffset = 0,
  animatedList = false,
  children,
}: PullToRefreshProps) {
  const { theme } = useTheme();
  const styles = createStyles(theme);
  const reduced = useReducedMotion();
  const gradientId = `pull-dial-${useId().replace(/:/g, "")}`;

  /** The pull, in points after the resistance; held at rest while refreshing. */
  const pull = useSharedValue(0);
  const isRefreshing = useSharedValue(false);
  /** The threshold was crossed in this drag: its haptic has played. */
  const armed = useSharedValue(false);

  /** The latest `refreshing` prop, read when a refresh the pull started ends. */
  const refreshingRef = useRef(refreshing);
  useEffect(() => {
    refreshingRef.current = refreshing;
  }, [refreshing]);
  /**
   * The turning spinner is drawn: from the moment a refresh holds the dial until
   * the dial has settled back out of sight. It outlives the refresh on purpose, so
   * the spinner fades out as itself and never turns back into the pull dial.
   */
  const [spinnerShown, setSpinnerShown] = useState(false);
  /** The same, for the UI thread: the spinner stays upright and full size while it fades out. */
  const spinning = useSharedValue(false);

  const arm = useCallback(() => fireHaptic("selection"), []);

  const settle = useCallback(
    (to: number, onSettled?: () => void) => {
      "worklet";
      const done = (finished?: boolean) => {
        "worklet";
        if (finished && onSettled) onSettled();
      };
      return reduced
        ? withTiming(to, reducedFade(), done)
        : withSpring(to, springFor(motion.spring.settle), done);
    },
    [reduced],
  );

  /** The spinner has faded out: the next pull draws the dial again. */
  const hideSpinner = useCallback(() => {
    "worklet";
    spinning.value = false;
    runOnJS(setSpinnerShown)(false);
  }, [spinning]);

  // Lets go of a held dial once; a second call (the prop and the pull's own end
  // both report the same end) does not restart the settle.
  const release = useCallback(() => {
    if (!isRefreshing.value) return;
    isRefreshing.value = false;
    pull.value = settle(0, hideSpinner);
  }, [isRefreshing, pull, settle, hideSpinner]);

  // The pull owns the end of the refresh it starts: the dial comes back when
  // `onRefresh` settles, even if the screen's `refreshing` prop never changed.
  const trigger = useCallback(() => {
    if (refreshingRef.current) return;
    setSpinnerShown(true);
    void runOwnedRefresh({
      onRefresh,
      parentRefreshing: () => refreshingRef.current,
      release,
      onError: err => console.warn("[PullToRefresh] refresh failed:", err),
    });
  }, [onRefresh, release]);

  const onPullScroll = useCallback(
    (offsetY: number) => {
      "worklet";
      if (isRefreshing.value) return;
      // A new pull while the last spinner was still fading out: the dial takes over.
      if (spinning.value) hideSpinner();
      const p = pullOf(offsetY - restOffset);
      pull.value = p;
      if (p >= threshold && !armed.value) {
        armed.value = true;
        runOnJS(arm)();
      }
    },
    [isRefreshing, pull, armed, threshold, arm, restOffset, spinning, hideSpinner],
  );

  const onPullRelease = useCallback(
    (offsetY: number) => {
      "worklet";
      armed.value = false;
      if (isRefreshing.value) return;
      if (pullOf(offsetY - restOffset) >= threshold) {
        isRefreshing.value = true;
        spinning.value = true;
        pull.value = settle(threshold * 0.6);
        runOnJS(trigger)();
      } else {
        pull.value = settle(0);
      }
    },
    [armed, isRefreshing, pull, threshold, settle, trigger, restOffset, spinning],
  );

  // A reanimated list: the pull on the UI thread, composed with the list's own handler.
  const pullHandler = useAnimatedScrollHandler(
    {
      onScroll: event => onPullScroll(event.contentOffset.y),
      onEndDrag: event => onPullRelease(event.contentOffset.y),
    },
    [onPullScroll, onPullRelease],
  );
  const only = React.Children.toArray(children)[0];
  const childHandler =
    animatedList && React.isValidElement(only)
      ? ((only.props as { onScroll?: typeof pullHandler }).onScroll ?? null)
      : null;
  const composed = useComposedEventHandler([pullHandler, childHandler]);

  // The screen's refresh ended (or began elsewhere, e.g. a create): the dial follows it.
  useEffect(() => {
    const step = followParent(refreshing, isRefreshing.value);
    if (step === "release") {
      release();
    } else if (step === "hold") {
      isRefreshing.value = true;
      spinning.value = true;
      setSpinnerShown(true);
      pull.value = withTiming(threshold * 0.6, timingFor(reduced, motion.duration.normal));
    }
  }, [refreshing, isRefreshing, pull, threshold, release, reduced, spinning]);

  const dialStyle = useAnimatedStyle(() => {
    const frame = dialFrame(pull.value, threshold);
    const opacity = interpolate(
      pull.value,
      [0, threshold * 0.3, threshold * 0.5],
      [0, 0.5, 1],
      Extrapolation.CLAMP,
    );
    // The turning spinner is drawn upright at full size; only the dial follows the finger.
    if (reduced || isRefreshing.value || spinning.value)
      return { opacity, transform: [{ scale: 1 }, { rotate: "0deg" }] };
    return { opacity, transform: [{ scale: frame.scale }, { rotate: `${frame.rotate}deg` }] };
  });
  const arcProps = useAnimatedProps(() => ({
    strokeDashoffset: SWEEP_CIRCUMFERENCE - dialFrame(pull.value, threshold).dash,
  }));

  const enhancedChildren = React.Children.map(children, child => {
    if (!React.isValidElement(child)) return child;
    if (animatedList) {
      return React.cloneElement(child as React.ReactElement<any>, {
        onScroll: composed,
        scrollEventThrottle: 16,
      });
    }
    const originalProps = child.props as any;
    return React.cloneElement(child as React.ReactElement<any>, {
      onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => {
        onPullScroll(event.nativeEvent.contentOffset.y);
        originalProps.onScroll?.(event);
      },
      onScrollEndDrag: (event: NativeSyntheticEvent<NativeScrollEvent>) => {
        onPullRelease(event.nativeEvent.contentOffset.y);
        originalProps.onScrollEndDrag?.(event);
      },
      scrollEventThrottle: 16,
    });
  });

  return (
    <View style={styles.container}>
      <Animated.View
        style={[styles.spinnerContainer, { top: offsetTop + 10 }, dialStyle]}
        pointerEvents="none"
      >
        {refreshing || spinnerShown ? (
          <Spinner size={DIAL_SIZE} accessibilityLabel="Syncing" />
        ) : (
          <Svg
            width={DIAL_SIZE}
            height={DIAL_SIZE}
            viewBox={`0 0 ${SWEEP_VIEWBOX} ${SWEEP_VIEWBOX}`}
          >
            <Defs>
              <LinearGradient id={gradientId} x1="0" y1="0" x2="1" y2="1">
                <Stop offset="0" stopColor={theme.colors.primary} />
                <Stop offset="1" stopColor={theme.colors.accent} />
              </LinearGradient>
            </Defs>
            <Circle
              cx={DIAL_CENTER}
              cy={DIAL_CENTER}
              r={SWEEP_RADIUS}
              fill="none"
              stroke="rgba(255,255,255,0.08)"
              strokeWidth={SWEEP_STROKE}
            />
            <AnimatedCircle
              cx={DIAL_CENTER}
              cy={DIAL_CENTER}
              r={SWEEP_RADIUS}
              fill="none"
              stroke={`url(#${gradientId})`}
              strokeWidth={SWEEP_STROKE}
              strokeLinecap="round"
              strokeDasharray={`${SWEEP_CIRCUMFERENCE} ${SWEEP_CIRCUMFERENCE}`}
              animatedProps={arcProps}
            />
          </Svg>
        )}
      </Animated.View>
      <View style={styles.content}>{enhancedChildren}</View>
    </View>
  );
}
