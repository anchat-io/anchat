/**
 * A chain's failed balance read, said and retryable: the
 * pattern the NFT tab uses ("Could not load NFTs" + Retry). With rows on screen
 * (the cached balance, or the native one beside a failed token list) it is a small
 * note over them; with nothing to show it is the row itself. Never an empty list
 * drawn as an empty wallet. The words are errorMessages'.
 *
 * Retry answers the tap: while the read runs the
 * button is a small spinner and the note says "Refreshing…", a second tap does
 * nothing, and the note or its absence is the result. `inset` is the row's own
 * side padding, so Retry ends on the same vertical line as the fiat values of the
 * token rows above and below (4 on the wallet home, 0 on the chain page).
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { useTheme } from "@/ui/theme";
import { formatUserError, walletBalanceFailed, walletRelayPaused } from "@/shared/errorMessages";
import { createRetryGate } from "../chainBalanceState";
import { pauseMinutesLeft } from "../relayPause";
import type { ChainBalanceFailure } from "../hooks/useWalletBalance";

interface Props {
  failure: ChainBalanceFailure;
  /** The chain's name, where several chains' notices share a list. */
  chainLabel?: string;
  /** The user's Retry: asks again, backoff ignored once. Settles when the read has. */
  onRetry: () => Promise<void>;
  /** The side padding of the token rows this note sits among. */
  inset: number;
}

export function ChainBalanceNotice({ failure, chainLabel, onRetry, inset }: Props) {
  const { theme } = useTheme();
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // A result can unmount this note (the read succeeded): its busy flag is then moot.
  const gate = useMemo(
    () =>
      createRetryGate(b => {
        if (mounted.current) setBusy(b);
      }),
    [],
  );
  // A paused relay budget offers no Retry before it ends — nothing
  // would be asked — and says how long, counted down a minute at a time until
  // the Retry comes back.
  const resumeAt = failure.kind === "paused" ? failure.resumeAt : null;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (resumeAt === null) return;
    const tick = setInterval(() => setNow(Date.now()), 15_000);
    const end = setTimeout(() => setNow(Date.now()), Math.max(0, resumeAt - Date.now()));
    return () => {
      clearInterval(tick);
      clearTimeout(end);
    };
  }, [resumeAt]);
  const pausedNow = resumeAt !== null && now < resumeAt;
  const text = busy
    ? "Refreshing…"
    : pausedNow
      ? formatUserError(walletRelayPaused(pauseMinutesLeft(resumeAt, now)))
      : failure.kind === "paused"
        ? formatUserError(walletRelayPaused(null))
        : formatUserError(walletBalanceFailed(failure.kind, failure.hasRows));
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        paddingHorizontal: inset,
        paddingVertical: failure.hasRows ? 6 : 16,
        gap: 12,
      }}
    >
      <Text
        style={{
          flex: 1,
          color: theme.colors.textSecondary,
          fontSize: failure.hasRows ? 12 : 14,
        }}
      >
        {chainLabel ? `${chainLabel}: ${text}` : text}
      </Text>
      {pausedNow ? null : (
        <Pressable
          onPress={() => void gate(onRetry)}
          disabled={busy}
          accessibilityRole="button"
          accessibilityLabel="Retry"
          accessibilityState={{ busy, disabled: busy }}
          style={({ pressed }) => [
            {
              minWidth: 64,
              alignItems: "center",
              paddingHorizontal: 14,
              paddingVertical: 6,
              borderRadius: 10,
              backgroundColor: theme.colors.surface,
            },
            pressed && { opacity: 0.6 },
          ]}
        >
          {busy ? (
            <Spinner size={20} tone="muted" />
          ) : (
            <Text style={{ color: theme.colors.text, fontWeight: "600", fontSize: 13 }}>Retry</Text>
          )}
        </Pressable>
      )}
    </View>
  );
}
