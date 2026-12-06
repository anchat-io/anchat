/**
 * The account's prices budget is paused (oh.RelayPrices):
 * "Prices paused. Updated again in N min.", counted down a minute at a time. A
 * row without a price while it lasts is the pause, not a token without one; the
 * prices already shown stay. Nothing to retry: nothing is asked before the end,
 * and the balances are asked again when it ends (useMultiChainBalance). The words
 * are errorMessages'.
 */
import React, { useEffect, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { useTheme } from "@/ui/theme";
import { formatUserError, walletPricesPaused } from "@/shared/errorMessages";
import { pauseMinutesLeft } from "../relayPause";

interface Props {
  /** When the pause ends (ms). */
  pausedUntil: number;
  /** The side padding of the token rows this note sits among. */
  inset: number;
}

export function PricesPausedNotice({ pausedUntil, inset }: Props) {
  const { theme } = useTheme();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(tick);
  }, [pausedUntil]);
  // The hook drops the pause at its end; until then the minutes count down.
  if (now >= pausedUntil) return null;
  return (
    <View style={[styles.row, { paddingHorizontal: inset }]}>
      <Text style={[styles.text, { color: theme.colors.textSecondary }]}>
        {formatUserError(walletPricesPaused(pauseMinutesLeft(pausedUntil, now)))}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { paddingVertical: 6 },
  text: { fontSize: 12 },
});
