/**
 * The "Set up your phone" step: one card per permission, each with
 * its reason and an Allow button that shows the OS prompt in context, App Lock
 * offered as an optional card, and Continue, always enabled. A gate over the
 * app, modelled on the first-run lock warning it replaces; when it shows is
 * `permSetupVerdict`'s call (usePermSetupGate), this only draws it.
 *
 * An in-tree View over the app, not a native Modal: the lock
 * screen, the admission and removed-device covers all sit above it by zIndex,
 * and the verdict keeps it down while any of them is up. Android's hardware Back
 * answers it as Continue rather than navigating the screen underneath it.
 */
import React, { useEffect } from "react";
import {
  BackHandler,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { logger } from "@/infrastructure/logger";
import { useTheme } from "@/ui/theme";
import { AppLockCard, PermissionCard } from "./SetupCardViews";
import { setupCardsFor } from "./setupCardList";
import { SETUP_CONTINUE_LABEL, SETUP_INTRO, SETUP_TITLE } from "./setupCopy";
import { usePermSetupGate } from "./usePermSetupGate";

type AppTheme = ReturnType<typeof useTheme>["theme"];

// Under every cover and every security prompt: the lock, the admission and
// removed-device covers, JoinRequestAlert (9000) and AccountRecoveryAlert (9001)
// must never be hidden behind this step. Nothing in-tree sits between the
// screens' own 1000s and 9000.
export const SETUP_Z_INDEX = 8000;

export function PermissionSetupGate(): React.ReactElement | null {
  const { verdict, finish, openAppLock } = usePermSetupGate();
  const show = verdict.show;

  useEffect(() => {
    if (!show) return;
    logger.info("permSetup.shown");
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      finish();
      return true;
    });
    return () => sub.remove();
  }, [show, finish]);

  if (!show) return null;
  return <SetupScreen onContinue={finish} onOpenAppLock={openAppLock} />;
}

function SetupScreen({
  onContinue,
  onOpenAppLock,
}: {
  onContinue: () => void;
  onOpenAppLock: () => void;
}) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const styles = makeStyles(theme);

  return (
    <View style={styles.backdrop} accessibilityViewIsModal>
      <ScrollView
        contentContainerStyle={[styles.content, { paddingTop: insets.top + 24 }]}
        showsVerticalScrollIndicator={false}
      >
        <Text style={styles.title}>{SETUP_TITLE}</Text>
        <Text style={styles.intro}>{SETUP_INTRO}</Text>
        {setupCardsFor(Platform.OS).map(id =>
          id === "appLock" ? (
            <AppLockCard key={id} onSetUp={onOpenAppLock} />
          ) : (
            <PermissionCard key={id} kind={id} />
          ),
        )}
      </ScrollView>
      <View style={[styles.footer, { paddingBottom: insets.bottom + 12 }]}>
        <TouchableOpacity style={styles.continue} onPress={onContinue} activeOpacity={0.8}>
          <Text style={styles.continueText}>{SETUP_CONTINUE_LABEL}</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
    backdrop: {
      ...StyleSheet.absoluteFill,
      zIndex: SETUP_Z_INDEX,
      elevation: SETUP_Z_INDEX,
      backgroundColor: theme.colors.background,
    },
    content: { paddingHorizontal: 20, paddingBottom: 24 },
    title: {
      fontSize: 26,
      fontWeight: "700",
      color: theme.colors.text,
      marginBottom: 8,
    },
    intro: {
      fontSize: 15,
      lineHeight: 21,
      color: theme.colors.textSecondary,
      marginBottom: 20,
    },
    footer: {
      paddingHorizontal: 20,
      paddingTop: 12,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: theme.colors.border,
      backgroundColor: theme.colors.background,
    },
    continue: {
      borderRadius: 12,
      paddingVertical: 14,
      alignItems: "center",
      backgroundColor: theme.colors.primary,
    },
    // Dark text on the coloured surface: never white on a coloured fill.
    continueText: { fontSize: 16, fontWeight: "600", color: theme.colors.background },
  });
