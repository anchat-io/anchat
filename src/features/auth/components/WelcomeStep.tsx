/**
 * WelcomeStep Component
 * First screen: existing account card OR Sign Up / Import
 */

import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { Image } from "expo-image";
import { LinearGradient } from "expo-linear-gradient";
import { Link } from "expo-router";
import React, { useMemo } from "react";
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import pkg from "../../../../package.json";
import { SIGNUP_STEP_LABEL, type SignupStep } from "../services/signupSteps";
import { createStyles } from "./ConnectWalletStep.styles";

interface ExistingAccount {
  username: string;
  displayName?: string;
}

interface WelcomeStepProps {
  onSignUp: () => void;
  onSignIn: () => void;
  onAccountTap: () => void;
  onImportAccount: () => void;
  existingAccount?: ExistingAccount | null;
  isLoading?: boolean;
  isVerifying?: boolean;
  /** The step running now: the line under the spinner says it. */
  signupStep?: SignupStep | null;
  error?: string | null;
  /** Log In was tapped before the phone's accounts were read: the button shows it is loading. */
  signInWaiting?: boolean;
}

export default function WelcomeStep({
  onSignUp,
  onSignIn,
  onAccountTap,
  onImportAccount,
  existingAccount,
  isLoading = false,
  isVerifying = false,
  signupStep = null,
  error,
  signInWaiting = false,
}: WelcomeStepProps) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const isProcessing = isLoading || isVerifying;
  const styles = useMemo(() => createStyles(theme), [theme]);

  const localStyles = useMemo(
    () =>
      StyleSheet.create({
        glowWrapper: {
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          alignItems: "center",
          justifyContent: "flex-start",
          paddingTop: 40,
        },
        glow: {
          width: 360,
          height: 360,
          borderRadius: 180,
          opacity: 0.45,
        },
        logoWrap: {
          alignItems: "center",
          marginTop: 8,
          marginBottom: 18,
        },
        tagline: {
          marginTop: 0,
          fontSize: 18,
          lineHeight: 26,
          letterSpacing: 0.2,
          textAlign: "center",
          color: theme.colors.textSecondary,
          fontWeight: "600",
        },
        card: {
          backgroundColor: "rgba(255,255,255,0.03)",
          borderWidth: 1,
          borderColor: "rgba(255,255,255,0.08)",
          borderRadius: 20,
          padding: 18,
          gap: 12,
        },
        primaryBtn: {
          height: 54,
          borderRadius: 14,
          backgroundColor: theme.colors.primary,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 10,
          shadowColor: theme.colors.primary,
          shadowOffset: { width: 0, height: 6 },
          shadowOpacity: 0.35,
          shadowRadius: 14,
          elevation: 6,
        },
        primaryBtnText: {
          fontSize: 16,
          fontWeight: "700",
          color: "#000",
          letterSpacing: 0.2,
        },
        secondaryBtn: {
          height: 54,
          borderRadius: 14,
          backgroundColor: "transparent",
          borderWidth: 1,
          borderColor: "rgba(255,255,255,0.18)",
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 10,
        },
        secondaryBtnText: {
          fontSize: 15,
          fontWeight: "600",
          color: theme.colors.text,
          letterSpacing: 0.2,
        },
        importLinkRow: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 6,
          paddingVertical: 14,
          marginTop: 4,
        },
        importLinkLabel: {
          fontSize: 13,
          color: theme.colors.textSecondary,
        },
        importLinkAction: {
          fontSize: 13,
          fontWeight: "600",
          color: theme.colors.primary,
        },
        disabledBtn: {
          opacity: 0.5,
        },
        footer: {
          alignItems: "center",
          gap: 6,
          marginTop: 24,
          paddingBottom: Math.max(insets.bottom, 12),
        },
        footerLinkRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        footerLink: {
          fontSize: 12,
          color: theme.colors.textSecondary,
          fontWeight: "500",
        },
        footerVersion: {
          fontSize: 11,
          color: "rgba(255,255,255,0.35)",
          letterSpacing: 0.4,
        },
      }),
    [theme, insets.top, insets.bottom],
  );

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.background }}>
      {/* Ambient gradient glow behind logo */}
      <View style={localStyles.glowWrapper} pointerEvents="none">
        <LinearGradient
          colors={[`${theme.colors.primary}55`, `${theme.colors.primary}00`]}
          style={localStyles.glow}
          start={{ x: 0.5, y: 0.2 }}
          end={{ x: 0.5, y: 1 }}
        />
      </View>

      <ScrollView
        style={styles.container}
        contentContainerStyle={[
          styles.content,
          // A little more space above than below: the block sits just under the middle.
          { paddingTop: insets.top + 64, paddingBottom: insets.top + 24 },
        ]}
        showsVerticalScrollIndicator={false}
      >
        {/* Logo + tagline (hidden during loading) */}
        {!isVerifying && (
          <View style={localStyles.logoWrap}>
            <Image
              source={require("@/assets/images/AnChat_Vertical.png")}
              style={{ width: 160, height: 160 }}
            />
            <Text style={localStyles.tagline}>
              {"Chat without being watched.\nNot even by us."}
            </Text>
          </View>
        )}

        {/* Main CTAs — grouped card */}
        {!isVerifying && (
          <View style={localStyles.card}>
            {/* Log In — primary */}
            <TouchableOpacity
              onPress={onSignIn}
              disabled={isProcessing}
              activeOpacity={0.85}
              style={[localStyles.primaryBtn, isProcessing && localStyles.disabledBtn]}
            >
              {signInWaiting ? (
                <Spinner size={18} tone="onPrimary" />
              ) : (
                <IconSymbol name="lock.fill" size={18} color="#000" />
              )}
              <Text style={localStyles.primaryBtnText}>Log In</Text>
            </TouchableOpacity>

            {/* Create Account — secondary outlined */}
            <TouchableOpacity
              onPress={onSignUp}
              disabled={isProcessing}
              activeOpacity={0.85}
              style={[localStyles.secondaryBtn, isProcessing && localStyles.disabledBtn]}
            >
              <IconSymbol name="person.badge.plus" size={18} color={theme.colors.text as string} />
              <Text style={localStyles.secondaryBtnText}>Create Account</Text>
            </TouchableOpacity>

            {/* Import Account — text link */}
            <TouchableOpacity
              onPress={onImportAccount}
              disabled={isProcessing}
              activeOpacity={0.7}
              style={[localStyles.importLinkRow, isProcessing && localStyles.disabledBtn]}
            >
              <Text style={localStyles.importLinkLabel}>Already have an account?</Text>
              <Text style={localStyles.importLinkAction}>Import →</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* Loading State — full screen */}
        {isVerifying && (
          <View
            style={{ alignItems: "center", justifyContent: "center", paddingVertical: 80, gap: 24 }}
          >
            <Spinner size={36} tone="brand" />
            <Text style={styles.loadingText}>
              {signupStep ? SIGNUP_STEP_LABEL[signupStep] : "Preparing..."}
            </Text>
          </View>
        )}

        {/* Error Display */}
        {error && (
          <View style={styles.errorContainer}>
            <Text style={styles.errorText}>{error}</Text>
          </View>
        )}

        {/* Footer: docs + version */}
        {!isVerifying && (
          <View style={localStyles.footer}>
            <Link style={localStyles.footerLinkRow} href="https://anchat.io/docs">
              <Text style={localStyles.footerLink}>Read the docs </Text>
              {/* It opens outside the app. */}
              <IconSymbol
                name="arrow.up.right.square"
                size={12}
                color={theme.colors.textSecondary as string}
                // Its optical centre on the text's line.
                style={{ transform: [{ translateY: 1.5 }] }}
              />
            </Link>
            <Text style={localStyles.footerVersion}>v{pkg.version}</Text>
          </View>
        )}
      </ScrollView>
    </View>
  );
}
