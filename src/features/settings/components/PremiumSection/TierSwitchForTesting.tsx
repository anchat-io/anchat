/**
 * TierSwitchForTesting — the DEVELOPMENT BUILD's tier switch.
 *
 * Lets the owner set his own account's TEST TIER (Free until cleared, Premium or
 * VIP for some days) to test the tier gates on the development namespace: it is the
 * tier, whatever the account's entitlement lines (an App Store sandbox line
 * included) and NFT say, until "Real tier" clears it. Rendered only when
 * `ENV.IS_DEVELOPMENT_VARIANT` (PremiumSection); the function it calls,
 * serverless/subscription-tier-switch, exists on that namespace alone
 * (serverless/development-only.json) and is never deployed to any other namespace.
 *
 * A pick queues the switch (switchTier); the tier shown changes when the
 * server's `subscription.test_tier` reaches this device, through the same tier
 * read as every other tier.
 */

import React, { useCallback, useEffect, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { Pressable } from "@/ui/motion";
import { CardWrapper } from "@/ui";
import { useTheme } from "@/ui/theme";
import { showAlert } from "@/shared/alert";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { logger } from "@/infrastructure/logger";
import {
  switchTier,
  TIER_SWITCH_MAX_DAYS,
  TIER_SWITCH_OP,
  type SwitchableTier,
} from "@/core/use-cases/subscription/switchTier";
import { getTierDisplayName, formatExpiryDate, type Tier } from "@/features/subscription";

const TIERS: Tier[] = ["FREE", "PREMIUM", "VIP"];
const DAY_CHOICES = [1, 7, 14, TIER_SWITCH_MAX_DAYS] as const;

interface Props {
  userId: string;
  tier: Tier;
  /** The row that grants the tier now, if any: its source and end, shown as they are. */
  subscription: { source: string; expires_at: string | null } | null;
}

export function TierSwitchForTesting({ userId, tier, subscription }: Props) {
  const { theme } = useTheme();
  const [days, setDays] = useState<number>(TIER_SWITCH_MAX_DAYS);
  const [queued, setQueued] = useState<Tier | null>(null);
  const infra = useInfra();

  // A switch the server refused for good is said, never left as "switching…".
  useEffect(() => {
    if (!infra) return;
    return infra.emitter.on("outbox_op_failed", payload => {
      const p = payload as { op?: string; code?: string; message?: string; exhausted?: boolean };
      if (p.op !== TIER_SWITCH_OP || p.exhausted) return;
      setQueued(null);
      showAlert("The tier switch was refused", `${p.code ?? "?"}: ${p.message ?? ""}`);
    });
  }, [infra]);

  const handlePick = useCallback(
    async (next: SwitchableTier) => {
      try {
        const infra = getLocalFirstInfra();
        await switchTier(
          {
            userId,
            tier: next,
            days: next === "PREMIUM" || next === "VIP" ? days : undefined,
          },
          { db: infra.db, outbox: infra.outboxRepo },
        );
        // A clear has no tier to wait for: what the lines and the NFT say shows.
        setQueued(next === "CLEAR" ? null : next);
      } catch (err) {
        logger.error("tier_switch.queue_failed", {
          tier: next,
          error: err instanceof Error ? err.message : String(err),
        });
        showAlert("Could not switch the tier", err instanceof Error ? err.message : String(err));
      }
    },
    [userId, days],
  );

  const until = formatExpiryDate(subscription?.expires_at);
  const current =
    `${getTierDisplayName(tier)}` +
    (subscription ? ` · ${subscription.source}${until ? ` until ${until}` : " for life"}` : "");

  return (
    <CardWrapper style={styles.card}>
      <Text style={[styles.title, { color: theme.colors.text }]}>
        Tier for testing (development build only)
      </Text>
      <Text style={[styles.body, { color: theme.colors.textSecondary }]}>
        Now: {current}
        {queued && queued !== tier ? `  ·  switching to ${getTierDisplayName(queued)}…` : ""}
      </Text>

      <Text style={[styles.label, { color: theme.colors.textSecondary }]}>DAYS</Text>
      <View style={styles.row}>
        {DAY_CHOICES.map(d => {
          const on = d === days;
          return (
            <Pressable
              key={d}
              haptic="selection"
              accessibilityRole="button"
              accessibilityState={{ selected: on }}
              onPress={() => setDays(d)}
              style={[
                styles.chip,
                { borderColor: on ? theme.colors.primary : theme.colors.border },
                on && { backgroundColor: theme.colors.primary },
              ]}
            >
              <Text
                style={[
                  styles.chipText,
                  { color: on ? theme.colors.background : theme.colors.text },
                ]}
              >
                {d}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <Text style={[styles.label, { color: theme.colors.textSecondary }]}>SET THE TIER</Text>
      <View style={styles.row}>
        {TIERS.map(t => {
          const on = t === tier;
          return (
            <Pressable
              key={t}
              haptic="selection"
              accessibilityRole="button"
              accessibilityState={{ selected: on }}
              onPress={() => void handlePick(t)}
              style={[
                styles.tierButton,
                { borderColor: on ? theme.colors.primary : theme.colors.border },
                on && { backgroundColor: theme.colors.primary },
              ]}
            >
              <Text
                style={[
                  styles.tierText,
                  { color: on ? theme.colors.background : theme.colors.text },
                ]}
              >
                {getTierDisplayName(t)}
              </Text>
            </Pressable>
          );
        })}
      </View>
      <Pressable
        accessibilityRole="button"
        onPress={() => void handlePick("CLEAR")}
        style={[styles.clearButton, { borderColor: theme.colors.border }]}
      >
        <Text style={[styles.tierText, { color: theme.colors.text }]}>Real tier</Text>
      </Pressable>
      <Text style={[styles.hint, { color: theme.colors.textSecondary }]}>
        The tier set here is the tier, whatever the account's real tier is: Free until cleared,
        Premium and VIP for the days chosen. No subscription is changed. Real tier clears it. Devnet
        only: this never exists on testnet or mainnet.
      </Text>
    </CardWrapper>
  );
}

const styles = StyleSheet.create({
  card: { marginBottom: 12, padding: 16, gap: 8 },
  title: { fontSize: 15, fontWeight: "700" },
  body: { fontSize: 13, lineHeight: 18 },
  label: { fontSize: 11, fontWeight: "600", letterSpacing: 1, marginTop: 4 },
  row: { flexDirection: "row", gap: 8, flexWrap: "wrap" },
  chip: {
    minWidth: 44,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
    alignItems: "center",
  },
  chipText: { fontSize: 13, fontWeight: "600" },
  tierButton: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: "center",
  },
  tierText: { fontSize: 14, fontWeight: "600" },
  clearButton: {
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: "center",
  },
  hint: { fontSize: 11, lineHeight: 15 },
});
