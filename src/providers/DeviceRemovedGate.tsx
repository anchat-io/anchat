/**
 * A device that can no longer act for its account shows that, and nothing
 * else. Two reasons, two texts:
 *   - displaced: the account lists its id under a key that is not its own;
 *   - lapsed:    it went unused past its credential's window.
 *
 * A REMOVED DEVICE ERASES ITSELF (option
 * A). The moment its own verified roster records that the account revoked it
 * (`self_revoked_at`), it erases — data, session, seed, wallet artifacts and
 * its account-picker entry — behind a blank cover, with no button, and lands
 * on login, where `RemovedDeviceNotice` says what happened once, from memory
 * only. The gateway refusing the session as a revoked device reaches the same
 * erase without waiting for the roster, from three places:
 * JwtSessionManager's refresh of a signed-in session; a PLAIN
 * logout that meets the refusal in its own refresh, server logout or push
 * delete (accountTeardown `escalate`), which ends as the removal erase instead
 * of leaving the seed on a device its account removed; and a SIGN-IN refused
 * that way (`eraseAfterRefusedSignIn`), where nobody is signed in and the
 * account is erased by its id.
 *
 * A VANISHED ACCOUNT SAYS NOTHING. A vanish is erasure:
 * once this device has verified the signed vanish, it erases
 * itself — data, session and seed — behind a blank cover, exactly as the
 * duress path does, and lands on login. No text: this device cannot tell a
 * duress vanish from a manual one, and whoever holds it must not learn which.
 *
 * A displaced or a lapsed device used to go on looking like a working app: the
 * chat list, group settings, delete, vanish, the wallet — every one of them
 * reachable, and each failing or, worse, succeeding in its own way. Neither is
 * final the way a removal is, and neither is a decision to erase on its own, so
 * for these two the whole app is covered by one screen that says what happened
 * and offers the one thing still useful: signing this phone out, which erases
 * it. Signing in again with the recovery phrase makes a NEW device, which the
 * account's other devices are told about.
 *
 * The fact is our own roster's (`useThisDeviceStop` → `self_revoked_at` /
 * `self_displaced_at`, from a chain this device verified), never the server's
 * word alone — with ONE exception, named: the gateway refusing the device as
 * revoked (`DEVICE_REVOKED`, met at a refresh, in a logout or at a sign-in, as
 * above) erases a removed device on its word alone. Everything that
 * would still run underneath — sync, the outbox, push registration — is
 * stopped from the same fact (CompositionRoot `quiesceIfRemoved`,
 * `useOramaPushRegistration`), and the server refuses the device on every
 * call regardless (`oh.ConnectionRefusal`).
 *
 * An in-tree View like the app lock, not a native Modal, and the
 * native modals are hidden while it shows. It sits under the app
 * lock, which still asks first.
 */

import React, { useCallback, useEffect, useState } from "react";
import { AppState, Pressable, StyleSheet, Text, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { showAlert } from "@/shared/alert";
import { SafeAreaView } from "react-native-safe-area-context";
import { useWallet } from "@rootwallet-io/root/react";

import { useTheme } from "@/ui/theme";
// Static: signing out must not wait for the bundler to hand over the teardown.
import { logoutAndForget } from "@/features/settings/services/accountTeardown";
import { navigateAfterTeardown } from "./navigateAfterTeardown";
import { useThisDeviceStop } from "@/presentation/hooks/useThisDeviceStop";
import type { ThisDeviceStop } from "@/infrastructure/crypto/deviceRemoved";
import {
  installAccountEndedErase,
  silentEraseFact,
  silentEraserFor,
  type SilentEraseFact,
} from "./deviceStopEraser";
import { setDeviceRemovedCoverVisible } from "@/features/auth/appLock/appLockVisibility";
import { authStore } from "@/state/stores/authStore";
import { logger } from "@/infrastructure/logger";
import { teardownLog } from "@/infrastructure/logger/teardownLog";

type AppTheme = ReturnType<typeof useTheme>["theme"];

export function DeviceRemovedGate() {
  const stop = useThisDeviceStop();
  const covering = stop !== null;

  useEffect(() => {
    setDeviceRemovedCoverVisible(covering);
    return () => setDeviceRemovedCoverVisible(false);
  }, [covering]);

  if (!stop) return null;
  // Displaced and lapsed wait for a hand; the others erase themselves.
  if (stop.kind === "displaced" || stop.kind === "lapsed") {
    return <DeviceRemovedScreen stop={stop} />;
  }
  return <SilentErase fact={silentEraseFact(stop.kind)} />;
}

const BUSY_RETRY_MS = 5_000;

// The latch's erase hand-off: installed with the gate, once per process, outside
// any account's stack.
installAccountEndedErase();

/**
 * A blank cover over the app while the account's erase runs. Nothing on it,
 * ever. A failed erase is tried again whenever the app comes back to the
 * foreground; the purge ledger finishes the seed on a later launch if the
 * process dies half-way (`eraseVanishedAccountHere`, `logoutAndForget`).
 */
function SilentErase({ fact }: { fact: SilentEraseFact }) {
  const { theme } = useTheme();

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tryErase = () => {
      if (!live) return;
      void silentEraserFor(fact)
        .run()
        .then(outcome => {
          if (!live || outcome === "erased") return;
          teardownLog.warn(`${fact}.silent_erase_pending`, { outcome });
          // Another teardown owns the screen: look again once it may be done.
          // A failure waits for the foreground instead (below). One timer at a
          // time: every foreground joins the same run, and must not add a chain.
          if (outcome === "busy") {
            if (timer) clearTimeout(timer);
            timer = setTimeout(tryErase, BUSY_RETRY_MS);
          }
        });
    };
    tryErase();
    const sub = AppState.addEventListener("change", state => {
      if (state === "active") tryErase();
    });
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
      sub.remove();
    };
  }, [fact]);

  return (
    <View
      style={[
        StyleSheet.absoluteFill,
        silentStyles.cover,
        { backgroundColor: theme.colors.background },
      ]}
      accessibilityViewIsModal
    />
  );
}

