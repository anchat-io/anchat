/**
 * UpgradeRequiredModal
 *
 * Reusable upsell modal shown when a user tries to take an action gated by
 * tier rules (cross-tier DM, group invite, public-group join with whitelist,
 * member cap reached, etc.). Caller supplies a `reason` and optional
 * `requiredTier` so the modal can pick appropriate copy and accent color.
 */

import React, { useCallback } from "react";
import { Pressable, StyleSheet, Text, TouchableWithoutFeedback, View } from "react-native";
import { LockAwareModal } from "@/ui/LockAwareModal";
import { BlurView } from "expo-blur";
import { IconSymbol } from "@/ui";
import { TIER_COLORS, type Tier } from "@/features/subscription";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { plansHref } from "@/features/plans/plansRoute";
import { logger } from "@/infrastructure/logger";
import { useAfterModalDismiss } from "@/shared/hooks/useAfterModalDismiss";
import { copyFor as resolveCopy, type UpgradeReason as Reason } from "./upgradeCopy";

export type UpgradeReason = Reason;

interface UpgradeRequiredModalProps {
  visible: boolean;
  onClose: () => void;
  reason: UpgradeReason;
  /** Tier the user must upgrade TO — the cheapest tier that unlocks the action.
   *  Drives the copy, the accent color, and the plan the Plans screen opens on. Defaults to
   *  Premium when unset. */
  requiredTier?: Tier;
  /** Current user's tier — drives tier-aware copy ("Free accounts…" vs
   *  "Premium accounts…"). Defaults to FREE. */
  currentTier?: Tier;
  /**
   * When this prompt sits on a screen that is itself a modal: the host closes and calls
   * `openPlans` once it has finished closing. The Plans screen is pushed UNDER every open
   * modal, and pushed while one still closes it is black ("View plans"
   * in Create Group).
   */
  onLeaveForPlans?: (openPlans: () => void) => void;
}

export function UpgradeRequiredModal({
  visible,
  onClose,
  onLeaveForPlans,
  reason,
  requiredTier,
  currentTier = "FREE",
}: UpgradeRequiredModalProps) {
  const copy = resolveCopy(reason, currentTier, requiredTier);
  const router = useGuardedRouter();
  const accent = (requiredTier && TIER_COLORS[requiredTier]) || TIER_COLORS.PREMIUM || "#09ced2";

  // The in-app Plans screen, in every build: what it sells is the
  // build's payment channel's.
  // Its own dismissal first: a modal nested in another (Create Group) must be fully gone
  // before its host closes. Closed together, iOS left this one's controller on top, black
  // and taking every touch.
  const selfDismissed = useAfterModalDismiss();
  const handleCta = useCallback(() => {
    const openPlans = () => {
      logger.info("upgrade.plans_opened", { reason, hosted: !!onLeaveForPlans });
      router.push(plansHref(requiredTier === "VIP" ? "VIP" : "PREMIUM"));
    };
    logger.info("upgrade.view_plans_tapped", { reason, hosted: !!onLeaveForPlans });
    // Hosted: this prompt closes, THEN its host closes, THEN the Plans screen opens, each
    // after the one before has finished (`useAfterModalDismiss`).
    // MUTATION: the host closed together with this prompt — a frozen black screen on iOS.
    if (onLeaveForPlans) selfDismissed.then(() => onLeaveForPlans(openPlans));
    else selfDismissed.then(openPlans);
    onClose();
  }, [onClose, onLeaveForPlans, reason, requiredTier, router, selfDismissed]);

  return (
    <LockAwareModal
      visible={visible}
      onDismiss={selfDismissed.onDismiss}
      transparent
      animationType="fade"
      onRequestClose={onClose}
      statusBarTranslucent
    >
      <TouchableWithoutFeedback onPress={onClose}>
        <View style={styles.overlay}>
          <TouchableWithoutFeedback>
            <View style={styles.wrapper}>
              <BlurView intensity={80} tint="dark" style={styles.blurContainer}>
                <View style={styles.container}>
                  <View
                    style={[
                      styles.iconBadge,
                      { backgroundColor: `${accent}26`, borderColor: `${accent}55` },
                    ]}
                  >
                    <IconSymbol name="lock.fill" size={22} color={accent} />
                  </View>
                  <Text style={styles.title}>{copy.title}</Text>
                  <Text style={styles.body}>{copy.body}</Text>

                  <Pressable
                    style={({ pressed }) => [
                      styles.cta,
                      { backgroundColor: accent },
                      pressed && styles.ctaPressed,
                    ]}
                    onPress={handleCta}
                  >
                    <Text style={styles.ctaText}>{copy.cta}</Text>
                    <IconSymbol name="arrow.up.right" size={14} color="#0a0a0a" />
                  </Pressable>

                  {/* The quiet secondary under the upgrade CTA. */}
                  <Pressable
                    style={({ pressed }) => [styles.dismiss, pressed && styles.dismissPressed]}
                    onPress={onClose}
                  >
                    <Text style={styles.dismissText}>Not now</Text>
                  </Pressable>
                </View>
              </BlurView>
            </View>
          </TouchableWithoutFeedback>
        </View>
      </TouchableWithoutFeedback>
    </LockAwareModal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.7)",
    justifyContent: "center",
    alignItems: "center",
    padding: 32,
  },
  wrapper: {
    width: "100%",
    maxWidth: 320,
    borderRadius: 16,
    overflow: "hidden",
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 10 },
    shadowOpacity: 0.5,
    shadowRadius: 20,
    elevation: 20,
  },
  blurContainer: {
    overflow: "hidden",
    borderRadius: 16,
  },
  container: {
    backgroundColor: "rgba(30, 30, 32, 0.88)",
    paddingVertical: 22,
    paddingHorizontal: 22,
    alignItems: "center",
    gap: 12,
  },
  iconBadge: {
    width: 48,
    height: 48,
    borderRadius: 24,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 4,
  },
  title: {
    color: "#FFFFFF",
    fontSize: 17,
    fontWeight: "700",
    textAlign: "center",
    letterSpacing: -0.2,
  },
  body: {
    color: "rgba(255, 255, 255, 0.7)",
    fontSize: 13,
    textAlign: "center",
    lineHeight: 18,
    letterSpacing: -0.1,
    marginBottom: 6,
  },
  cta: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderRadius: 10,
    width: "100%",
  },
  ctaPressed: {
    opacity: 0.85,
  },
  ctaText: {
    color: "#0a0a0a",
    fontSize: 15,
    fontWeight: "700",
  },
  dismiss: {
    paddingVertical: 8,
    paddingHorizontal: 12,
  },
  dismissPressed: {
    opacity: 0.6,
  },
  dismissText: {
    color: "rgba(255, 255, 255, 0.6)",
    fontSize: 14,
    fontWeight: "500",
  },
});
