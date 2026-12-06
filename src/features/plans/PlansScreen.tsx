/**
 * Plans: the plan the
 * account holds, a Premium | VIP control, the shown tier's strongest perks (the
 * rest one tap away), the build's purchase area for that tier, the legal links
 * and what paying tells whom. The purchase area and the privacy sentence are the
 * payment channel's (`@/channels/payments`): the App Store build sells through
 * Apple, the Play build through Google, the APK its own way. This screen is the
 * same in all three and names none of them.
 */
import React, { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { Stack, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useAuthUser } from "@/shared/hooks/useAuthUser";
import { useTheme } from "@/ui/theme";
import { CardWrapper, InnerGlassHeader } from "@/ui";
import { IconSymbol } from "@/ui/IconSymbol";
import { paymentChannel, type PaidTier } from "@/channels/payments";
import { useSubscription } from "@/features/subscription/hooks/useSubscription";
import { TIER_COLORS } from "@/features/subscription/constants";
import type { TierPerk } from "@/features/subscription/tierPerks";
import { LegalLinks } from "./LegalLinks";
import { planCard } from "./planCard";
import { defaultPlanTier, perkIcon, planPerks } from "./plansView";
import { parseWantedTier } from "./plansRoute";

const HEADER_CLEARANCE = 72;
const PAID: readonly PaidTier[] = ["PREMIUM", "VIP"];
const tierName = (t: PaidTier) => (t === "VIP" ? "VIP" : "Premium");

function PerkRow({ perk, accent }: { perk: TierPerk; accent: string }) {
  const { theme } = useTheme();
  return (
    <View style={styles.perkRow}>
      <IconSymbol name={perkIcon(perk)} size={18} color={accent} />
      <Text style={[styles.perk, { color: theme.colors.text }]}>{perk.line}</Text>
    </View>
  );
}

export default function PlansScreen() {
  const router = useGuardedRouter();
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { userId } = useAuthUser();
  const params = useLocalSearchParams<{ tier?: string }>();
  const { tier, tierKnown, subscription, state } = useSubscription(userId || undefined);
  const card = planCard(tier, subscription, state, paymentChannel.lineStatus(subscription));
  // Null until the person picks: the default follows the tier as it resolves.
  const [picked, setPicked] = useState<PaidTier | null>(null);
  const [allPerks, setAllPerks] = useState(false);
  const shown = picked ?? defaultPlanTier(tier, parseWantedTier(params.tier));
  const accent = TIER_COLORS[shown] ?? theme.colors.primary;
  const perks = planPerks(shown);
  const { Paywall } = paymentChannel;
  const muted = { color: theme.colors.textSecondary };

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <Stack.Screen options={{ headerShown: false }} />
      <InnerGlassHeader title="Plans" onBackPress={() => router.back()} />
      {/* Keyboard-aware: the APK's gift code field sat under the keyboard with
          nothing to scroll to. */}
      <KeyboardAwareScrollView
        contentContainerStyle={[styles.content, { paddingTop: insets.top + HEADER_CLEARANCE }]}
        keyboardShouldPersistTaps="handled"
        bottomOffset={KEYBOARD_GAP}
      >
        <CardWrapper style={styles.card}>
          <Text style={[styles.cardTitle, { color: TIER_COLORS[tier] ?? theme.colors.text }]}>
            {card.title}
          </Text>
          <Text style={[styles.body, muted]}>{card.status}</Text>
        </CardWrapper>

        <View
          accessibilityRole="tablist"
          style={[styles.segments, { borderColor: theme.colors.border }]}
        >
          {PAID.map(t => {
            const selected = t === shown;
            const color = TIER_COLORS[t] ?? theme.colors.primary;
            return (
              <Pressable
                key={t}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
                onPress={() => setPicked(t)}
                style={[styles.segment, selected && { backgroundColor: color }]}
              >
                <Text
                  style={[
                    styles.segmentText,
                    { color: selected ? theme.colors.background : theme.colors.text },
                  ]}
                >
                  {tierName(t)}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <View style={styles.perks}>
          {perks.headline.map(perk => (
            <PerkRow key={perk.id} perk={perk} accent={accent} />
          ))}
          {allPerks &&
            perks.rest.map(perk => <PerkRow key={perk.id} perk={perk} accent={accent} />)}
          {perks.rest.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: allPerks }}
              onPress={() => setAllPerks(open => !open)}
              style={styles.seeAll}
            >
              <Text style={[styles.seeAllText, { color: theme.colors.primary }]}>
                {allPerks ? "Show fewer features" : "See all features"}
              </Text>
              <IconSymbol
                name={allPerks ? "chevron.up" : "chevron.down"}
                size={14}
                color={theme.colors.primary}
              />
            </Pressable>
          ) : null}
        </View>

        {userId ? (
          <Paywall userId={userId} tier={tier} tierKnown={tierKnown} selectedTier={shown} />
        ) : null}
        <LegalLinks />
        <Text style={[styles.privacy, muted]}>{paymentChannel.paymentPrivacy}</Text>
      </KeyboardAwareScrollView>
    </View>
  );
}

/** Room kept between the focused field (the gift code) and the keyboard. */
const KEYBOARD_GAP = 24;

const styles = StyleSheet.create({
  container: { flex: 1 },
  content: { paddingHorizontal: 16, paddingBottom: 40, gap: 12 },
  card: { paddingHorizontal: 16, paddingVertical: 12, gap: 2 },
  cardTitle: { fontSize: 16, fontWeight: "700" },
  body: { fontSize: 14, lineHeight: 20 },
  segments: {
    flexDirection: "row",
    borderWidth: 1,
    borderRadius: 12,
    padding: 3,
    gap: 3,
  },
  segment: { flex: 1, borderRadius: 9, paddingVertical: 8, alignItems: "center" },
  segmentText: { fontSize: 15, fontWeight: "700" },
  perks: { gap: 6, paddingHorizontal: 4 },
  perkRow: { flexDirection: "row", alignItems: "center", gap: 10 },
  perk: { flex: 1, fontSize: 15, lineHeight: 20 },
  seeAll: { flexDirection: "row", alignItems: "center", gap: 4, paddingVertical: 4 },
  seeAllText: { fontSize: 14, fontWeight: "600" },
  privacy: { fontSize: 13, lineHeight: 18, marginTop: 4 },
});
