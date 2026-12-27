/**
 * The phone store cannot be opened, said by its code.
 *
 * Drawn by the phone store's gate (`PhoneStoreGate`) in place of the account's tree, which it
 * takes down: only the shell is above it (the theme, the alert host, the safe area). What it says and offers comes from `phoneStoreRefusal` (errorMessages.ts):
 *
 *   - the store's key is lost, wrong or malformed, or its file is plain: no build reads it again.
 *     "Restore with 12 words" resets it (`phoneStoreReset.ts`, after the person confirms) and the
 *     app goes on signed out, on the typed 12 words;
 *   - this BUILD cannot key the store (`db.cipher_missing`, `db.key_refused`): "Update the app",
 *     and nothing to press. The file is fine, and a correct build opens it.
 *
 * An in-tree View like DatabaseRefusedScreen, not a native Modal.
 *
 * `PhoneStoreFailedScreen`, below, is the same layout for a store that keeps failing to open for a
 * reason that is neither the phone's lock nor a refusal: a restart may pass it, and nothing is
 * offered to erase.
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { Spinner } from "@/ui/motion";
import { showAlert } from "@/shared/alert";
import { useTheme } from "@/ui/theme";
import { logger } from "@/infrastructure/logger";
import {
  formatUserError,
  PHONE_STORE_FAILED_SUPPORT_CODE,
  phoneStoreRefusal,
} from "@/shared/errorMessages";

type AppTheme = ReturnType<typeof useTheme>["theme"];

export function PhoneStoreRefusedScreen({
  code,
  reset,
}: {
  code: string;
  /** The reset with what follows it (`resetPhoneStore`); throws when it did not happen. */
  reset: () => Promise<unknown>;
}) {
  const { theme } = useTheme();
  const styles = makeStyles(theme);
  const [resetting, setResetting] = useState(false);
  const refusal = phoneStoreRefusal(code);
  const support = refusal?.friendly.code ?? null;

  useEffect(() => {
    logger.error("storeRefused.shown", null, { code, support_code: support });
  }, [code, support]);

  // The screen goes when the restore settles; while it is still here, it is drawn as it was.
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  const run = useCallback(async () => {
    setResetting(true);
    try {
      // Bounded (`resetPhoneStore`): a restore still retrying gives the screen back, its button
      // there again, and moves the gate on by itself once it settles.
      await reset();
      if (mounted.current) setResetting(false);
    } catch (err) {
      logger.error("storeRefused.reset_failed", err);
      if (mounted.current) setResetting(false);
      showAlert("Couldn't erase AnChat's data", "Please try again.", undefined, {
        aboveCover: true,
      });
    }
  }, [reset]);

  const confirm = useCallback(() => {
    showAlert(
      "Restore with your 12 words?",
      "Every account is signed out of AnChat on this phone, and what AnChat can no longer open is erased. Your account is not deleted: sign in again with your 12 words to use it here.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Continue", style: "destructive", onPress: () => void run() },
      ],
      { aboveCover: true },
    );
  }, [run]);

  return (
    <View style={styles.cover} accessibilityViewIsModal>
      <SafeAreaView style={styles.safeArea}>
        <View style={styles.content}>
          {refusal && <Text style={styles.body}>{formatUserError(refusal.friendly)}</Text>}
          {refusal?.action === "restore_words" ? (
            resetting ? (
              <Spinner size={20} tone="brand" />
            ) : (
              <Pressable
                style={styles.button}
                onPress={confirm}
                accessibilityRole="button"
                accessibilityLabel="Restore with 12 words"
              >
                <Text style={styles.buttonText}>Restore with 12 words</Text>
              </Pressable>
            )
          ) : refusal?.action === "update_app" ? (
            <Text style={styles.action}>Update the app</Text>
          ) : null}
        </View>
      </SafeAreaView>
    </View>
  );
}

/**
 * The phone store did not open, for a reason that may pass and has not passed within the gate's
 * wait (`PhoneStoreGate`): the carry-over, the file, the disk, a stall. The code's support code is
 * shown; the failure's own name goes to the log beside it. Nothing to press: the gate's verdict
 * keeps opening it again, and the app's tree mounts once it opens.
 */
export function PhoneStoreFailedScreen({ code }: { code: string }) {
  const { theme } = useTheme();
  const styles = makeStyles(theme);
  const support = PHONE_STORE_FAILED_SUPPORT_CODE;

  useEffect(() => {
    logger.error("storeFailed.shown", null, { code, support_code: support });
  }, [code, support]);

  return (
    <View style={styles.cover} accessibilityViewIsModal>
      <SafeAreaView style={styles.safeArea}>
        <View style={styles.content}>
          <Text style={styles.body}>
            {`AnChat can't open its data right now. Restart your phone and try again. If it keeps happening, send this code to support: ${support}`}
          </Text>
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
    body: {
      fontSize: 16,
      color: theme.colors.textSecondary,
      marginBottom: 32,
      textAlign: "center",
      lineHeight: 24,
    },
    action: {
      fontSize: 16,
      fontWeight: "700",
      color: theme.colors.primary,
      textAlign: "center",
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
