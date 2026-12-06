/**
 * InnerGlassHeader Component
 * Specialized glass header for inner screens with back button and title
 * Container is transparent, only the back button has glass effect
 *
 * `overCover` (a profile with a cover): the back button alone, in a dark
 * translucent circle that reads on any picture; no title panel of its own (the profile's
 * title panel comes in on scroll, handed in as `coverTitle`).
 */

import React, { useRef } from "react";
import { View, Text, Animated, Platform, Pressable } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { createStyles } from "./InnerGlassHeader.styles";

interface InnerGlassHeaderProps {
  title: string;
  onBackPress: () => void;
  /** On a profile's cover: a dark circle for the back button, no title panel. */
  overCover?: boolean;
  /** `overCover` only: a title panel beside the back button (the friend's `ProfileTitlePanel`). */
  coverTitle?: React.ReactNode;
}

import { BlurView } from "expo-blur";
import { headerTopInset } from "@/ui/headerTopInset";

export default function InnerGlassHeader({
  title,
  onBackPress,
  overCover = false,
  coverTitle,
}: InnerGlassHeaderProps) {
  const { theme } = useTheme();
  const styles = createStyles(theme);
  const insets = useSafeAreaInsets();
  const hasGlassSupport = isLiquidGlassAvailable();

  const scaleAnim = useRef(new Animated.Value(1)).current;

  const handlePressIn = () => {
    Animated.spring(scaleAnim, {
      toValue: 0.95,
      useNativeDriver: true,
    }).start();
  };

  const handlePressOut = () => {
    Animated.spring(scaleAnim, {
      toValue: 1,
      useNativeDriver: true,
    }).start();
  };

  const GlassButton = (
    <Animated.View style={[styles.backButtonContainer, { transform: [{ scale: scaleAnim }] }]}>
      <Pressable
        style={styles.backButton}
        onPress={onBackPress}
        onPressIn={handlePressIn}
        onPressOut={handlePressOut}
        hitSlop={8}
      >
        <IconSymbol name="chevron.left" size={24} color={theme.colors.text} />
      </Pressable>
    </Animated.View>
  );

  if (overCover) {
    return (
      <View
        style={[styles.container, { paddingTop: headerTopInset(insets.top) }]}
        pointerEvents="box-none"
      >
        <View style={styles.headerContent} pointerEvents="box-none">
          {/* The phone's own button, as the chat header draws it: liquid glass where
              iOS has it, a blur on older iOS, a solid dark disc on Android. */}
          {hasGlassSupport ? (
            <GlassView glassEffectStyle="regular" isInteractive style={styles.glassButton}>
              {GlassButton}
            </GlassView>
          ) : Platform.OS === "android" ? (
            <View style={[styles.glassButton, styles.coverButtonAndroid]}>{GlassButton}</View>
          ) : (
            <BlurView
              intensity={80}
              tint="dark"
              style={[styles.glassButton, styles.coverButtonBlur]}
            >
              {GlassButton}
            </BlurView>
          )}
          {coverTitle ? (
            <View style={styles.coverTitleSlot} pointerEvents="none">
              {coverTitle}
            </View>
          ) : null}
        </View>
      </View>
    );
  }

  return (
    <View style={[styles.container, { paddingTop: headerTopInset(insets.top) }]}>
      <View style={styles.headerContent}>
        {hasGlassSupport ? (
          <GlassView glassEffectStyle="regular" isInteractive style={styles.glassButton}>
            {GlassButton}
          </GlassView>
        ) : (
          <View style={[styles.glassButton, styles.fallbackButton]}>{GlassButton}</View>
        )}
        {hasGlassSupport ? (
          <GlassView glassEffectStyle="regular" isInteractive style={styles.glassContent}>
            <Text style={styles.title}>{title}</Text>
          </GlassView>
        ) : (
          <View style={[styles.glassContent, styles.fallbackContent]}>
            <Text style={styles.title}>{title}</Text>
          </View>
        )}
      </View>
    </View>
  );
}
