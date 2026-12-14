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
import { Pressable as PlainPressable, StyleSheet, Text, View } from "react-native";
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

/**
 * Optical centring of the two "box and arrow" symbols on the iOS circles. Their
 * frame centres in the circle, but the box, the part the eye reads, sits low
 * under its arrow: measured on an iPhone, about 2.5 pt under the centre with the
 * whole glyph 1 pt low. Raised half that, as optical centring does. The
 * Material icons draw centred and are left alone.
 */
const IOS_OPTICAL_LIFT: Partial<Record<IconSymbolName, number>> = {
  "square.and.arrow.down": 1.5,
  "square.and.arrow.up": 1.5,
};

/**
 * The Material press: a borderless ripple the size of the circle. A bounded
 * ripple fills its view's rectangle, and the view's own `overflow: "hidden"`
 * clips only its children, never its own ripple, so it showed square.
 */
const MATERIAL_RIPPLE = {
  color: colors.ripple,
  borderless: true,
  radius: MATERIAL_SIZE / 2,
} as const;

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
  const lift = surface === "material" ? 0 : (IOS_OPTICAL_LIFT[icon] ?? 0);
  const glyph = (
    <IconSymbol
      name={icon}
      size={ICON_SIZE}
      color={colors.icon}
      style={lift ? { transform: [{ translateY: -lift }] } : undefined}
    />
  );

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
        android_ripple={MATERIAL_RIPPLE}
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

/**
 * A few words on the viewer's surface — the page counter of a collage ("2 / 5"): the same
 * surface, height and fade as the buttons beside it, so the row reads as one set, and nothing
 * to press. As wide as its words, never narrower than a button.
 */
export function ViewerPill({
  text,
  surface,
  shown,
}: {
  text: string;
  surface: ChromeSurface;
  shown: boolean;
}) {
  const reduced = useReducedMotion();
  const fade = useChromeFade(shown);
  const words = <Text style={styles.pillText}>{text}</Text>;

  if (surface === "glass") {
    // As the glass button: the glass fades by its own style, the words inside by opacity.
    const glassEffect: GlassEffectStyleConfig = {
      style: shown ? "regular" : "none",
      animate: true,
      animationDuration: glassSeconds(chromeFadeMs(shown, reduced)),
    };
    return (
      <GlassView style={styles.iosPill} glassEffectStyle={glassEffect} colorScheme="dark">
        <Animated.View style={fade}>{words}</Animated.View>
      </GlassView>
    );
  }

  if (surface === "blur") {
    return (
      <Animated.View style={fade}>
        <BlurView style={styles.iosPill} intensity={60} tint="dark">
          {words}
        </BlurView>
      </Animated.View>
    );
  }

  return (
    <Animated.View style={fade}>
      <View style={styles.materialPill}>{words}</View>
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
  iosPill: {
    height: IOS_SIZE,
    minWidth: IOS_SIZE,
    borderRadius: IOS_SIZE / 2,
    paddingHorizontal: 14,
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
  },
  materialPill: {
    height: MATERIAL_SIZE,
    minWidth: MATERIAL_SIZE,
    margin: MATERIAL_MARGIN,
    borderRadius: MATERIAL_SIZE / 2,
    paddingHorizontal: 14,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.tonal,
  },
  pillText: {
    color: colors.icon,
    fontSize: 15,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  materialCircle: {
    width: MATERIAL_SIZE,
    height: MATERIAL_SIZE,
    margin: MATERIAL_MARGIN,
    borderRadius: MATERIAL_SIZE / 2,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.tonal,
  },
});
