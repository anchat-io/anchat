/**
 * The ring in a message's status slot while this device uploads its files
 * (no clock while the files go up, only a ring of one fixed size).
 *
 * Its box is `size` square in every state and at every progress: only the
 * stroke moves. A known progress fills the arc from twelve o'clock, clockwise,
 * animated between two reports (`withTiming` on the stroke's dash offset); an
 * unknown one (sealing, waiting for the network, before the first report) is a
 * quarter arc spinning in place (a rotation of the same box). Nothing here is
 * scaled, mounted around another mark, or measured.
 */
import React, { useEffect } from "react";
import Animated, {
  cancelAnimation,
  Easing,
  ReduceMotion,
  useAnimatedProps,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import Svg, { Circle } from "react-native-svg";
import { useReducedMotion } from "@/ui/motion";

const AnimatedCircle = Animated.createAnimatedComponent(Circle);

interface UploadProgressRingProps {
  /** 0..1, or null while how far is not known: the ring spins. */
  progress: number | null;
  color: string;
  /** The ring's outer diameter; its box is this square, whatever the progress. */
  size: number;
}

const STROKE = 1.5;
/** One fill step: long enough to glide between two reports, short enough to keep up. */
const FILL_MS = 400;
/** One turn of the spinning arc. */
const SPIN_MS = 900;
/** The share of the circle the spinning arc covers. */
const SPIN_ARC = 0.25;

export function UploadProgressRing({ progress, color, size }: UploadProgressRingProps) {
  const radius = (size - STROKE) / 2;
  const circumference = 2 * Math.PI * radius;
  const spinning = progress === null;
  // Reduced motion stops every pulse but this one: the spin is the
  // only sign of an upload of unknown progress, so it turns at half speed.
  const reduced = useReducedMotion();
  const target = spinning ? SPIN_ARC : Math.min(1, Math.max(0, progress));

  const filled = useSharedValue(spinning ? SPIN_ARC : 0);
  const turn = useSharedValue(0);

  useEffect(() => {
    filled.value = spinning
      ? SPIN_ARC
      : withTiming(target, { duration: FILL_MS, easing: Easing.out(Easing.quad) });
  }, [filled, spinning, target]);

  useEffect(() => {
    if (!spinning) {
      cancelAnimation(turn);
      turn.value = 0;
      return;
    }
    const spin = {
      duration: reduced ? SPIN_MS * 2 : SPIN_MS,
      easing: Easing.linear,
      reduceMotion: ReduceMotion.Never,
    };
    turn.value = 0;
    turn.value = withRepeat(withTiming(360, spin), -1, false, undefined, ReduceMotion.Never);
    return () => cancelAnimation(turn);
  }, [spinning, turn, reduced]);

  const arcProps = useAnimatedProps(() => {
    "worklet";
    return { strokeDashoffset: circumference * (1 - filled.value) };
  });
  const turnStyle = useAnimatedStyle(() => {
    "worklet";
    return { transform: [{ rotate: `${turn.value}deg` }] };
  });

  return (
    <Animated.View style={[{ width: size, height: size }, turnStyle]}>
      <Svg width={size} height={size}>
        <Circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          stroke={color}
          strokeOpacity={0.3}
          strokeWidth={STROKE}
          fill="none"
        />
        <AnimatedCircle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          stroke={color}
          strokeWidth={STROKE}
          fill="none"
          strokeLinecap="round"
          strokeDasharray={`${circumference} ${circumference}`}
          animatedProps={arcProps}
          // From twelve o'clock, clockwise.
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      </Svg>
    </Animated.View>
  );
}
