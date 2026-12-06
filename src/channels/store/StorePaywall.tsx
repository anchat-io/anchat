/**
 * The store builds' purchase area,
 * for the tier the Plans screen's Premium | VIP control
 * shows: one card per period the store sells (its price, the per-month figure,
 * the yearly saving), one button that says exactly what it buys (or starts the
 * store's free trial), Restore purchases, Manage subscription and the renewal
 * terms. The legal links follow it on the screen. Nothing here names another way
 * to pay.
 */
import React, { useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { useTheme } from "@/ui/theme";
import { showAlert } from "@/shared/alert";
import { useSubscription } from "@/features/subscription/hooks/useSubscription";
import { TIER_COLORS } from "@/features/subscription/constants";
import type { PaywallProps } from "../types";
import { PAYWALL_COPY, periodLabel, storeRenewalTerms } from "./copy";
import { holdsLineOf, planOffers, type PlanOffer } from "./paywallPlan";
import {
  DEFAULT_PERIOD,
  bestValueBadge,
  buyButton,
  offersOfTier,
  perMonthLabel,
  selectedOffer,
  yearlySavePercent,
} from "./plansView";
import type { PlanPeriod, StoreKind } from "./products";
import { runningBundleId } from "./session";
import { useStorePaywall } from "./useStorePaywall";

function PeriodCard({
  offer,
  selected,
  badge,
  accent,
  onSelect,
}: {
  offer: PlanOffer;
  selected: boolean;
  badge: string | null;
  accent: string;
  onSelect: () => void;
}) {
  const { theme } = useTheme();
  const { priced } = offer;
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ selected }}
      onPress={onSelect}
      style={[
        styles.period,
        {
          backgroundColor: theme.colors.surface,
          borderColor: selected ? accent : theme.colors.border,
          borderWidth: selected ? 2 : 1,
        },
      ]}
    >
      <View style={styles.periodText}>
        <View style={styles.periodHead}>
          <Text style={[styles.periodTitle, { color: theme.colors.text }]}>
            {periodLabel(priced.plan.period)}
          </Text>
          {badge ? (
            <View style={[styles.badge, { backgroundColor: accent }]}>
              <Text style={[styles.badgeText, { color: theme.colors.background }]}>{badge}</Text>
            </View>
          ) : null}
        </View>
        <Text style={[styles.perMonth, { color: theme.colors.textSecondary }]}>
          {perMonthLabel(priced)}
        </Text>
      </View>
      <Text style={[styles.periodPrice, { color: theme.colors.text }]}>{priced.displayPrice}</Text>
    </Pressable>
  );
}

export function makeStorePaywall(store: StoreKind) {
  return function StorePaywall({ userId, selectedTier }: PaywallProps) {
    const { theme } = useTheme();
    const { subscription } = useSubscription(userId);
    const { plans, loadFailed, busy, message, clearMessage, buy, restore, manage } =
      useStorePaywall(store);
    // What a purchase, a restore or a failure has to say is an alert, not a
    // line in the page ("Thank you" sat under the button).
    useEffect(() => {
      if (!message) return;
      showAlert(message.title, message.text);
      clearMessage();
    }, [message, clearMessage]);
    const [period, setPeriod] = useState<PlanPeriod>(DEFAULT_PERIOD);
    const offers = useMemo(
      () => (plans ? planOffers(store, runningBundleId(), plans, subscription, Date.now()) : null),
      [plans, subscription],
    );
    const tierOffers = offers ? offersOfTier(offers, selectedTier) : null;
    const chosen = tierOffers ? selectedOffer(tierOffers, period) : null;
    const badge = plans ? bestValueBadge(yearlySavePercent(plans, selectedTier)) : null;
    const button = chosen ? buyButton(chosen) : null;
    const accent = TIER_COLORS[selectedTier] ?? theme.colors.primary;
    const held = holdsLineOf(store, subscription);
    const manageId =
      store === "google" ? (subscription?.store_product_id?.split(":")[0] ?? null) : null;
    const muted = { color: theme.colors.textSecondary };

    return (
      <View style={styles.container}>
        {!offers && !loadFailed && (
          <View style={styles.loading}>
            <Spinner size={20} tone="brand" />
            <Text style={muted}>{PAYWALL_COPY.loadingPrices}</Text>
          </View>
        )}
        {(loadFailed || tierOffers?.length === 0) && (
          <Text style={muted}>{PAYWALL_COPY.noPlans}</Text>
        )}
        {tierOffers?.map(offer => (
          <PeriodCard
            key={offer.priced.plan.period}
            offer={offer}
            selected={offer === chosen}
            badge={offer.priced.plan.period === "1y" ? badge : null}
            accent={accent}
            onSelect={() => setPeriod(offer.priced.plan.period)}
          />
        ))}
        {chosen && button ? (
          <Pressable
            accessibilityRole="button"
            disabled={!button.enabled || busy !== null}
            onPress={() => void buy(chosen.priced)}
            style={[
              styles.buy,
              { backgroundColor: accent, opacity: button.enabled && busy === null ? 1 : 0.5 },
            ]}
          >
            {busy === "buy" ? (
              <Spinner size={20} tone="onPrimary" />
            ) : (
              <Text style={[styles.buyText, { color: theme.colors.background }]}>
                {button.label}
              </Text>
            )}
          </Pressable>
        ) : null}
        {button?.note ? <Text style={[styles.note, muted]}>{button.note}</Text> : null}
        <View style={styles.actions}>
          <Pressable disabled={busy !== null} onPress={() => void restore()}>
            <Text style={[styles.link, { color: theme.colors.primary }]}>
              {PAYWALL_COPY.restore}
            </Text>
          </Pressable>
          {held && (
            <Pressable onPress={() => void manage(manageId)}>
              <Text style={[styles.link, { color: theme.colors.primary }]}>
                {PAYWALL_COPY.manage}
              </Text>
            </Pressable>
          )}
        </View>
        <Text style={[styles.terms, muted]}>{storeRenewalTerms(store)}</Text>
      </View>
    );
  };
}

const styles = StyleSheet.create({
  container: { gap: 8 },
  loading: { flexDirection: "row", alignItems: "center", gap: 8 },
  period: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 12,
  },
  periodText: { flex: 1, gap: 2 },
  periodHead: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
  periodTitle: { fontSize: 15, fontWeight: "600" },
  perMonth: { fontSize: 13 },
  periodPrice: { fontSize: 16, fontWeight: "700" },
  badge: { borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2 },
  badgeText: { fontSize: 11, fontWeight: "700" },
  buy: {
    marginTop: 4,
    borderRadius: 12,
    minHeight: 48,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 16,
  },
  buyText: { fontSize: 16, fontWeight: "700", textAlign: "center" },
  note: { fontSize: 13, textAlign: "center" },
  actions: { flexDirection: "row", gap: 20, flexWrap: "wrap", marginTop: 4 },
  link: { fontSize: 15, fontWeight: "600" },
  terms: { fontSize: 12, lineHeight: 17 },
});
