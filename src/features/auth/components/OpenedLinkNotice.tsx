/**
 * What the login screen says when a group link or a friend code was opened and no
 * account is signed in: an account is needed, and the link opens right after.
 *
 * Told once per link (`openedLink.markTold`): OK leaves the link held for the
 * sign-in or the new account, "Not now" drops it. Never during a teardown, so the
 * login screen after a duress wipe says nothing. Never during onboarding: the
 * session is not signed out then, and the person is already making the account.
 *
 * The same overlay as `RemovedDeviceNotice`, on a neutral border: this is
 * information, not a warning.
 */

import React, { useMemo, useSyncExternalStore } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { decideOpenedLink } from "@/features/links/openedLink";
import { logger } from "@/infrastructure/logger";
import { authStore } from "@/state/stores/authStore";
import { openedLink } from "@/state/stores/openedLink";
import { LockAwareModal } from "@/ui/LockAwareModal";
import { ModalScrim } from "@/ui/ModalScrim";
import { useTheme } from "@/ui/theme";
import { OPENED_LINK_COPY } from "./openedLinkCopy";

type AppTheme = ReturnType<typeof useTheme>["theme"];

function notNow(): void {
  openedLink.drop();
  logger.info("link.dropped", { reason: "not_now" });
}

export function OpenedLinkNotice({ atEntry }: { atEntry: boolean }) {
  const { theme } = useTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const held = useSyncExternalStore(openedLink.subscribe, openedLink.get, openedLink.get);
  const auth = useSyncExternalStore(authStore.subscribe, authStore.getState, authStore.getState);
  const tearingDown = useSyncExternalStore(
    authStore.subscribeLoggingOut,
    authStore.getIsLoggingOut,
    authStore.getIsLoggingOut,
  );

  // The login screen is not under the lock and serves no account: the same rule
  // the host follows, read for this screen.
  const verdict = decideOpenedLink({
    held,
    lock: "no_lock",
    serving: false,
    signedOut: auth.status === "unauthenticated",
    tearingDown,
    onAccountScreen: false,
    now: Date.now(),
  });
  // Only on the screen's entry (the welcome, the account picker): over a sign-up
  // form the person is already making the account.
  const visible = atEntry && verdict.step === "tell_sign_in";
  const copy = OPENED_LINK_COPY[held?.link.kind ?? "group"];

  return (
    <LockAwareModal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={openedLink.markTold}
    >
      <View style={styles.overlay} accessibilityViewIsModal>
        <ModalScrim />
        <View style={styles.card} accessibilityRole="alert">
          <Text style={styles.title}>{copy.title}</Text>
          <Text style={styles.body}>{copy.body}</Text>
          <View style={styles.buttons}>
            <Pressable
              style={styles.secondary}
              onPress={notNow}
              accessibilityRole="button"
              accessibilityLabel="Not now"
            >
              <Text style={styles.secondaryText}>Not now</Text>
            </Pressable>
            <Pressable
              style={styles.button}
              onPress={openedLink.markTold}
              accessibilityRole="button"
              accessibilityLabel="OK"
            >
              <Text style={styles.buttonText}>OK</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </LockAwareModal>
  );
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
    overlay: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
      paddingHorizontal: 24,
    },
    card: {
      width: "100%",
      maxWidth: 420,
      padding: 16,
      borderRadius: 16,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.background,
      alignItems: "center",
    },
    title: {
      fontSize: 18,
      fontWeight: "600",
      color: theme.colors.text,
      marginBottom: 8,
      textAlign: "center",
    },
    body: {
      fontSize: 15,
      color: theme.colors.textSecondary,
      marginBottom: 16,
      textAlign: "center",
      lineHeight: 22,
    },
    buttons: { flexDirection: "row", gap: 12 },
    secondary: {
      paddingVertical: 10,
      paddingHorizontal: 24,
      borderRadius: 24,
    },
    secondaryText: { color: theme.colors.textSecondary, fontSize: 16, fontWeight: "600" },
    button: {
      backgroundColor: theme.colors.primary,
      paddingVertical: 10,
      paddingHorizontal: 32,
      borderRadius: 24,
    },
    buttonText: { color: "#000", fontSize: 16, fontWeight: "700" },
  });
