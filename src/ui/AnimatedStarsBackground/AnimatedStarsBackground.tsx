import React, { useEffect, useMemo, useRef } from "react";
import { Animated, Dimensions } from "react-native";
import { styles } from "./AnimatedStarsBackground.styles";

const { width, height } = Dimensions.get("window");

// Component to render a single star with its own animation
function Star({
  x,
  y,
  size,
  baseOpacity,
}: {
  x: number;
  y: number;
  size: number;
  baseOpacity: number;
}) {
  const floatAnim = useRef(new Animated.Value(0)).current;
  const floatDuration = useRef(Math.random() * 4000 + 6000).current; // 6-10 seconds
  const floatDelay = useRef(Math.random() * 3000).current;

  useEffect(() => {
    const timer = setTimeout(() => {
      Animated.loop(
        Animated.sequence([
          Animated.timing(floatAnim, {
            toValue: 1,
            duration: floatDuration / 2,
            useNativeDriver: true,
          }),
          Animated.timing(floatAnim, {
            toValue: 0,
            duration: floatDuration / 2,
            useNativeDriver: true,
          }),
        ]),
      ).start();
    }, floatDelay);

    return () => clearTimeout(timer);
  }, [floatAnim, floatDuration, floatDelay]);

  const translateY = floatAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [0, 8], // Subtle up-down movement, 8px
  });

  return (
    <Animated.View
      style={[
        styles.star,
        {
          left: x,
          top: y,
          width: size,
          height: size,
          opacity: baseOpacity,
          transform: [{ translateY }],
        },
      ]}
    >
      {/* Minimal glow - sharp and clean */}
      <Animated.View
        style={[
          styles.glowInner,
          {
            width: size * 2,
            height: size * 2,
            borderRadius: size,
            backgroundColor: "rgba(255, 255, 255, 0.3)",
            position: "absolute",
            top: -size * 0.5,
            left: -size * 0.5,
          },
        ]}
      />
      {/* Bright white star core */}
      <Animated.View
        style={[
          styles.starCore,
          {
            width: size,
            height: size,
            borderRadius: size / 2,
            backgroundColor: "rgba(255, 255, 255, 0.95)",
          },
        ]}
      />
    </Animated.View>
  );
}

export function AnimatedStarsBackground(): React.ReactNode {
  const fadeAnim = useRef(new Animated.Value(0)).current;
  const translateAnim = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    // Fade in animation on mount
    Animated.timing(fadeAnim, {
      toValue: 1,
      duration: 1500,
      useNativeDriver: true,
    }).start();

    // Subtle continuous movement - slower and gentler
    Animated.loop(
      Animated.timing(translateAnim, {
        toValue: 1,
        duration: 120000, // 120 seconds - very slow movement
        useNativeDriver: true,
      }),
    ).start();
  }, [fadeAnim, translateAnim]);

  const translateX = translateAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [0, 30], // Only 30px movement, very subtle
  });

  // Generate stars - using Star component for each
  const stars = useMemo(() => {
    const starArray = [];
    const starCount = 80;

    for (let i = 0; i < starCount; i++) {
      const x = Math.random() * width;
      const y = Math.random() * height;
      const size = Math.random() * 1.5 + 0.8; // 0.8-2.3px - crisp and small
      const baseOpacity = Math.random() * 0.3 + 0.6; // 0.6-0.9 opacity

      starArray.push(<Star key={`star-${i}`} x={x} y={y} size={size} baseOpacity={baseOpacity} />);
    }

    return starArray;
  }, []);

  return (
    <Animated.View
      style={[
        styles.starsBackground,
        {
          opacity: fadeAnim,
          transform: [{ translateX }],
        },
      ]}
      pointerEvents="none"
    >
      {stars}
    </Animated.View>
  );
}
