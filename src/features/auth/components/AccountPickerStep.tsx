/**
 * AccountPickerStep Component
 * Shows existing accounts to log in, or message if none found.
 * In-app pattern: glass back button left + glass title pill right, gradient backdrops,
 * swipe-right-to-back gesture.
 *
 * Signing in: the tapped account's avatar, the spinner around it, and
 * under it the step running now. When the sign-in lands, a green ring closes
 * around the avatar inside the handoff before the chats open (`SignInRing`).
 */

import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { UserAvatar } from "@/ui";
import { getTierColor } from "@/features/subscription";
import type { PickerAccount } from "../services/pickerAccounts";
import { useLiquidGlass } from "@/shared/hooks";
import { GlassView } from "expo-glass-effect";
import { LinearGradient } from "expo-linear-gradient";
import React, { useEffect, useMemo, useState } from "react";
import { Pressable as RNPressable, ScrollView, Text, View, StyleSheet } from "react-native";
import { Pressable } from "@/ui/motion";
import { SignInRing } from "./SignInRing";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { runOnJS } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SIGNUP_STEP_LABEL, type SignupStep } from "../services/signupSteps";

interface AccountPickerStepProps {
  accounts: PickerAccount[];
  onAccountTap: (rootId?: string) => void;
  onBack: () => void;
  isLoading?: boolean;
  /** The sign-in step running now, said under the spinner. */
  signupStep?: SignupStep | null;
  error?: string | null;
}

