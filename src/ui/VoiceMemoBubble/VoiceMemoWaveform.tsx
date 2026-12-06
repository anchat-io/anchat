/**
 * VoiceMemoWaveform Component
 * Displays an animated waveform visualization for voice memos
 */

import React from "react";
import { View } from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { styles } from "./VoiceMemoWaveform.styles";

const BAR_WIDTH = 3;
const BAR_GAP = 2;
const MIN_BAR_HEIGHT = 6;
const MAX_BAR_HEIGHT = 24;
const WAVEFORM_HEIGHT = 24;

// Default waveform pattern when no actual data is available
const DEFAULT_WAVEFORM = [
  0.22, 0.45, 0.31, 0.6, 0.73, 0.4, 0.28, 0.52, 0.75, 0.33, 0.18, 0.48, 0.67, 0.55, 0.23, 0.41,
  0.58, 0.35, 0.62, 0.44, 0.29, 0.51, 0.68, 0.37, 0.56, 0.42, 0.65, 0.39, 0.47, 0.71, 0.34, 0.59,
];

interface VoiceMemoWaveformProps {
  samples?: number[];
  progress: number; // 0-1
  playedColor: string;
  unplayedColor: string;
  width?: number;
}

export function VoiceMemoWaveform({
  samples = DEFAULT_WAVEFORM,
  progress,
  playedColor,
  unplayedColor,
  width,
}: VoiceMemoWaveformProps) {
  // Normalize samples to ensure they're between 0 and 1
  const normalizedSamples = React.useMemo(() => {
    if (!samples || samples.length === 0) return DEFAULT_WAVEFORM;

    const max = Math.max(...samples);
    if (max === 0) return DEFAULT_WAVEFORM;

    return samples.map(value => Math.max(0.08, Math.min(1, value / max)));
  }, [samples]);

  const totalWidth = normalizedSamples.length * (BAR_WIDTH + BAR_GAP) - BAR_GAP;

  return (
    <View style={styles.container}>
      <Svg
        width={width || totalWidth}
        height={WAVEFORM_HEIGHT}
        viewBox={`0 0 ${totalWidth} ${WAVEFORM_HEIGHT}`}
        preserveAspectRatio="none"
      >
        <Defs>
          <LinearGradient id="playedGradient" x1="0" x2="1" y1="0" y2="0">
            <Stop offset="0" stopColor={playedColor} stopOpacity={0.9} />
            <Stop offset="1" stopColor={playedColor} stopOpacity={0.6} />
          </LinearGradient>
        </Defs>

        {normalizedSamples.map((value, index) => {
          const height = MIN_BAR_HEIGHT + value * (MAX_BAR_HEIGHT - MIN_BAR_HEIGHT);
          const x = index * (BAR_WIDTH + BAR_GAP);
          const y = (WAVEFORM_HEIGHT - height) / 2;
          const isPlayed = index / normalizedSamples.length <= progress;

          return (
            <Rect
              key={index}
              x={x}
              y={y}
              rx={BAR_WIDTH / 2}
              width={BAR_WIDTH}
              height={height}
              fill={isPlayed ? "url(#playedGradient)" : unplayedColor}
              opacity={isPlayed ? 1 : 0.4}
            />
          );
        })}
      </Svg>
    </View>
  );
}