const silentStyles = StyleSheet.create({ cover: { zIndex: 9998, elevation: 9998 } });

const COPY: Record<
  Exclude<ThisDeviceStop["kind"], "vanished" | "removed">,
  { title: string; body: string; warning: string }
> = {
  lapsed: {
    title: "This device was signed out after a long time without use",
    body: "A phone that nobody opens for months leaves your account on its own, so a forgotten or lost phone stops being part of it. This device no longer receives or sends messages.",
    warning:
      "To use AnChat here again, sign out and sign back in with your recovery phrase. It joins as a new device, and one of your other devices approves it.",
  },
  displaced: {
    title: "Your account lists this device with a different key",
    body: "Something else now holds this device's place in your account. This device no longer receives or sends messages, and nothing in the app can be used here.",
    warning:
      "This should never happen on its own. From one of your other devices, open My devices and remove this one. Treat the account as compromised and move your funds to a new wallet.",
  },
};

function DeviceRemovedScreen({
  stop,
}: {
  stop: Extract<ThisDeviceStop, { kind: "displaced" | "lapsed" }>;
}) {
  const { theme } = useTheme();
  const styles = makeStyles(theme);
  const { lock: lockWallet } = useWallet();
  const [signingOut, setSigningOut] = useState(false);

  const signOut = useCallback(async () => {
    setSigningOut(true);
    try {
      await logoutAndForget({
        forgetSeed: true,
        userId: authStore.getState().userId ?? null,
        lockWallet,
        navigate: () => navigateAfterTeardown("/login"),
      });
    } catch (err) {
      logger.error("deviceRemoved.sign_out_failed", err);
      setSigningOut(false);
      showAlert("Sign-out failed", "Please try again.", undefined, { aboveCover: true });
    }
  }, [lockWallet]);

  const copy = COPY[stop.kind];
  const confirmSignOut = useCallback(() => {
    showAlert(
      "Sign out and erase this device?",
      "Everything this app holds on this phone is erased. To use the account here again, sign in with your recovery phrase — it will join as a new device, and your other devices will be told.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Sign out", style: "destructive", onPress: () => void signOut() },
      ],
      { aboveCover: true },
    );
  }, [signOut]);

  return (
    <View style={styles.cover} accessibilityViewIsModal>
      <SafeAreaView style={styles.safeArea}>
        <View style={styles.content}>
          <Text style={styles.title}>{copy.title}</Text>
          <Text style={styles.body}>{copy.body}</Text>
          <Text style={styles.warning}>{copy.warning}</Text>
          {signingOut ? (
            <Spinner size={20} tone="brand" />
          ) : (
            <Pressable
              style={styles.button}
              onPress={confirmSignOut}
              accessibilityRole="button"
              accessibilityLabel="Sign out and erase this device"
            >
              <Text style={styles.buttonText}>Sign out of this device</Text>
            </Pressable>
          )}
        </View>
      </SafeAreaView>
    </View>
  );
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
    cover: {
      ...StyleSheet.absoluteFill,
      backgroundColor: theme.colors.background,
      zIndex: 9998,
      elevation: 9998,
    },
    safeArea: { flex: 1 },
    content: { flex: 1, justifyContent: "center", alignItems: "center", paddingHorizontal: 24 },
    title: {
      fontSize: 22,
      fontWeight: "600",
      color: theme.colors.text,
      marginBottom: 12,
      textAlign: "center",
    },
    body: {
      fontSize: 16,
      color: theme.colors.textSecondary,
      marginBottom: 16,
      textAlign: "center",
      lineHeight: 24,
    },
    warning: {
      fontSize: 14,
      color: theme.colors.error,
      marginBottom: 32,
      textAlign: "center",
      lineHeight: 20,
    },
    button: {
      backgroundColor: "transparent",
      borderWidth: 1.5,
      borderColor: theme.colors.primary,
      paddingVertical: 12,
      paddingHorizontal: 32,
      borderRadius: 24,
      alignItems: "center",
    },
    buttonText: { color: theme.colors.primary, fontSize: 16, fontWeight: "700" },
  });
