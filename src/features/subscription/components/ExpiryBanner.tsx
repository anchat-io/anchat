/**
 * ExpiryBanner
 *
 * The one expiry banner left above the chat list: a paid subscription in its
 * post-expiry grace window. It needs action now, so it keeps its place. The
 * informational "trial / subscription ends soon" variants moved to the plus
 * button's Notices (`noticesOf`).
 *
 * Tapping opens the in-app Plans screen, in every build: what it
 * sells is the build's payment channel's (the store's in-app purchase, or the
 * APK's own), so the banner never names a way to pay.
 */

import React, { useCallback } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { plansHref } from "@/features/plans/plansRoute";
import type { SubscriptionState, Tier } from "../types";

interface ExpiryBannerProps {
  state: SubscriptionState;
  /** Days from now until the line stops granting (`access_until`). Null for lifetime/none. */
  daysUntilAccessEnds: number | null;
  tier: Tier;
}

export function ExpiryBanner({ state, daysUntilAccessEnds, tier }: ExpiryBannerProps) {
  const { theme } = useTheme();
  const router = useGuardedRouter();

  const handlePress = useCallback(() => {
    router.push(plansHref(tier === "VIP" ? "VIP" : "PREMIUM"));
  }, [router, tier]);

  // Only a line that grants past the end of its period is in GRACE (a crypto
  // line's renewal grace, a store's billing grace): its `access_until` is the
  // grace's end, stored by the server. A trial, a gift or an ADMIN
  // grant has none: ACTIVE straight to EXPIRED.
  if (state !== "GRACE") return null;

  const daysLeftInGrace = daysUntilAccessEnds !== null ? Math.max(0, daysUntilAccessEnds) : 0;
  const display = {
    accent: theme.colors.warning,
    title: "Subscription expired",
    status: `Grace period: ${daysLeftInGrace} day${daysLeftInGrace === 1 ? "" : "s"} left.`,
    action: "Renew to keep your features.",
    cta: "Renew",
  };
  const body = `${display.status} ${display.action}`;
  const containerStyle = {
    backgroundColor: `${display.accent}1F`,
    borderColor: `${display.accent}66`,
  };

  const inner = (
    <>
      <View style={[styles.iconCircle, { backgroundColor: `${display.accent}33` }]}>
        <IconSymbol name="exclamationmark.triangle" size={16} color={display.accent} />
      </View>
      <View style={styles.text}>
        <Text style={[styles.title, { color: theme.colors.text }]} numberOfLines={1}>
          {display.title}
        </Text>
        <Text style={[styles.body, { color: theme.colors.textSecondary }]} numberOfLines={2}>
          {body}
        </Text>
      </View>
      <View style={[styles.cta, { backgroundColor: display.accent }]}>
        <Text style={styles.ctaText}>{display.cta}</Text>
      </View>
    </>
  );

  return (
    <Pressable
      onPress={handlePress}
      style={({ pressed }) => [styles.container, containerStyle, { opacity: pressed ? 0.85 : 1 }]}
    >
      {inner}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  container: {
    marginHorizontal: 12,
    marginVertical: 8,
    paddingVertical: 10,
    paddingHorizontal: 12,
    borderRadius: 12,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  iconCircle: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  text: {
    flex: 1,
    minWidth: 0,
  },
  title: {
    fontSize: 14,
    fontWeight: "700",
    marginBottom: 2,
  },
  body: {
    fontSize: 12,
    lineHeight: 16,
  },
  cta: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
  },
  ctaText: {
    color: "#0a0a0a",
    fontSize: 13,
    fontWeight: "700",
  },
});
