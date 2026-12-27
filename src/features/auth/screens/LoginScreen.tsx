/**
 * Login Screen
 * Uses embedded Root Wallet for auth
 */

import { useTheme } from "@/ui/theme";
import { useAccount } from "@rootwallet-io/root/react";
import { useLocalSearchParams } from "expo-router";
import React, { useEffect, useMemo, useRef } from "react";
import {
  Animated,
  BackHandler,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  Text,
  View,
} from "react-native";
import { AvatarForm } from "../components/AvatarForm";
import { BioForm } from "../components/BioForm";
import WelcomeStep from "../components/WelcomeStep";
import SignupNoticeStep from "../components/SignupNoticeStep";
import AccountPickerStep from "../components/AccountPickerStep";
import RestoreMnemonicStep from "../components/RestoreMnemonicStep";
import ImportChoiceStep from "@/features/deviceLink/components/ImportChoiceStep";
import LinkAcceptStep from "@/features/deviceLink/components/LinkAcceptStep";
import MnemonicStep from "../components/MnemonicStep";
import { NameForm } from "../components/NameForm";
import { OpenedLinkNotice } from "../components/OpenedLinkNotice";
import { RemovedDeviceNotice } from "../components/RemovedDeviceNotice";
import { UsernameForm } from "../components/UsernameForm";
import VerifyRecoveryPhraseStep from "../components/VerifyRecoveryPhraseStep";
import { useAuthFlow } from "../hooks/useAuthFlow";
import { ACCOUNT_PICKER_PARAM, WORDS_PARAM } from "../loginRoutes";
import { createStyles } from "./LoginScreen.styles";
import { authStore } from "@/state/stores/authStore";
import { removedDeviceNotice } from "@/state/stores/removedDeviceNotice";

