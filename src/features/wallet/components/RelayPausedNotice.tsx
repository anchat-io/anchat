/**
 * The Recent Activity block while the chain's relay budget is paused
 * (relayPause.ts): "Wallet data paused. Retry in N min",
 * counted down, with no Retry before the end — nothing would be asked — and a
 * Retry once it has ended. The words are errorMessages'.
 */
import React, { useEffect, useState } from "react";
import {
  Pressable,
  Text,
  View,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import { formatUserError, walletRelayPaused } from "@/shared/errorMessages";
import { pauseMinutesLeft } from "../relayPause";

interface Props {
  /** When the pause ends (ms). */
  pausedUntil: number;
  /** Asks again; offered only once the pause has ended. */
  onRetry: () => void;
  containerStyle: StyleProp<ViewStyle>;
  textStyle: StyleProp<TextStyle>;
}

export function RelayPausedNotice({ pausedUntil, onRetry, containerStyle, textStyle }: Props) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 15_000);
    const end = setTimeout(() => setNow(Date.now()), Math.max(0, pausedUntil - Date.now()));
    return () => {
      clearInterval(tick);
      clearTimeout(end);
    };
  }, [pausedUntil]);
  const ended = now >= pausedUntil;
  return (
    <View style={containerStyle}>
      <Text style={textStyle}>
        {formatUserError(walletRelayPaused(ended ? null : pauseMinutesLeft(pausedUntil, now)))}
      </Text>
      {ended ? (
        <Pressable
          onPress={onRetry}
          accessibilityRole="button"
          accessibilityLabel="Retry"
          style={({ pressed }) => [
            {
              paddingHorizontal: 18,
              paddingVertical: 8,
              borderRadius: 10,
              backgroundColor: "rgba(255,255,255,0.1)",
            },
            pressed && { opacity: 0.6 },
          ]}
        >
          <Text style={{ color: "rgba(255,255,255,0.9)", fontWeight: "600", fontSize: 14 }}>
            Retry
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
