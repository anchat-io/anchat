/**
 * One round, icon-only button of the full-screen viewer, on its system's own
 * surface (`chromeSurfaceOf`):
 *
 *   glass     liquid glass. The glass fades by its own animated style, never by
 *             a parent's opacity (a glass view under a fading parent does not
 *             cross-fade); only the icon inside fades by opacity. The glass
 *             draws its own press, so the press target is a plain one.
 *   blur      the system blur in a dark circle, with the motion press.
 *   material  a 40 dp tonal circle in a 48 dp touch target, with the system
 *             ripple and no press motion of ours.
 *
 * The button stays mounted while hidden: its row's `pointerEvents` keeps the
 * taps away (`chromePointerEvents`).
 */
import React, { useEffect } from "react";
import { Pressable as PlainPressable, StyleSheet } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { BlurView } from "expo-blur";
import { GlassView, type GlassEffectStyleConfig } from "expo-glass-effect";
import { IconSymbol, type IconSymbolName } from "@/ui/IconSymbol";
import { Pressable, timingFor, useReducedMotion } from "@/ui/motion";
import { motion } from "@/ui/theme/motion";
import { chromeFadeMs, glassSeconds, type ChromeSurface } from "./viewerChrome";

const ICON_SIZE = 20;
/** The iOS circle (glass and blur). */
const IOS_SIZE = 44;
/** The Material circle, and the margin that makes its touch target 48 dp. */
const MATERIAL_SIZE = 40;
const MATERIAL_MARGIN = 4;

const colors = {
  icon: "#FFFFFF",
  tonal: "rgba(48, 48, 48, 0.88)",
  ripple: "rgba(255, 255, 255, 0.24)",
};

/** The fade of the chrome: an opacity on the motion tokens, 1 shown and 0 hidden. */
export function useChromeFade(shown: boolean) {
  const reduced = useReducedMotion();
  const opacity = useSharedValue(shown ? 1 : 0);
  useEffect(() => {
    opacity.value = withTiming(
      shown ? 1 : 0,
      timingFor(reduced, shown ? motion.duration.normal : motion.duration.fast),
    );
  }, [shown, reduced, opacity]);
  return useAnimatedStyle(() => ({ opacity: opacity.value }));
}

export function ViewerButton({
  icon,
  label,
  surface,
  shown,
  onPress,
}: {
  icon: IconSymbolName;
  /** What a screen reader says; the button shows no word. */
  label: string;
  surface: ChromeSurface;
  shown: boolean;
  onPress: () => void;
}) {
  const reduced = useReducedMotion();
  const fade = useChromeFade(shown);
  const glyph = <IconSymbol name={icon} size={ICON_SIZE} color={colors.icon} />;

  if (surface === "glass") {
    // The glass's own show and hide; its duration is in seconds.
    const glassEffect: GlassEffectStyleConfig = {
      style: shown ? "regular" : "none",
      animate: true,
      animationDuration: glassSeconds(chromeFadeMs(shown, reduced)),
    };
    return (
      <GlassView
        style={styles.iosCircle}
        glassEffectStyle={glassEffect}
        colorScheme="dark"
        isInteractive
      >
        <PlainPressable
          style={styles.fill}
          onPress={onPress}
          accessibilityRole="button"
          accessibilityLabel={label}
        >
          <Animated.View style={fade}>{glyph}</Animated.View>
        </PlainPressable>
      </GlassView>
    );
  }

  if (surface === "blur") {
    return (
      <Animated.View style={fade}>
        <BlurView style={styles.iosCircle} intensity={60} tint="dark">
          <Pressable
            style={styles.fill}
            feedback="opacity"
            onPress={onPress}
            accessibilityRole="button"
            accessibilityLabel={label}
          >
            {glyph}
          </Pressable>
        </BlurView>
      </Animated.View>
    );
  }

  return (
    <Animated.View style={fade}>
      <Pressable
        style={styles.materialCircle}
        feedback="none"
        android_ripple={{ color: colors.ripple }}
        hitSlop={MATERIAL_MARGIN}
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={label}
      >
        {glyph}
      </Pressable>
    </Animated.View>
  );
}

/** The footprint of one button, for a slot that holds none (a received photo has no Delete). */
export function viewerButtonSlot(surface: ChromeSurface): number {
  return surface === "material" ? MATERIAL_SIZE + 2 * MATERIAL_MARGIN : IOS_SIZE;
}

const styles = StyleSheet.create({
  iosCircle: {
    width: IOS_SIZE,
    height: IOS_SIZE,
    borderRadius: IOS_SIZE / 2,
    overflow: "hidden",
  },
  fill: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  materialCircle: {
    width: MATERIAL_SIZE,
    height: MATERIAL_SIZE,
    margin: MATERIAL_MARGIN,
    borderRadius: MATERIAL_SIZE / 2,
    // Holds the ripple inside the circle.
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.tonal,
  },
});