export default function LoginScreen() {
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const { activeAccount } = useAccount();

  const {
    step,
    connectedAddress,
    error,
    isVerifying,
    signupStepNow,
    walletSignature,
    generatedMnemonic,
    generatedSeed,
    existingAccount,
    wordsFor,
    handleForgetAccount,
    signInWaiting,
    handleBeginSignUp,
    handleSignupNotice,
    handleSignIn,
    handleAccountTap,
    handleImportAccount,
    handleRestoreMnemonic,
    handleChooseTypedPhrase,
    handleChooseLinkScan,
    handleLinkedImport,
    handleUsernameSubmit,
    handleNameSubmit,
    handleAvatarSubmit,
    handleBioSubmit,
    isUploadingAvatar,
    registeredUsername,
    handleError,
    handleMnemonicConfirmed,
    handleRecoveryConfirmed,
    handleBackPress,
    handleLogout,
  } = useAuthFlow();

  // "Use another account" on the admission cover lands on the
  // account picker: the waiting account is one of its rows, the other accounts
  // beside it, and Create / Import one step back, as always.
  // The reset of a phone store that could not be opened lands on the typed 12 words.
  const { open } = useLocalSearchParams<{ open?: string }>();
  const openedPicker = useRef(false);
  useEffect(() => {
    if (openedPicker.current) return;
    if (open === ACCOUNT_PICKER_PARAM) {
      openedPicker.current = true;
      handleSignIn();
    } else if (open === WORDS_PARAM) {
      openedPicker.current = true;
      handleChooseTypedPhrase();
    }
  }, [open, handleSignIn, handleChooseTypedPhrase]);

  // Android's back, the gesture or the key, is this screen's own back: unheard,
  // it went to the system, which closed the app from the account picker. A
  // step with no step behind it (the welcome) leaves it to the system; a
  // sign-in under way is not left half-done.
  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () =>
      isVerifying ? true : handleBackPress(),
    );
    return () => sub.remove();
  }, [handleBackPress, isVerifying]);

  // The removed-device notice is told once: gone when this screen is
  // left, and gone the moment any account signs in — it must not wait on a
  // screen to be dismissed over the next account.
  useEffect(() => {
    const off = authStore.subscribe(state => {
      if (state.status === "authenticated") removedDeviceNotice.dismiss();
    });
    return () => {
      off();
      removedDeviceNotice.dismiss();
    };
  }, []);

  // Animation values
  const logoFadeAnim = useRef(new Animated.Value(0)).current;
  const logoScaleAnim = useRef(new Animated.Value(0.3)).current;
  const contentSlideAnim = useRef(new Animated.Value(50)).current;

  useEffect(() => {
    Animated.parallel([
      Animated.timing(logoFadeAnim, {
        toValue: 1,
        duration: 800,
        useNativeDriver: true,
      }),
      Animated.spring(logoScaleAnim, {
        toValue: 1,
        tension: 40,
        friction: 7,
        useNativeDriver: true,
      }),
      Animated.timing(contentSlideAnim, {
        toValue: 0,
        duration: 1000,
        useNativeDriver: true,
      }),
    ]).start();
  }, [logoFadeAnim, logoScaleAnim, contentSlideAnim]);

  // Account picker needs fixed header/footer with scrollable middle — render outside the
  // outer ScrollView so its flex:1 layout can work.
  if (step === "account-picker") {
    return (
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        keyboardVerticalOffset={0}
        style={styles.container}
      >
        <RemovedDeviceNotice />
        <OpenedLinkNotice atEntry />
        <AccountPickerStep
          accounts={existingAccount ?? []}
          onAccountTap={handleAccountTap}
          onBack={handleBackPress}
          isLoading={isVerifying}
          signupStep={signupStepNow}
          error={error}
        />
      </KeyboardAvoidingView>
    );
  }

  // The link's camera and code fill the screen, outside the scroll view.
  if (step === "link-scan") {
    return (
      <View style={styles.container}>
        <LinkAcceptStep onImport={handleLinkedImport} onBack={handleBackPress} />
      </View>
    );
  }

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === "ios" ? "padding" : "height"}
      keyboardVerticalOffset={0}
      style={styles.container}
    >
      <RemovedDeviceNotice />
      <OpenedLinkNotice atEntry={step === "welcome"} />
      <ScrollView
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        style={styles.scrollView}
      >
        <Animated.View
          style={[
            styles.content,
            {
              opacity: logoFadeAnim,
              transform: [{ scale: logoScaleAnim }, { translateY: contentSlideAnim }],
            },
          ]}
        >
          {/* Welcome: Sign Up / Sign In */}
          {step === "welcome" && (
            <WelcomeStep
              onSignUp={handleBeginSignUp}
              onSignIn={handleSignIn}
              onAccountTap={handleAccountTap}
              onImportAccount={handleImportAccount}
              existingAccount={existingAccount?.[0] ?? null}
              signInWaiting={signInWaiting}
              isVerifying={isVerifying}
              signupStep={signupStepNow}
              error={error}
            />
          )}

          {/* Before the first thing signup makes: Cancel creates nothing */}
          {step === "signup-notice" && (
            <SignupNoticeStep
              onCancel={() => void handleSignupNotice("cancel")}
              onContinue={() => void handleSignupNotice("continue")}
            />
          )}

          {/* "I already have an account": scan a code from another device, or type the phrase */}
          {step === "import-choice" && (
            <ImportChoiceStep
              onScan={handleChooseLinkScan}
              onTypePhrase={handleChooseTypedPhrase}
              onBack={handleBackPress}
            />
          )}

          {/* Restore via recovery phrase */}
          {step === "restore-mnemonic" && (
            <RestoreMnemonicStep
              onRestore={handleRestoreMnemonic}
              onBack={handleBackPress}
              error={error}
              forAccount={
                wordsFor
                  ? {
                      name: wordsFor.name,
                      keyGone: wordsFor.keyGone,
                      onForget: handleForgetAccount,
                    }
                  : undefined
              }
            />
          )}

          {/* Mnemonic show (after Sign Up) */}
          {step === "mnemonic-show" && generatedMnemonic && generatedSeed && (
            <View style={styles.stepContent}>
              <MnemonicStep
                onConfirmed={handleMnemonicConfirmed}
                onError={handleError}
                onBackPress={handleBackPress}
                initialMnemonic={generatedMnemonic}
                initialSeed={generatedSeed}
              />
            </View>
          )}

          {/* Username */}
          {step === "username" && connectedAddress && (
            <View style={styles.stepContent}>
              <UsernameForm
                onSuccess={handleUsernameSubmit}
                onError={handleError}
                onRestart={handleBackPress}
                connectedAddress={connectedAddress}
                evmAddress={activeAccount?.addresses.evm}
                btcAddress={activeAccount?.addresses.bitcoin}
                walletSignature={walletSignature}
              />
            </View>
          )}

          {/* Step-completion guarantee: handlers for name/avatar/bio/mnemonic
              call setError() on failure (instead of silently advancing). The
              underlying forms don't render `error` themselves, so we surface
              it here as a shared banner. Without this, a failed step shows
              a frozen UI with no feedback — strictly worse than the old
              plow-through behavior. */}
          {error &&
            (step === "name" ||
              step === "avatar" ||
              step === "bio" ||
              step === "mnemonic" ||
              step === "verify-recovery") && (
              <View style={styles.errorBanner}>
                <Text style={styles.errorBannerText}>{error}</Text>
              </View>
            )}

          {step === "name" && (
            <View style={styles.stepContent}>
              <NameForm onSubmit={handleNameSubmit} username={registeredUsername || undefined} />
            </View>
          )}

          {step === "avatar" && (
            <View style={styles.stepContent}>
              <AvatarForm
                onSubmit={handleAvatarSubmit}
                walletAddress={connectedAddress ?? activeAccount?.addresses?.solana ?? null}
                walletIsNew={generatedMnemonic !== null}
                isUploading={isUploadingAvatar}
              />
            </View>
          )}

          {step === "bio" && (
            <View style={styles.stepContent}>
              <BioForm onSubmit={handleBioSubmit} />
            </View>
          )}

          {step === "mnemonic" && generatedMnemonic && generatedSeed && (
            <View style={styles.stepContent}>
              <MnemonicStep
                onConfirmed={handleMnemonicConfirmed}
                onError={handleError}
                onBackPress={handleBackPress}
                initialMnemonic={generatedMnemonic}
                initialSeed={generatedSeed}
              />
            </View>
          )}

          {step === "verify-recovery" && (
            <View style={styles.stepContent}>
              <VerifyRecoveryPhraseStep
                onVerified={handleRecoveryConfirmed}
                onError={handleError}
                isExistingUser={true}
                onLogout={handleLogout}
              />
            </View>
          )}
        </Animated.View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}
