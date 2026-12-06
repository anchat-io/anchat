/**
 * Verify Recovery Phrase Step Component
 * Used when existing user logs in on a new device and needs to restore their recovery phrase
 * This is the "paste recovery phrase page" that restores access to the account
 */

import { MnemonicManager, SeedStorage } from "@/data/crypto";
import { humanizeError, formatUserError } from "@/shared/errorMessages";
import { authStore } from "@/state/stores/authStore";
import { computeIdentityHash } from "@rootwallet-io/root";
import { toHex } from "@/data/crypto/utils/encoding";
import { useTheme } from "@/ui/theme";
import { SimpleAuthHeader } from "@/ui/SimpleAuthHeader";
import { acquireScreenCaptureBlock, releaseScreenCaptureBlock } from "@/features/screenshotBlock";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { showAlert } from "@/shared/alert";
import { createStyles } from "./VerifyRecoveryPhraseStep.styles";
import { WordInput } from "./WordInput";

interface VerifyRecoveryPhraseStepProps {
  onVerified: () => void;
  onError: (error: string) => void;
  isExistingUser?: boolean; // Whether user has an account (true for new device login)
  onLogout?: () => Promise<void>; // Optional callback to logout and return to login
}

const CAPTURE_OWNER = "verify-recovery-phrase-step";

export default function VerifyRecoveryPhraseStep({
  onVerified,
  onError,
  isExistingUser = false,
  onLogout,
}: VerifyRecoveryPhraseStepProps) {
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const handleLogoutPress = useCallback(async () => {
    if (onLogout) {
      await onLogout();
    }
  }, [onLogout]);

  // The words typed here are the account: no screenshot or recording while they
  // are on screen, the block the Settings reveal holds.
  useEffect(() => {
    acquireScreenCaptureBlock(CAPTURE_OWNER);
    return () => releaseScreenCaptureBlock(CAPTURE_OWNER);
  }, []);

  const [words, setWords] = useState<string[]>(Array(12).fill(""));
  const [isVerifying, setIsVerifying] = useState(false);

  const handleVerify = useCallback(async () => {
    // Join words and normalize
    const mnemonic = words.filter(w => w.length > 0).join(" ");
    const normalized = MnemonicManager.normalizeMnemonic(mnemonic);

    if (!MnemonicManager.validateMnemonic(normalized)) {
      showAlert("Invalid Phrase", "Please check your recovery phrase and try again.");
      return;
    }

    setIsVerifying(true);
    // The seed of the entered phrase, ONCE, in the native core off the JS thread:
    // the rootId, the comparison with the stored seed and the save all use
    // these bytes. It was derived three times here, synchronously.
    let seed: Uint8Array | null = null;
    try {
      seed = await MnemonicManager.mnemonicToSeed(normalized);
      const rootId = toHex(computeIdentityHash(seed)).substring(0, 16);

      console.log(`[VerifyRecoveryPhraseStep] 🔐 Verifying mnemonic, rootId: ${rootId}`);

      // For existing users on same device, verify mnemonic matches stored seed
      if (isExistingUser) {
        const hasSeed = await SeedStorage.hasSeed(rootId);

        if (hasSeed) {
          const isValid = await SeedStorage.seedMatchesStored(rootId, seed);
          if (!isValid) {
            showAlert(
              "Incorrect Phrase",
              "The recovery phrase you entered doesn't match this wallet's account. Please try again.",
            );
            return;
          }
        } else {
          console.log(
            `[VerifyRecoveryPhraseStep] New device detected, accepting valid BIP-39 recovery phrase`,
          );
        }
      }

      await SeedStorage.saveSeed(rootId, seed);
      await SeedStorage.markSeedConfirmed(rootId);

      // Store rootId in authStore
      authStore.setState({ ...authStore.getState(), rootId });

      console.log(`[VerifyRecoveryPhraseStep] ✅ Mnemonic verified and saved for rootId:${rootId}`);

      // Keep the overlay up — onVerified() triggers async background work
      // (encryption init, key share sync, navigation). The component will
      // unmount when navigation completes, which removes the overlay.
      onVerified();
    } catch (error) {
      console.error("[VerifyRecoveryPhraseStep] Error verifying mnemonic:", error);
      const errorMsg = formatUserError(
        humanizeError(error, {
          message: "Couldn't verify your recovery phrase. Try again.",
          code: "AUTH-012",
        }),
      );
      onError(errorMsg);
      // Only clear the overlay on error so the user can retry
      setIsVerifying(false);
    } finally {
      seed?.fill(0);
    }
  }, [words, isExistingUser, onVerified, onError]);

  const filledWords = words.filter(w => w.length > 0);
  const wordCount = filledWords.length;
  const isValidLength = wordCount === 12;
  const canVerify = isValidLength && !isVerifying;

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.background }}>
      <SimpleAuthHeader title="Restore Your Account" onBackPress={handleLogoutPress} />
      <ScrollView contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false}>
        <View style={styles.container}>
          <Text style={styles.description}>
            {isExistingUser
              ? "Enter your 12-word recovery phrase to restore access to your account and encrypted messages."
              : "Enter your 12-word recovery phrase to restore access to your account."}
          </Text>

          <WordInput words={words} onWordsChange={setWords} disabled={isVerifying} theme={theme} />

          {/* No "I forgot" path: in v2 the identity IS the seed, so a new phrase is
              never this account's. Someone without the words
              leaves, and comes back with another device's approval or the words. */}
          <Text style={styles.helperText}>
            Don't have your recovery phrase? This account can only come back on this phone with the
            words, or when another device that already has it approves this one. Log out to leave it
            as it is.
          </Text>
          {onLogout && (
            <TouchableOpacity style={styles.logoutButton} onPress={handleLogoutPress}>
              <Text style={styles.logoutButtonText}>Log out</Text>
            </TouchableOpacity>
          )}

          <Text style={styles.warning}>
            ⚠️ Your recovery phrase is needed to restore access to your account. Make sure you enter
            it correctly.
          </Text>

          <TouchableOpacity
            style={[styles.verifyButton, !canVerify && styles.verifyButtonDisabled]}
            onPress={handleVerify}
            disabled={!canVerify}
            activeOpacity={0.8}
          >
            {isVerifying ? (
              <Spinner size={20} tone="onPrimary" />
            ) : (
              <Text style={styles.verifyButtonText}>
                {isValidLength ? "Restore Account" : `${wordCount}/12 words entered`}
              </Text>
            )}
          </TouchableOpacity>
        </View>
      </ScrollView>

      {/* Full-screen dark overlay with spinner while verifying */}
      {isVerifying && (
        <View style={overlayStyles.overlay}>
          <Spinner size={36} tone="brand" />
        </View>
      )}
    </View>
  );
}

const overlayStyles = StyleSheet.create({
  overlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: "rgba(0, 0, 0, 0.85)",
    justifyContent: "center",
    alignItems: "center",
    zIndex: 100,
  },
});