export default function AccountPickerStep({
  accounts,
  onAccountTap,
  onBack,
  isLoading = false,
  signupStep = null,
  error,
}: AccountPickerStepProps) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const supportsGlass = useLiquidGlass();
  // The account tapped: its avatar stays on the sign-in screen. Cleared when the sign-in
  // stops without leaving (an error brings the list back).
  const [tapped, setTapped] = useState<PickerAccount | null>(null);
  const signingIn = isLoading ? tapped : null;
  useEffect(() => {
    if (!isLoading) setTapped(null);
  }, [isLoading]);

  const styles = useMemo(
    () =>
      StyleSheet.create({
        container: { flex: 1, backgroundColor: theme.colors.background },
        scrollView: { flex: 1 },
        scrollContent: {
          paddingHorizontal: theme.spacing.md,
          paddingTop: insets.top + 80,
          paddingBottom: 140,
        },
        header: {
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          zIndex: 50,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingTop: insets.top + 10,
          paddingHorizontal: theme.spacing.md,
          paddingBottom: 16,
          backgroundColor: "transparent",
          gap: 12,
        },
        headerGlassButton: {
          width: 48,
          height: 48,
          borderRadius: 24,
          justifyContent: "center",
          alignItems: "center",
          overflow: "hidden",
        },
        headerButtonContent: {
          width: "100%",
          height: "100%",
          justifyContent: "center",
          alignItems: "center",
        },
        headerTitleGlass: {
          paddingHorizontal: 20,
          paddingVertical: 12,
          borderRadius: 24,
          alignItems: "center",
          justifyContent: "center",
          overflow: "hidden",
        },
        headerTitle: {
          fontSize: 18,
          fontWeight: "600",
          color: theme.colors.text,
        },
        headerBackdrop: {
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          height: 110,
          zIndex: 5,
        },
        footerBackdrop: {
          position: "absolute",
          bottom: 0,
          left: 0,
          right: 0,
          height: 100,
          zIndex: 5,
        },
        accountCard: {
          backgroundColor: "rgba(255,255,255,0.08)",
          borderWidth: 1,
          borderColor: "rgba(255,255,255,0.15)",
          borderRadius: 15,
          paddingVertical: 12,
          paddingHorizontal: 18,
          flexDirection: "row",
          alignItems: "center",
          gap: 14,
          marginBottom: theme.spacing.md,
        },
        accountInfo: { flex: 1 },
        nameRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        accountName: {
          fontSize: 17,
          fontWeight: "600",
          color: theme.colors.text,
        },
        accountUsername: {
          fontSize: 14,
          color: theme.colors.textSecondary,
          marginTop: 2,
        },
        accountWaiting: {
          fontSize: 13,
          color: theme.colors.warning,
          marginTop: 4,
        },
        noAccountsContainer: {
          alignItems: "center",
          paddingVertical: theme.spacing.xl,
          gap: theme.spacing.md,
        },
        loadingOverlay: {
          ...StyleSheet.absoluteFill,
          alignItems: "center",
          justifyContent: "center",
          gap: theme.spacing.md,
        },
        signingInName: {
          fontSize: 20,
          fontWeight: "600",
          color: theme.colors.text,
          maxWidth: "80%",
        },
        noAccountsText: {
          fontSize: theme.typography.fontSize.md,
          color: theme.colors.textSecondary,
          textAlign: "center",
          lineHeight: 22,
        },
        errorText: {
          textAlign: "center",
          color: "rgba(255, 120, 120, 1)",
          fontSize: theme.typography.fontSize.sm,
          marginBottom: theme.spacing.md,
        },
      }),
    [theme, insets.top],
  );

  // Glass back button (left of header)
  const renderBackButton = () => {
    const icon = <IconSymbol name="chevron.left" size={22} color={theme.colors.text} />;
    if (supportsGlass) {
      return (
        <GlassView style={styles.headerGlassButton} glassEffectStyle="regular" isInteractive>
          {/* The glass draws its own press. */}
          <RNPressable
            style={styles.headerButtonContent}
            onPress={onBack}
            accessibilityRole="button"
            accessibilityLabel="Back"
          >
            {icon}
          </RNPressable>
        </GlassView>
      );
    }
    return (
      <View
        style={[
          styles.headerGlassButton,
          {
            backgroundColor: "rgba(28, 28, 30, 0.9)",
            borderWidth: 1,
            borderColor: "rgba(255, 255, 255, 0.1)",
          },
        ]}
      >
        <Pressable
          style={styles.headerButtonContent}
          onPress={onBack}
          feedback="opacity"
          accessibilityRole="button"
          accessibilityLabel="Back"
        >
          {icon}
        </Pressable>
      </View>
    );
  };

  // Glass title pill (right of header)
  const renderTitle = () => {
    const content = <Text style={styles.headerTitle}>Choose an Account</Text>;
    if (supportsGlass) {
      return (
        <GlassView style={styles.headerTitleGlass} glassEffectStyle="regular" isInteractive>
          {content}
        </GlassView>
      );
    }
    return (
      <View
        style={[
          styles.headerTitleGlass,
          {
            backgroundColor: "rgba(28, 28, 30, 0.9)",
            borderWidth: 1,
            borderColor: "rgba(255, 255, 255, 0.1)",
          },
        ]}
      >
        {content}
      </View>
    );
  };

  // Swipe-right gesture to trigger back (when not loading)
  const swipeBackGesture = Gesture.Pan()
    .activeOffsetX(10)
    .failOffsetY([-20, 20])
    .onEnd(event => {
      if (event.translationX > 60 && event.velocityX > 300 && !isLoading) {
        runOnJS(onBack)();
      }
    });

  return (
    <GestureDetector gesture={swipeBackGesture}>
      <View style={styles.container}>
        {/* Scrollable content — passes behind floating header & footer */}
        <ScrollView
          style={styles.scrollView}
          contentContainerStyle={styles.scrollContent}
          showsVerticalScrollIndicator={false}
        >
          {error && <Text style={styles.errorText}>{error}</Text>}

          {!isLoading &&
            accounts.length > 0 &&
            accounts.map((account, index) => (
              <Pressable
                key={account.rootId ?? index}
                style={styles.accountCard}
                onPress={() => {
                  setTapped(account);
                  onAccountTap(account.rootId);
                }}
                haptic="selection"
              >
                {/* Nobody is signed in here, so nothing may be downloaded: the avatar is
                    the local file this device holds for the account's current picture, or none — then the initials. Handing UserAvatar a storage
                    CID and a key, as this once did, started a download no session could
                    authorise. */}
                <UserAvatar
                  displayName={account.displayName || account.username}
                  avatarUrl={account.avatarLocalUri}
                  userId={account.userId}
                  size={52}
                />
                <View style={styles.accountInfo}>
                  <View style={styles.nameRow}>
                    <Text style={styles.accountName}>
                      {account.displayName || account.username}
                    </Text>
                    {account.tier && getTierColor(account.tier) && (
                      <IconSymbol
                        name="checkmark.seal.fill"
                        size={14}
                        color={getTierColor(account.tier)!}
                      />
                    )}
                  </View>
                  <Text style={styles.accountUsername}>@{account.username}</Text>
                  {/* Signed out while this phone waited to be admitted:
                      a tap signs in and lands on that wait. */}
                  {account.waitingLabel ? (
                    <Text style={styles.accountWaiting}>{account.waitingLabel}</Text>
                  ) : null}
                </View>
              </Pressable>
            ))}
        </ScrollView>

        {/* Empty state — centered over the full screen */}
        {!isLoading && accounts.length === 0 && (
          <View style={styles.loadingOverlay} pointerEvents="none">
            <IconSymbol
              name="person.crop.circle.badge.questionmark"
              size={48}
              color={theme.colors.textSecondary}
            />
            <Text style={styles.noAccountsText}>
              No accounts found on this device.{"\n"}Create a new account or import an existing one.
            </Text>
          </View>
        )}

        {/* Fade backdrops at top and bottom */}
        <LinearGradient
          colors={["rgba(0, 0, 0, 0.75)", "rgba(0, 0, 0, 0.45)", "transparent"]}
          locations={[0, 0.4, 1]}
          style={styles.headerBackdrop}
          pointerEvents="none"
        />
        <LinearGradient
          colors={["transparent", "rgba(0, 0, 0, 0.45)", "rgba(0, 0, 0, 0.75)"]}
          locations={[0, 0.4, 1]}
          style={styles.footerBackdrop}
          pointerEvents="none"
        />

        {/* Floating header: back button left, title pill right. Hidden while signing in. */}
        {!isLoading && (
          <View style={styles.header}>
            {renderBackButton()}
            <View style={{ flex: 1 }} />
            {renderTitle()}
          </View>
        )}

        {/* Signing in: the tapped avatar inside the spinner ring, the running step under it. */}
        {isLoading && (
          <View style={styles.loadingOverlay} pointerEvents="none">
            <SignInRing account={signingIn} />
            {signingIn && (
              <Text style={styles.signingInName} numberOfLines={1}>
                {signingIn.displayName || signingIn.username}
              </Text>
            )}
            <Text style={styles.noAccountsText}>
              {signupStep ? SIGNUP_STEP_LABEL[signupStep] : "Signing in…"}
            </Text>
          </View>
        )}
      </View>
    </GestureDetector>
  );
}
